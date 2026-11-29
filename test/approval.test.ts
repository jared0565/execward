import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { changeSetHash, changeSetProblems, needsApproval, policyFingerprint, renderArguments, type PlannedWrite } from "../src/broker/change-set";
import { commitChangeSet } from "../src/broker/commit";
import { memoryProjectStore } from "../src/broker/exposure";
import { memoryPolicyStore, pathOf, type PolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { attemptGate } from "../src/code-tool/attempts";
import { runCodeTool, writesHeldNotice, writesNotice, type CodeToolDeps } from "../src/code-tool/run";
import { ConsoleAccessError, ownerConsole, type Principal } from "../src/console/console";
import { callGate, INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { APPROVAL_VALID_MS, escalationQueue, HELD_SET_OPTIONS, memoryEscalationStore, type EscalationItem, type HeldSetCommitter } from "../src/console/escalations";
import { CONSOLE_HEADER, consoleResponse } from "../src/console/http";
import { consolePage } from "../src/console/page";
import type { PolicyRecord } from "../src/contracts/policy";
import type { Executor } from "../src/executor";
import { memoryMeterSink, meter } from "../src/meter/meter";
import { memoryMetricsSink } from "../src/metrics/metrics";
import { DefinitionChangedError } from "../src/registry/definition";
import { codeToolService } from "../src/service";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const START = 1_800_000_000_000;
const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
const RECORDS = [record("list_issues"), record("create_issue", { tier: 1 }), record("add_label", { tier: 1 }), record("merge_pull_request", { tier: 2 }), record("delete_branch", { tier: 2 })];

type Call = readonly [path: string, args: unknown];
const MERGE: Call = ["github_merge_pull_request", { number: 3, method: "squash" }];
const ISSUE: Call = ["github_create_issue", { title: "merged by the script" }];

/** Everything joined up in memory: a run, the queue, the console and the tools the writes go to. */
function world(options: { readonly committer?: boolean } = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const state: { records: PolicyRecord[]; definition: () => Promise<typeof DEFINITION | undefined>; failTool: string | undefined } = {
    records: [...RECORDS],
    definition: async () => DEFINITION,
    failTool: undefined,
  };
  const policy: PolicyStore = { get: async (path) => state.records.find((entry) => pathOf(entry) === path), list: async () => state.records };
  const sent: { tool: string; args: unknown }[] = [];
  const upstream: Upstream = async ({ record: called, args }) => {
    sent.push({ tool: called.tool, args });
    if (called.tool === state.failTool) throw new Error("no answer: secret upstream words");
    return { ok: true };
  };
  const quota = memoryQuotaStore();
  const auditStore = memoryAuditStore();
  const audit = auditLog(auditStore, now);
  const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
  const escalations = memoryEscalationStore();
  let ids = 0;
  // What production will have to supply (task 3.1.3): the same checks, read afresh, for the stored set.
  const commitHeldSet: HeldSetCommitter = (held) =>
    commitChangeSet(
      held.writes,
      { store: policy, door: openDoor(upstream), definitionFor: () => state.definition(), control: callGate(control, held.project), ledger: quotaWriteLedger(quota, { project: held.project, runId: held.runId }, now) },
      { hash: held.hash },
    );
  const queue = escalationQueue({ store: escalations, control, audit, now, newId: () => `held${++ids}aBcDeFgHiJkLmNoPqRsT`, ...(options.committer === false ? {} : { commitHeldSet }) });
  const hold: NonNullable<CodeToolDeps["onWritesHeld"]> = async (held) =>
    (await queue.raise({ trigger: "tier2_action", project: held.project, runId: held.runId, report: held.report, changeSet: { hash: held.hash, writes: held.writes }, context: { everyCheckPassed: true } })).id;

  let runs = 0;
  /** One run of a script that makes `calls` and returns. */
  const run = (calls: readonly Call[], onWritesHeld: CodeToolDeps["onWritesHeld"] | "none" = hold) => {
    const runId = `run-${++runs}`;
    const host = brokerHost({
      store: policy,
      upstream,
      definitionFor: () => state.definition(),
      writes: "record", writeDoor: openDoor(upstream),
      control: callGate(control, "demo"),
      ledger: quotaWriteLedger(quota, { project: "demo", runId }, now),
    });
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        try {
          for (const [path, args] of calls) await request.host.callTool(path, args);
          return { status: "completed", result: "the script's own account of what it did", logs: [], truncated: false };
        } finally {
          await request.host.close?.();
        }
      },
    };
    return runCodeTool({ script: "return 1;", project: "demo" }, { executor, audit, hostFor: () => host, newRunId: () => runId, now, ...(onWritesHeld === "none" || onWritesHeld === undefined ? {} : { onWritesHeld }) });
  };
  /** A run that is held, and the item it left in the queue. */
  const heldRun = async (calls: readonly Call[] = [ISSUE, MERGE]) => {
    const output = await run(calls);
    if (output.status !== "paused") throw new Error(`expected a held run, got ${output.status}`);
    const item = escalations.items.get(output.escalation_id);
    if (item?.changeSet === undefined) throw new Error("the held run left no change set in the queue");
    return { output, item, hash: item.changeSet.hash };
  };
  const owner = (): Principal => ({ kind: "owner", id: "owner:1", twoFactorAt: clock.now - 1000 });
  const logged = (): (Record<string, unknown> & { kind: string })[] => auditStore.entries.map((entry) => ({ ...(JSON.parse(entry.content ?? "{}") as Record<string, unknown>), kind: entry.kind }));
  const stored = (id: string): EscalationItem => {
    const item = escalations.items.get(id);
    if (item === undefined) throw new Error("no such item");
    return item;
  };
  return { clock, state, sent, queue, escalations, control, audit, auditStore, quota, run, heldRun, owner, logged, stored, policy, upstream };
}

describe("a script's tier-2 write waits for the owner (FR-11, task 3.1.4)", () => {
  it("ends the run as paused, with nothing sent and the whole set in the owner's queue", async () => {
    const { run, sent, escalations, logged, clock } = world();
    const output = await run([ISSUE, MERGE]);
    expect(sent).toEqual([]);
    expect(output).toMatchObject({ status: "paused", notices: [writesHeldNotice(2)], report: { recordsWritten: 0, sideEffects: [] } });
    // The script's own result is not handed over: it was written as if the writes had been made.
    expect(JSON.stringify(output)).not.toContain("the script's own account");
    if (output.status !== "paused") throw new Error("not paused");

    const item = escalations.items.get(output.escalation_id);
    expect(item).toMatchObject({ trigger: "tier2_action", project: "demo", runId: "run-1", status: "open", urgent: true, safeAction: "Action held", expiresAt: clock.now + 24 * HOUR });
    // The tier-1 write waits too: the set is one set, sent in order.
    expect(item?.changeSet?.writes.map((write) => [write.index, write.path, write.tier, write.argsJson])).toEqual([
      [1, "github_create_issue", 1, '{"title":"merged by the script"}'],
      [2, "github_merge_pull_request", 2, '{"method":"squash","number":3}'],
    ]);
    expect(item?.changeSet?.hash).toBe(await changeSetHash(item?.changeSet?.writes ?? []));

    const kinds = logged().map((entry) => entry.kind);
    expect(kinds).toEqual(["run_started", "change_set_planned", "escalation_raised", "run_finished"]);
    expect(logged().at(-1)?.changeSet).toEqual({ planned: 2, outcome: "held", hash: item?.changeSet?.hash, escalation: output.escalation_id });
  });

  it("offers reject and approve-as-shown only, and recommends reject unless the destination is known", async () => {
    const { heldRun, queue } = world();
    const { item } = await heldRun();
    expect(item.options.map((option) => option.id)).toEqual(HELD_SET_OPTIONS);
    expect(item.recommended.optionId).toBe("reject");
    expect(item.recommended.rule).toContain("read every call");
    const known = await queue.raise({ trigger: "tier2_action", project: "demo", runId: "run-x", changeSet: item.changeSet ?? { hash: "", writes: [] }, context: { everyCheckPassed: true, destinationKnown: true } });
    expect(known.recommended.optionId).toBe("approve_as_shown");
  });

  it("drops the set, writing nothing, when there is nowhere to ask or the asking fails", async () => {
    for (const onWritesHeld of ["none", async () => Promise.reject(new Error("the queue is down")), async () => ""] as const) {
      const { run, sent, escalations, logged } = world();
      const output = await run([MERGE], onWritesHeld);
      expect(output).toMatchObject({ status: "error", error: { code: "policy_denied", message: expect.stringContaining("it needs the owner's approval, which cannot be asked for here") }, report: { recordsWritten: 0, verification: "failed" } });
      expect(sent).toEqual([]);
      expect(escalations.items.size).toBe(0);
      expect(logged().at(-1)?.changeSet).toMatchObject({ planned: 1, outcome: "dropped", reason: "approval could not be asked for" });
    }
  });

  it("still makes a set of tier-1 writes without asking anyone", async () => {
    const { run, sent, escalations } = world();
    expect(await run([ISSUE])).toMatchObject({ status: "completed", notices: [writesNotice(1)], report: { recordsWritten: 1 } });
    expect(sent).toEqual([{ tool: "create_issue", args: { title: "merged by the script" } }]);
    expect(escalations.items.size).toBe(0);
  });

  it("knows which sets need approval, and no longer calls a tier-2 write a fault in the set", () => {
    const write = (tier: 1 | 2): PlannedWrite => ({ index: 1, path: "github_merge_pull_request", server: "github", tool: "merge_pull_request", tier, definitionHash: "a".repeat(64), argsJson: "{}", policy: policyFingerprint(record("merge_pull_request", { tier: 2 })) });
    expect(needsApproval([write(1)])).toBe(false);
    expect(needsApproval([write(1), { ...write(2), index: 2 }])).toBe(true);
    expect(changeSetProblems([write(2)], new Map([["github_merge_pull_request", record("merge_pull_request", { tier: 2 })]]))).toEqual([]);
  });
});

describe("approve sends the stored set, and reject ends it (FR-11)", () => {
  it("sends exactly the stored calls, in order, when the owner approves as shown", async () => {
    const { heldRun, queue, owner, sent, logged, stored } = world();
    const { item, hash } = await heldRun();
    const resolved = await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    expect(sent).toEqual([
      { tool: "create_issue", args: { title: "merged by the script" } },
      { tool: "merge_pull_request", args: { method: "squash", number: 3 } },
    ]);
    expect(resolved).toMatchObject({ status: "resolved", resolution: { optionId: "approve_as_shown", by: "owner:1" }, changeSet: { result: { status: "committed", made: 2, alreadyMade: 0 } } });
    expect(stored(item.id).changeSet?.result?.status).toBe("committed");

    const entries = logged();
    expect(entries.map((entry) => entry.kind).slice(-2)).toEqual(["escalation_resolved", "change_set_committed"]);
    expect(entries.at(-1)).toMatchObject({ by: "owner:1", changeSetHash: hash, planned: 2, outcome: "committed", done: [{ index: 1, path: "github_create_issue" }, { index: 2, path: "github_merge_pull_request" }] });
    // The entry that says what was sent names tools and counts, not what was written to them.
    expect(JSON.stringify(entries.at(-1))).not.toContain("squash");
  });

  it("sends nothing when the owner rejects, and the rejection cannot be turned into an approval", async () => {
    const { heldRun, queue, owner, sent } = world();
    const { item, hash } = await heldRun();
    expect(await queue.resolve(owner(), item.id, "reject")).toMatchObject({ status: "resolved", resolution: { optionId: "reject" } });
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("this item is already resolved");
    expect(sent).toEqual([]);
  });

  it("never sends a set nobody answered: it expires held", async () => {
    const { heldRun, queue, owner, sent, clock } = world();
    const { item, hash } = await heldRun();
    clock.now += 24 * HOUR + 1;
    expect(await queue.expire()).toMatchObject([{ id: item.id, status: "expired" }]);
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("this item is already expired");
    expect(sent).toEqual([]);
  });

  it("takes an approval only from the owner, signed in with two factors, and never from a model's credential", async () => {
    const { heldRun, queue, sent, stored, clock } = world();
    const { item, hash } = await heldRun();
    const others: Principal[] = [{ kind: "anonymous" }, { kind: "model_client", id: "claude" }, { kind: "owner", id: "owner:1", twoFactorAt: undefined }, { kind: "owner", id: "owner:1", twoFactorAt: clock.now - 48 * HOUR }];
    for (const principal of others) {
      await expect(queue.resolve(principal, item.id, "approve_as_shown", undefined, hash)).rejects.toThrow(ConsoleAccessError);
    }
    expect(sent).toEqual([]);
    expect(stored(item.id).status).toBe("open");
  });

  it("cannot approve where nothing can send the set: the item stays open and can be rejected", async () => {
    const { heldRun, queue, owner, sent, stored } = world({ committer: false });
    const { item, hash } = await heldRun();
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("a change set cannot be sent from here yet");
    expect(stored(item.id).status).toBe("open");
    expect(await queue.resolve(owner(), item.id, "reject")).toMatchObject({ status: "resolved" });
    expect(sent).toEqual([]);
  });

  it("does not offer approvals back as a rule, however often one is given", async () => {
    const { heldRun, queue, owner } = world();
    for (let n = 0; n < 4; n++) {
      const { item, hash } = await heldRun([["github_merge_pull_request", { number: n }]]);
      await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    }
    expect(await queue.proposals(owner())).toEqual([]);
  });

  it("does not repeat a write an earlier run already made, and says so", async () => {
    const { run, heldRun, queue, owner, sent } = world();
    await run([ISSUE]);
    const { item, hash } = await heldRun([ISSUE, MERGE]);
    const resolved = await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    expect(resolved.changeSet?.result).toMatchObject({ status: "committed", made: 1, alreadyMade: 1 });
    expect(sent.map((call) => call.tool)).toEqual(["create_issue", "merge_pull_request"]);
  });

  it("records where sending stopped when a tool does not answer, without the tool's own words", async () => {
    const { heldRun, queue, owner, sent, state, logged } = world();
    const { item, hash } = await heldRun([ISSUE, MERGE, ["github_add_label", { label: "merged" }]]);
    state.failTool = "merge_pull_request";
    const resolved = await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    expect(resolved.changeSet?.result).toMatchObject({ status: "stopped", made: 1, failedAt: 2, errorCode: "upstream_error" });
    expect(sent.map((call) => call.tool)).toEqual(["create_issue", "merge_pull_request"]);
    expect(JSON.stringify(resolved)).not.toContain("secret upstream words");
    expect(JSON.stringify(logged().at(-1))).not.toContain("secret upstream words");
  });
});

describe("an approval is bound to the exact calls (FR-30, task 3.1.5)", () => {
  it("is refused without the hash of the set that was shown, or with another one", async () => {
    const { heldRun, queue, owner, sent, stored } = world();
    const { item } = await heldRun();
    const other = await heldRun([["github_delete_branch", { branch: "main" }]]);
    for (const shown of [undefined, "", "0".repeat(64), other.hash]) {
      await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, shown)).rejects.toThrow("the change set shown is not the one stored");
    }
    expect(sent).toEqual([]);
    expect(stored(item.id).status).toBe("open");
  });

  it("sends nothing when the stored calls were changed after the owner was shown them", async () => {
    const { heldRun, queue, owner, sent, escalations, stored } = world();
    const { item, hash } = await heldRun([MERGE]);
    const first = item.changeSet?.writes[0];
    if (first === undefined) throw new Error("no write");
    for (const changed of [
      // Another pull request, another tool, one more call: each is a different set under the same stored hash.
      [{ ...first, argsJson: '{"method":"squash","number":4}' }],
      [{ ...first, path: "github_delete_branch", tool: "delete_branch" }],
      [first, { ...first, index: 2, argsJson: '{"method":"squash","number":9}' }],
    ]) {
      escalations.items.set(item.id, { ...stored(item.id), status: "open", changeSet: { hash, writes: changed } });
      const resolved = await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
      expect(resolved.changeSet?.result).toMatchObject({ status: "dropped", made: 0, errorCode: "policy_denied" });
    }
    expect(sent).toEqual([]);
  });

  it("is used once: the same approval cannot send the set a second time", async () => {
    const { heldRun, queue, owner, sent } = world();
    const { item, hash } = await heldRun([MERGE]);
    await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("this item is already resolved");
    expect(sent.length).toBe(1);
  });

  it("is closed before anything is sent, so an approval whose send fails is still used up", async () => {
    const seen: string[] = [];
    const base = world();
    const { item, hash } = await base.heldRun([MERGE]);
    const queue = escalationQueue({
      store: base.escalations,
      control: base.control,
      audit: base.audit,
      now: () => base.clock.now,
      newId: () => "unused",
      commitHeldSet: async () => {
        seen.push(base.stored(item.id).status);
        throw new Error("the committer broke: secret detail");
      },
    });
    const resolved = await queue.resolve(base.owner(), item.id, "approve_as_shown", undefined, hash);
    expect(seen).toEqual(["resolved"]);
    // A committer that threw may have sent something first, so this is not recorded as "nothing
    // was written" (review of the code for writes, third pass, finding F7).
    // Nor as stopped at any one write: it may have sent several (review of task 3.1.3, finding F7).
    expect(resolved.changeSet?.result).toMatchObject({ status: "stopped", made: 0, errorCode: "sandbox_fault", unknown: true });
    expect(resolved.changeSet?.result?.failedAt).toBeUndefined();
    expect(JSON.stringify(resolved)).not.toContain("secret detail");
    expect(base.sent).toEqual([]);
  });

  // One case per age, and a longer limit: each builds a dozen whole runs, which is slow on a busy machine.
  it.each([
    ["one minute old", MINUTE],
    ["older than the 15 minutes an approval is good for", APPROVAL_VALID_MS + MINUTE],
  ])("reads every check again at approval of an item %s (FR-46)", { timeout: 30_000 }, async (_label, age) => {
    const changes: [string, (w: ReturnType<typeof world>) => void, string][] = [
      ["the tool was re-pinned", (w) => void (w.state.records = w.state.records.map((entry) => (entry.tool === "merge_pull_request" ? { ...entry, definitionHash: "b".repeat(64) } : entry))), "definition_changed"],
      ["the tool's definition no longer matches its pin", (w) => void (w.state.definition = async () => Promise.reject(new DefinitionChangedError("github_merge_pull_request"))), "definition_changed"],
      ["the tool lost its policy record", (w) => void (w.state.records = w.state.records.filter((entry) => entry.tool !== "merge_pull_request")), "policy_denied"],
      ["the tool was made direct-only", (w) => void (w.state.records = w.state.records.map((entry) => (entry.tool === "merge_pull_request" ? { ...entry, callerRule: "direct" as const } : entry))), "policy_denied"],
      // Model-review finding 02f1062407e1: the call's arguments were checked against the old values.
      ["the tool's allowed destinations were narrowed", (w) => void (w.state.records = w.state.records.map((entry) => (entry.tool === "merge_pull_request" ? { ...entry, destinationAllowlist: ["api.example.org"] } : entry))), "policy_denied"],
      ["the tool was marked as one that sends data out", (w) => void (w.state.records = w.state.records.map((entry) => (entry.tool === "merge_pull_request" ? { ...entry, outbound: true } : entry))), "policy_denied"],
      ["the tool's data class was raised", (w) => void (w.state.records = w.state.records.map((entry) => (entry.tool === "merge_pull_request" ? { ...entry, dataClass: "confidential" as const } : entry))), "policy_denied"],
      ["the kill switch was thrown", (w) => void w.control.write({ ...w.control.current(), killed: true, version: 1 }, 0), "code_mode_off"],
      ["the project was paused", (w) => void w.control.write({ ...w.control.current(), pausedProjects: ["demo"], version: 1 }, 0), "code_mode_off"],
      ["the tool was blocked", (w) => void w.control.write({ ...w.control.current(), blockedTools: ["github_merge_pull_request"], version: 1 }, 0), "policy_denied"],
      ["Code Mode was switched off", (w) => void w.control.write({ ...w.control.current(), codeMode: false, version: 1 }, 0), "code_mode_off"],
    ];
    for (const [label, change, code] of changes) {
      const w = world();
      const { item, hash } = await w.heldRun([MERGE]);
      change(w);
      w.clock.now += age;
      const resolved = await w.queue.resolve(w.owner(), item.id, "approve_as_shown", undefined, hash);
      expect(resolved.changeSet?.result, label).toMatchObject({ status: "dropped", made: 0, errorCode: code });
      expect(w.sent, label).toEqual([]);
    }
  });

  it("sends an old item whose tools and switches are unchanged, after the same checks", async () => {
    const w = world();
    const { item, hash } = await w.heldRun([MERGE]);
    w.clock.now += 20 * HOUR;
    expect((await w.queue.resolve(w.owner(), item.id, "approve_as_shown", undefined, hash)).changeSet?.result).toMatchObject({ status: "committed", made: 1 });
  });

  it("refuses, in the committer itself, an approval that names another set", async () => {
    const { heldRun, policy, upstream, quota, sent } = world();
    const { item } = await heldRun([MERGE]);
    const deps = { store: policy, door: openDoor(upstream), definitionFor: async () => DEFINITION, ledger: quotaWriteLedger(quota, { project: "demo", runId: "run-9" }, () => START) };
    expect(await commitChangeSet(item.changeSet?.writes ?? [], deps, { hash: "f".repeat(64) })).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("it is not the change set that was approved") } });
    // With no approval at all it is handed back to wait, never sent.
    expect(await commitChangeSet(item.changeSet?.writes ?? [], deps)).toMatchObject({ status: "held" });
    expect(sent).toEqual([]);
  });
});

describe("what the owner is shown is the call itself (FR-11, FR-30)", () => {
  it("sets the arguments out over lines, from the stored text", () => {
    expect(renderArguments('{"method":"squash","number":3}')).toBe('{\n  "method": "squash",\n  "number": 3\n}');
    // Text that is not JSON is shown as it is stored.
    expect(renderArguments("not json")).toBe("not json");
  });

  it("writes out every character that cannot be seen, so a call cannot be dressed up as another", () => {
    const reverse = String.fromCodePoint(0x202e);
    const zeroWidth = String.fromCodePoint(0x200b);
    const lineBreak = String.fromCodePoint(0x2028);
    const tag = String.fromCodePoint(0xe0041);
    const shown = renderArguments(JSON.stringify({ branch: `ma${zeroWidth}in`, title: `${reverse}txt.exe`, body: `a${lineBreak}b${tag}` }));
    for (const hiddenCharacter of [reverse, zeroWidth, lineBreak, tag]) expect(shown).not.toContain(hiddenCharacter);
    expect(shown).toContain('"ma\\u{200b}in"');
    expect(shown).toContain('"\\u{202e}txt.exe"');
    expect(shown).toContain('"a\\u{2028}b\\u{e0041}"');
    // Text that merely spells a code out keeps its doubled backslash, so the two cannot be confused.
    expect(renderArguments(JSON.stringify({ title: "\\u{202e}" }))).toContain('"\\\\u{202e}"');
  });

  function consoleFor(w: ReturnType<typeof world>) {
    const console_ = ownerConsole({ control: w.control, audit: w.audit, now: () => w.clock.now });
    const send = (path: string, init?: RequestInit) => consoleResponse(new Request(`https://console.example.test${path}`, init), { console: console_, queue: w.queue, principal: w.owner(), nonce: () => "testnonce" });
    const post = (body: unknown) =>
      send("/console/action", { method: "POST", headers: { origin: "https://console.example.test", "content-type": "application/json", [CONSOLE_HEADER]: "1" }, body: JSON.stringify(body) });
    return { send, post };
  }

  it("gives the page each call with its hash, and still not the run's report", async () => {
    const w = world();
    const { item, hash } = await w.heldRun();
    const response = (await consoleFor(w).send("/console/queue")) as Response;
    const body = (await response.json()) as { items: Record<string, unknown>[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: item.id,
      trigger: "tier2_action",
      changeSet: {
        hash,
        writes: [
          { index: 1, path: "github_create_issue", server: "github", tool: "create_issue", tier: 1, arguments: '{\n  "title": "merged by the script"\n}' },
          { index: 2, path: "github_merge_pull_request", server: "github", tool: "merge_pull_request", tier: 2, arguments: '{\n  "method": "squash",\n  "number": 3\n}' },
        ],
      },
    });
    expect(body.items[0]).not.toHaveProperty("report");
    expect(JSON.stringify(body)).not.toContain("argsJson");
  });

  it("approves over HTTP only with the hash the page was given, and says what was sent", async () => {
    const w = world();
    const { item, hash } = await w.heldRun();
    const { post } = consoleFor(w);
    const wrong = (await post({ action: "resolve", id: item.id, option: "approve_as_shown", hash: "0".repeat(64) })) as Response;
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { message: string }).message).toContain("the change set shown is not the one stored");
    const none = (await post({ action: "resolve", id: item.id, option: "approve_as_shown" })) as Response;
    expect(none.status).toBe(409);
    expect(((await post({ action: "resolve", id: item.id, option: "approve_as_shown", hash: "a".repeat(201) })) as Response).status).toBe(400);
    expect(w.sent).toEqual([]);

    const right = (await post({ action: "resolve", id: item.id, option: "approve_as_shown", hash })) as Response;
    expect(right.status).toBe(200);
    expect(await right.json()).toMatchObject({ resolved: { id: item.id, status: "resolved", changeSet: { status: "committed", made: 2, alreadyMade: 0 } } });
    expect(w.sent.length).toBe(2);
  });

  it("has a page that shows each call as text and sends the hash back with the choice", () => {
    const page = consolePage("n");
    expect(page).toContain("Each call is shown exactly as it will be sent");
    expect(page).toContain("body.hash = item.changeSet.hash");
    expect(page).toContain('el("pre", write.arguments)');
    // Text only: nothing a script wrote is ever set as markup.
    expect(page).not.toContain("innerHTML");
  });
});

describe("production does not record writes yet (task 3.1.3 turns it on)", () => {
  it("refuses a tier-1 or a tier-2 call from a script, sends nothing and asks the owner nothing", async () => {
    for (const path of ["github_create_issue", "github_merge_pull_request"]) {
      const sent: string[] = [];
      const executor: Executor = {
        name: "scripted",
        async execute(request) {
          try {
            await request.host.callTool(path, { number: 3 }).catch(() => undefined);
            return { status: "completed", result: "carried on", logs: [], truncated: false };
          } finally {
            await request.host.close?.();
          }
        },
      };
      const audit = memoryAuditStore();
      const serve = codeToolService({
        executor,
        requireKnownProject: false,
        // Chosen, not left out: writes are refused here, as they were before task 3.1.3.
        writes: "off",
        effectOf: "unchecked",
        policy: memoryPolicyStore(RECORDS),
        projects: memoryProjectStore([{ project: "demo", dataClass: "internal" }]),
        quotas: memoryQuotaStore(),
        audit,
        upstream: async ({ record: called }) => (sent.push(called.tool), {}),
        definitionFor: async () => DEFINITION,
        docsFor: async () => undefined,
        meter: meter({ level: "off", sink: memoryMeterSink() }),
        metrics: memoryMetricsSink(),
        control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }),
        now: () => START,
        newRunId: () => "run-1",
      });
      const output = await serve({ script: "return 1;", project: "demo" }, { attempts: attemptGate(), providerRoute: "anthropic_api_commercial" });
      expect(output, path).toMatchObject({ status: "error", error: { code: "policy_denied" }, report: { recordsWritten: 0 } });
      expect(sent, path).toEqual([]);
      expect(audit.entries.map((entry) => entry.kind), path).not.toContain("change_set_planned");
    }
  });
});
