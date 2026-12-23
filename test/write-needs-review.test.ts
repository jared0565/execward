/**
 * A run that came with criteria writes only when the independent reviewer checked its
 * result and passed it (task G.28; the project owner's decision of 2026-12-22: "Only if
 * one was due"). Until then a reviewer that could not be asked left the result
 * `unreviewed`, and the run's writes were made all the same.
 */
import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost } from "../src/broker/broker";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { runCodeTool, type CodeToolDeps } from "../src/code-tool/run";
import { codeToolOutputSchema } from "../src/contracts/code-tool";
import { ERROR_CODES } from "../src/contracts/errors";
import type { Executor } from "../src/executor";
import type { ReviewVerdict } from "../src/verify/reviewer";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true, properties: { title: { type: "string" } } } };
const CRITERIA = ["An issue is opened."];

interface Setting {
  /** What the reviewer answers. An error is thrown. "none": no reviewer is set up. */
  readonly review: ReviewVerdict | Error | "none";
  readonly criteria?: readonly string[];
  /** The tools the script calls, in order. */
  readonly calls?: readonly string[];
}

async function run({ review, criteria, calls = ["github_create_issue"] }: Setting) {
  const sent: string[] = [];
  const held: unknown[] = [];
  let asked = 0;
  const store = memoryAuditStore();
  const host = brokerHost({
    store: memoryPolicyStore([record("list_issues"), record("create_issue", { tier: 1 }), record("merge_pull_request", { tier: 2 })]),
    upstream: async () => ({ ok: true }),
    definitionFor: async () => DEFINITION,
    writes: "record",
    writeDoor: openDoor(async ({ record: called }) => (sent.push(called.tool), { ok: true })),
    ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0),
  });
  const executor: Executor = {
    name: "scripted",
    async execute(request) {
      try {
        for (const path of calls) await request.host.callTool(path, { title: "a" });
        return { status: "completed", result: "the script's words", logs: ["a log line"], truncated: false };
      } finally {
        await request.host.close?.();
      }
    },
  };
  let clock = 0;
  const deps: CodeToolDeps = {
    executor,
    audit: auditLog(store, () => 0),
    hostFor: () => host,
    newRunId: () => "run-1",
    now: () => (clock += 10),
    onWritesHeld: async (set) => (held.push(set), "item-1"),
    ...(review === "none"
      ? {}
      : {
          review: async () => {
            asked += 1;
            if (review instanceof Error) throw review;
            return review;
          },
        }),
  };
  const output = await runCodeTool({ script: "return 1;", project: "demo", ...(criteria === undefined ? {} : { criteria }) }, deps);
  const entries = store.entries.map((entry) => ({ kind: entry.kind, body: JSON.parse(entry.content ?? "{}") as { changeSet?: unknown } }));
  return { output, sent, held, asked, kinds: entries.map((entry) => entry.kind), changeSet: entries.at(-1)?.body.changeSet };
}

describe("the writes of a run that came with criteria", () => {
  it("are made when the reviewer passed the result", async () => {
    const { output, sent, kinds } = await run({ review: { outcome: "passed" }, criteria: CRITERIA });
    expect(output).toMatchObject({ status: "completed", report: { verification: "passed", recordsWritten: 1 } });
    expect(sent).toEqual(["create_issue"]);
    expect(kinds).toEqual(["run_started", "change_set_planned", "run_finished"]);
  });

  it.each([
    ["its budget is spent, or a rule refused the call", { outcome: "unreviewed", reason: "reviewer_refused", detail: "budget" }, "its budget is spent or a rule refused the call"],
    ["the provider failed", { outcome: "unreviewed", reason: "reviewer_failed" }, "it gave no answer that could be used"],
    ["its answer could not be read", { outcome: "unreviewed", reason: "unreadable_verdict" }, "it gave no answer that could be used"],
    ["it was sent only the start of the result", { outcome: "unreviewed", reason: "output_cut" }, "the result is too long for it to read whole"],
    ["the daily check switched it off", { outcome: "unreviewed", reason: "reviewer_off" }, "it is switched off"],
    ["the project is set to the fixed checks alone", { outcome: "unreviewed", reason: "fixed_checks_only" }, "this project is set to the fixed checks alone"],
    ["the free allowance is spent", { outcome: "unreviewed", reason: "allowance_spent" }, "its free allowance is spent"],
    ["the customer's key was refused", { outcome: "unreviewed", reason: "key_refused" }, "its key was refused"],
    ["it says a person is needed", { outcome: "needs_person" }, "it gave no answer that could be used"],
    ["it broke", new Error("SENTINEL"), "it gave no answer that could be used"],
    ["none is set up", "none", "none is set up"],
  ] as [string, Setting["review"], string][])("are not made when the reviewer passed nothing because %s", async (_, review, why) => {
    const { output, sent, kinds, changeSet } = await run({ review, criteria: CRITERIA });
    expect(sent).toEqual([]);
    expect(output).toMatchObject({ status: "error", error: { code: "review_unavailable" }, report: { verification: "failed", recordsWritten: 0, sideEffects: [] } });
    expect(output.status === "error" && output.error.message).toBe(`the change set was dropped and nothing was written: the call came with criteria, and the independent reviewer did not check the result against them (${why})`);
    // The script wrote its result as if the writes would be made, so it is not handed over. Nor are a fault's own words.
    expect(JSON.stringify(output)).not.toMatch(/the script's words|SENTINEL/);
    expect(codeToolOutputSchema.safeParse(output).success).toBe(true);
    // On record as dropped, with no set recorded as about to be sent.
    expect(kinds).toEqual(["run_started", "run_finished"]);
    expect(changeSet).toEqual({ planned: 1, outcome: "dropped", reason: "the review it was due did not take place" });
  });

  it("are not made when every criterion is blank: there was nothing to check them against", async () => {
    const { output, sent } = await run({ review: { outcome: "unreviewed", reason: "no_criteria" }, criteria: [" "] });
    expect(output).toMatchObject({ status: "error", error: { code: "review_unavailable", message: expect.stringContaining("(the criteria are blank)") } });
    expect(sent).toEqual([]);
  });

  it("are not put to the owner either, when one of them needs approval", async () => {
    const { output, sent, held } = await run({ review: { outcome: "unreviewed", reason: "reviewer_failed" }, criteria: CRITERIA, calls: ["github_merge_pull_request"] });
    expect(output).toMatchObject({ status: "error", error: { code: "review_unavailable" } });
    expect([sent, held]).toEqual([[], []]);
    // The control: passed, the same set goes to the owner.
    const passed = await run({ review: { outcome: "passed" }, criteria: CRITERIA, calls: ["github_merge_pull_request"] });
    expect(passed.output).toMatchObject({ status: "paused", escalation_id: "item-1" });
    expect(passed.sent).toEqual([]);
  });
});

describe("what stays as it was", () => {
  it("a run without criteria writes with no review, and none is asked for", async () => {
    for (const criteria of [undefined, []]) {
      const { output, sent, asked } = await run({ review: { outcome: "unreviewed", reason: "reviewer_failed" }, ...(criteria === undefined ? {} : { criteria }) });
      expect(output).toMatchObject({ status: "completed", report: { verification: "unreviewed", recordsWritten: 1 } });
      expect(sent).toEqual(["create_issue"]);
      expect(asked).toBe(0);
    }
  });

  it("a run with criteria that writes nothing is handed over as unreviewed when the reviewer could not check it", async () => {
    const { output } = await run({ review: { outcome: "unreviewed", reason: "reviewer_failed" }, criteria: CRITERIA, calls: [] });
    expect(output).toMatchObject({ status: "completed", result: "the script's words", report: { verification: "unreviewed" } });
  });

  it("a result the reviewer found wanting is still refused as that", async () => {
    const { output, sent } = await run({ review: { outcome: "blocked", unmet: [1] }, criteria: CRITERIA });
    expect(output).toMatchObject({ status: "error", error: { code: "review_blocked" } });
    expect(sent).toEqual([]);
  });

  it("a review that could not be made is no security failure: it does not close the project at once", () => {
    expect((ERROR_CODES as Record<string, unknown>).review_unavailable).toMatchObject({ retryable: true, security: false });
  });
});
