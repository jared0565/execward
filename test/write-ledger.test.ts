import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type BrokerDeps, type Upstream } from "../src/broker/broker";
import type { PlannedWrite } from "../src/broker/change-set";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore, type QuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger, WRITE_LEDGER_WINDOW_MS, writeKey } from "../src/broker/write-ledger";
import { repeatsNotice, runCodeTool, writesNotice } from "../src/code-tool/run";
import type { Executor } from "../src/executor";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
const RECORDS = [record("create_issue", { tier: 1 }), record("add_label", { tier: 1 })];

const write = (argsJson: string, path = "github_create_issue"): PlannedWrite => ({ index: 1, path, server: "github", tool: "create_issue", tier: 1, definitionHash: "a".repeat(64), argsJson, policy: "{}" });

/** One shared store and clock, as production's copies of the Worker share one database. */
function world() {
  const store = memoryQuotaStore();
  const clock = { now: 1_000_000 };
  const sent: { tool: string; args: unknown }[] = [];
  let fail: string | undefined;
  const upstream: Upstream = async ({ record: called, args }) => {
    sent.push({ tool: called.tool, args });
    if (called.tool === fail) throw new Error("no answer");
    return { ok: true };
  };
  let runs = 0;
  /** A new run: its own broker, the same ledger store. */
  const run = (options: Partial<BrokerDeps> = {}, project = "demo") => {
    const runId = `run-${++runs}`;
    return brokerHost({
      store: memoryPolicyStore(RECORDS),
      upstream,
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(upstream),
      ledger: quotaWriteLedger(store, { project, runId }, () => clock.now),
      ...options,
    });
  };
  return { store, clock, sent, run, failOn: (tool: string | undefined) => void (fail = tool) };
}

async function script(host: ReturnType<ReturnType<typeof world>["run"]>, calls: readonly [string, unknown][]) {
  for (const [path, args] of calls) await host.callTool(path, args);
  await host.close?.();
  return host.commitWrites();
}

describe("the write ledger (FR-15, task 3.1.7)", () => {
  it("gives a write a key from the project, the tool and the exact arguments", async () => {
    const base = await writeKey("demo", write('{"title":"a"}'));
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await writeKey("demo", write('{"title":"a"}'))).toBe(base);
    expect(await writeKey("other", write('{"title":"a"}'))).not.toBe(base);
    expect(await writeKey("demo", write('{"title":"b"}'))).not.toBe(base);
    expect(await writeKey("demo", write('{"title":"a"}', "github_add_label"))).not.toBe(base);
    // A re-pinned definition does not make the same action a new one.
    const repinned: PlannedWrite = { ...write('{"title":"a"}'), definitionHash: "b".repeat(64) };
    expect(await writeKey("demo", repinned)).toBe(base);
  });

  it("answers new once, then unknown until the write is marked made, then made", async () => {
    const store = memoryQuotaStore();
    const first = quotaWriteLedger(store, { project: "demo", runId: "run-1" }, () => 0);
    const second = quotaWriteLedger(store, { project: "demo", runId: "run-2" }, () => 0);
    const w = write('{"title":"a"}');
    expect(await first.begin(w)).toBe("new");
    expect(await second.begin(w)).toBe("unknown");
    // Asking does not change the answer.
    expect(await second.begin(w)).toBe("unknown");
    await first.made(w);
    expect(await second.begin(w)).toBe("made");
    // Another project's same call is another write.
    expect(await quotaWriteLedger(store, { project: "other", runId: "run-3" }, () => 0).begin(w)).toBe("new");
  });

  it("forgets a write after a day", async () => {
    const store = memoryQuotaStore();
    const clock = { now: 0 };
    const ledger = (runId: string) => quotaWriteLedger(store, { project: "demo", runId }, () => clock.now);
    const w = write('{"title":"a"}');
    expect(await ledger("run-1").begin(w)).toBe("new");
    await ledger("run-1").made(w);
    clock.now = WRITE_LEDGER_WINDOW_MS - 1;
    expect(await ledger("run-2").begin(w)).toBe("made");
    clock.now = WRITE_LEDGER_WINDOW_MS + 1;
    expect(await ledger("run-3").begin(w)).toBe("new");
  });

  it("lets only one of two runs asking at the same moment send the write", async () => {
    const store = memoryQuotaStore();
    const w = write('{"title":"a"}');
    const answers = await Promise.all(["run-1", "run-2", "run-3"].map((runId) => quotaWriteLedger(store, { project: "demo", runId }, () => 0).begin(w)));
    expect(answers.filter((answer) => answer === "new").length).toBe(1);
    expect(answers.filter((answer) => answer === "unknown").length).toBe(2);
  });
});

describe("a re-run does not repeat a write (FR-15)", () => {
  it("does not send a write a second time when the same script runs again", async () => {
    const { run, sent } = world();
    const calls: [string, unknown][] = [["github_create_issue", { title: "found a bug" }], ["github_add_label", { label: "bug" }]];
    expect(await script(run(), calls)).toMatchObject({ status: "committed", done: [{ index: 1 }, { index: 2 }] });
    expect(sent.length).toBe(2);

    const again = await script(run(), calls);
    expect(again).toMatchObject({ status: "committed", done: [{ index: 1, alreadyMade: true }, { index: 2, alreadyMade: true }] });
    // Nothing more went out.
    expect(sent.length).toBe(2);
  });

  it("carries on past writes already made and makes only the new ones", async () => {
    const { run, sent } = world();
    await script(run(), [["github_create_issue", { title: "a" }]]);
    const second = await script(run(), [["github_create_issue", { title: "a" }], ["github_add_label", { label: "new" }]]);
    expect(second).toMatchObject({ status: "committed", done: [{ index: 1, alreadyMade: true }, { index: 2 }] });
    expect(second.status === "committed" && second.done[1]?.alreadyMade).toBeUndefined();
    expect(sent).toEqual([
      { tool: "create_issue", args: { title: "a" } },
      { tool: "add_label", args: { label: "new" } },
    ]);
  });

  it("does not send again a write that got no answer, and stops the set there", async () => {
    const { run, sent, failOn } = world();
    failOn("add_label");
    const calls: [string, unknown][] = [["github_create_issue", { title: "a" }], ["github_add_label", { label: "bug" }], ["github_create_issue", { title: "after" }]];
    expect(await script(run(), calls)).toMatchObject({ status: "stopped", failedAt: 2, done: [{ index: 1 }] });
    expect(sent.length).toBe(2);

    // The tool is well again. The retry still must not send the write that may have been made.
    failOn(undefined);
    const retry = await script(run(), calls);
    expect(retry).toMatchObject({
      status: "dropped",
      error: { code: "upstream_error", message: expect.stringContaining("an earlier run sent this same write and got no answer") },
    });
    expect(sent.length).toBe(2);
  });

  it("lets the same write through again after a day", async () => {
    const { run, sent, clock } = world();
    await script(run(), [["github_create_issue", { title: "weekly report" }]]);
    clock.now += WRITE_LEDGER_WINDOW_MS + 1;
    expect(await script(run(), [["github_create_issue", { title: "weekly report" }]])).toMatchObject({ status: "committed", done: [{ index: 1 }] });
    expect(sent.length).toBe(2);
  });

  it("keeps projects apart: one project's write does not hold back another's", async () => {
    const { run, sent } = world();
    await script(run({}, "demo"), [["github_create_issue", { title: "a" }]]);
    expect(await script(run({}, "other"), [["github_create_issue", { title: "a" }]])).toMatchObject({ status: "committed" });
    expect(sent.length).toBe(2);
  });

  it("commits nothing when no ledger is kept, or when the ledger cannot be read", async () => {
    const { sent, run } = world();
    const bare = brokerHost({ store: memoryPolicyStore(RECORDS), upstream: async () => ({}), definitionFor: async () => DEFINITION, writes: "record", writeDoor: openDoor(async () => ({})) });
    expect(await script(bare, [["github_create_issue", { title: "a" }]])).toMatchObject({
      status: "dropped",
      error: { code: "policy_denied", message: expect.stringContaining("no record of earlier writes is kept") },
    });

    const down: QuotaStore = { ...memoryQuotaStore(), acquire: async () => Promise.reject(new Error("the database is down: secret detail")) };
    const outcome = await script(run({ ledger: quotaWriteLedger(down, { project: "demo", runId: "run-x" }, () => 0) }), [["github_create_issue", { title: "a" }]]);
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("the record of earlier writes is unavailable") } });
    expect(JSON.stringify(outcome)).not.toContain("secret detail");
    expect(sent).toEqual([]);
  });

  it("does not repeat a write whose accepted mark could not be kept: the next run finds it unanswered", async () => {
    const { store, run, sent } = world();
    const inner = quotaWriteLedger(store, { project: "demo", runId: "run-a" }, () => 0);
    const forgetful = { begin: inner.begin, unsent: inner.unsent, made: async () => Promise.reject(new Error("the database is down")) };
    expect(await script(run({ ledger: forgetful }), [["github_create_issue", { title: "a" }]])).toMatchObject({ status: "committed" });
    expect(await script(run(), [["github_create_issue", { title: "a" }]])).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    expect(sent.length).toBe(1);
  });
});

describe("a re-run at the code tool (FR-15)", () => {
  it("reports a write an earlier run made as not repeated, and does not count it as written", async () => {
    const { run, sent } = world();
    let clock = 0;
    /** One run of a script that asks for an issue and one label. */
    const once = (runId: string, label: string) => {
      const host = run();
      const executor: Executor = {
        name: "scripted",
        async execute(request) {
          await request.host.callTool("github_create_issue", { title: "a" });
          await request.host.callTool("github_add_label", { label });
          await request.host.close?.();
          return { status: "completed", result: "done", logs: [], truncated: false };
        },
      };
      return runCodeTool({ script: "return 1;", project: "demo" }, { executor, audit: auditLog(memoryAuditStore(), () => 0), hostFor: () => host, newRunId: () => runId, now: () => (clock += 10) });
    };
    expect(await once("run-a", "bug")).toMatchObject({ status: "completed", notices: [writesNotice(2)], report: { recordsWritten: 2 } });

    const again = await once("run-b", "second");
    expect(again).toMatchObject({
      status: "completed",
      notices: [writesNotice(1), repeatsNotice(1)],
      report: {
        recordsWritten: 1,
        sideEffects: [
          { tool: "github_create_issue", summary: "write 1 of 2, already made by an earlier run and not repeated" },
          { tool: "github_add_label", summary: "write 2 of 2, made" },
        ],
      },
    });
    expect(sent.length).toBe(3);
  });
});
