import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { HELD_WRITES_PATH } from "../src/broker/change-set";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { HELD_ASK_NOTICE, runCodeTool, writesHeldNotice } from "../src/code-tool/run";
import type { Principal } from "../src/console/console";
import { callGate, INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue, memoryEscalationStore } from "../src/console/escalations";
import { HELD_ID_LIFETIME_MS, HELD_ID_MIN_CHARS, heldWritesLookup, UNKNOWN_HELD } from "../src/console/held-writes";
import { codeToolOutputSchema } from "../src/contracts/code-tool";
import type { Executor } from "../src/executor";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const HOUR = 3_600_000;
const START = 1_800_000_000_000;
const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
const RECORDS = [record("create_issue", { tier: 1 }), record("merge_pull_request", { tier: 2 })];
type Call = readonly [path: string, args: unknown];
const MERGE: Call = ["github_merge_pull_request", { number: 3, note: "customer 4417" }];
const ISSUE: Call = ["github_create_issue", { title: "after the merge" }];

/** A run, the queue and the tools, in memory. Each run is made by a named signed-in user for a named project. */
function world(options: { readonly askable?: boolean } = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const state: { failTool: string | undefined } = { failTool: undefined };
  const policy = memoryPolicyStore(RECORDS);
  const sent: string[] = [];
  const upstream: Upstream = async ({ record: called }) => {
    sent.push(called.tool);
    if (called.tool === state.failTool) throw new Error("no answer");
    return { ok: true };
  };
  const quota = memoryQuotaStore();
  const audit = auditLog(memoryAuditStore(), now);
  const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
  const escalations = memoryEscalationStore();
  let ids = 0;
  const queue = escalationQueue({
    store: escalations,
    control,
    audit,
    now,
    newId: () => `held${String(++ids).padStart(3, "0")}aBcDeFgHiJkLmNoPqRsT`,
    commitHeldSet: (held) =>
      commitChangeSet(
        held.writes,
        { store: policy, door: openDoor(upstream), definitionFor: async () => DEFINITION, control: callGate(control, held.project), ledger: quotaWriteLedger(quota, { project: held.project, runId: held.runId }, now) },
        { hash: held.hash },
      ),
  });
  const lookup = heldWritesLookup(escalations, now);
  let runs = 0;
  /** One run by `user` for `project`. `script` is given the host and returns the script's result. */
  const run = (user: string, project: string, script: (host: Parameters<Executor["execute"]>[0]["host"]) => Promise<unknown>) => {
    const runId = `run-${++runs}`;
    const host = brokerHost({
      store: policy,
      upstream,
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(upstream),
      control: callGate(control, project),
      ledger: quotaWriteLedger(quota, { project, runId }, now),
      // Bound here, from the sign-in and the run: the script supplies the ID and nothing else.
      ...(options.askable === false ? {} : { heldWrites: (id: unknown) => lookup(id, { user, project }) }),
    });
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        try {
          return { status: "completed", result: await script(request.host), logs: [], truncated: false };
        } catch (cause) {
          return { status: "failed", failure: { kind: "script_error", message: cause instanceof Error ? cause.message : "failed" }, logs: [] };
        } finally {
          await request.host.close?.();
        }
      },
    };
    return runCodeTool(
      { script: "return 1;", project },
      {
        executor,
        audit,
        hostFor: () => host,
        newRunId: () => runId,
        now,
        ...(options.askable === false ? {} : { heldWritesCanBeAsked: true }),
        onWritesHeld: async (held) =>
          (await queue.raise({ trigger: "tier2_action", project: held.project, runId: held.runId, report: held.report, changeSet: { hash: held.hash, writes: held.writes }, heldFor: { user } })).id,
      },
    );
  };
  /** A run whose writes are held. Returns the ID the model was given. */
  const hold = async (user = "ana", project = "demo", calls: readonly Call[] = [MERGE, ISSUE]) => {
    const output = await run(user, project, async (host) => {
      for (const [path, args] of calls) await host.callTool(path, args);
      return "done";
    });
    if (output.status !== "paused") throw new Error(`expected a held run, got ${output.status}`);
    return { id: output.escalation_id, output };
  };
  /** A later run by `user` for `project` that asks about `id` and returns the answer. */
  const ask = async (id: unknown, user = "ana", project = "demo") => {
    const output = await run(user, project, (host) => host.callTool(HELD_WRITES_PATH, { id }));
    if (output.status !== "completed") throw new Error(`the asking run did not complete: ${output.status}`);
    return output.result;
  };
  const owner = (): Principal => ({ kind: "owner", id: "owner:1", twoFactorAt: clock.now - 1000 });
  const approve = async (id: string) => queue.resolve(owner(), id, "approve_as_shown", undefined, escalations.items.get(id)?.changeSet?.hash);
  return { clock, state, sent, queue, escalations, run, hold, ask, owner, approve, lookup };
}

describe("a model can ask what became of its held writes (FR-26, task 3.1.6)", () => {
  it("is told how to ask when its run is held, in a reply the contract allows", async () => {
    const { hold } = world();
    const { output } = await hold();
    expect(output.notices).toEqual([writesHeldNotice(2), HELD_ASK_NOTICE]);
    expect(codeToolOutputSchema.safeParse(output).success).toBe(true);
    // Where nothing can answer, the model is not told to ask.
    expect((await world({ askable: false }).hold()).output.notices).toEqual([writesHeldNotice(2)]);
  });

  it("answers waiting, then what the owner decided, with counts and never the writes themselves", async () => {
    const { hold, ask, approve, sent } = world();
    const { id } = await hold();
    expect(await ask(id)).toMatchObject({ status: "waiting", planned: 2 });
    expect(sent).toEqual([]);
    await approve(id);
    const answer = await ask(id);
    expect(answer).toMatchObject({ status: "approved", planned: 2, made: 2, alreadyMade: 0, sent: "all" });
    expect(JSON.stringify(answer)).not.toContain("4417");
    expect(JSON.stringify(answer)).not.toContain("merge_pull_request");
  });

  it("answers rejected and expired, and says nothing was written", async () => {
    const rejected = world();
    const first = await rejected.hold();
    await rejected.queue.resolve(rejected.owner(), first.id, "reject");
    expect(await rejected.ask(first.id)).toMatchObject({ status: "rejected", planned: 2, note: expect.stringContaining("Nothing was written") });

    const lapsed = world();
    const second = await lapsed.hold();
    lapsed.clock.now += 25 * HOUR;
    await lapsed.queue.expire();
    expect(await lapsed.ask(second.id)).toMatchObject({ status: "expired", note: expect.stringContaining("Nothing was written") });
    expect(lapsed.sent).toEqual([]);
  });

  it("says when sending stopped part-way, and when an approved set was dropped by a check", async () => {
    const stopped = world();
    const first = await stopped.hold();
    stopped.state.failTool = "create_issue";
    await stopped.approve(first.id);
    expect(await stopped.ask(first.id)).toMatchObject({ status: "approved", sent: "some", made: 1, failedAt: 2, note: expect.stringContaining("may or may not have been") });

    const dropped = world();
    const second = await dropped.hold();
    // The owner approves a set whose stored calls were changed after it was shown.
    const item = dropped.escalations.items.get(second.id);
    if (item?.changeSet === undefined) throw new Error("no held set");
    dropped.escalations.items.set(second.id, { ...item, changeSet: { hash: item.changeSet.hash, writes: item.changeSet.writes.slice(0, 1) } });
    await dropped.approve(second.id);
    expect(await dropped.ask(second.id)).toMatchObject({ status: "approved", sent: "none", made: 0, note: expect.stringContaining("nothing was written") });
  });
});

describe("the ID is random, bound and expiring, and is not a sign-in (FR-26)", () => {
  it("gives another user, another project and a guessed ID the same answer, word for word", async () => {
    const { hold, ask, approve } = world();
    const { id } = await hold("ana", "demo");
    await approve(id);
    const answers = [
      await ask(id, "ben", "demo"),
      await ask(id, "ana", "other"),
      await ask(id, "ben", "other"),
      await ask(`${id.slice(0, -1)}x`),
      await ask("held999aBcDeFgHiJkLmNoPqRsT"),
      await ask(""),
      await ask(undefined),
      await ask({ $ne: null }),
      await ask(["held001aBcDeFgHiJkLmNoPqRsT"]),
      await ask("short"),
      await ask("x".repeat(101)),
      await ask(`${id} `),
      await ask("../../held001aBcDeFgHiJkLmNoPqRsT"),
    ];
    for (const answer of answers) expect(answer).toEqual(UNKNOWN_HELD);
    // The rightful caller is still answered.
    expect(await ask(id, "ana", "demo")).toMatchObject({ status: "approved" });
  });

  it("stops answering seven days after the set was held, whatever became of it", async () => {
    const { hold, ask, approve, clock } = world();
    const { id } = await hold();
    await approve(id);
    clock.now = START + HELD_ID_LIFETIME_MS - 1000;
    expect(await ask(id)).toMatchObject({ status: "approved" });
    clock.now = START + HELD_ID_LIFETIME_MS + 1000;
    expect(await ask(id)).toEqual(UNKNOWN_HELD);
  });

  it("answers no one about a set that was held for no one, or about an item that is not a held set", async () => {
    const { queue, lookup, escalations } = world();
    const item = (await escalations.all())[0];
    expect(item).toBeUndefined();
    const anonymous = await queue.raise({ trigger: "tier2_action", project: "demo", runId: "run-a", changeSet: { hash: "0".repeat(64), writes: [] } });
    expect(await lookup(anonymous.id, { user: "", project: "demo" })).toEqual(UNKNOWN_HELD);
    expect(await lookup(anonymous.id, { user: "ana", project: "demo" })).toEqual(UNKNOWN_HELD);
    const other = await queue.raise({ trigger: "repeated_failure", project: "demo", runId: "run-b" });
    escalations.items.set(other.id, { ...other, heldFor: { user: "ana" } });
    expect(await lookup(other.id, { user: "ana", project: "demo" })).toEqual(UNKNOWN_HELD);
  });

  it("answers unknown when the queue cannot be read, without the store's own words", async () => {
    const failing = heldWritesLookup({ get: async () => Promise.reject(new Error("the database is down: secret detail")) }, () => START);
    expect(await failing("held001aBcDeFgHiJkLmNoPqRsT", { user: "ana", project: "demo" })).toEqual(UNKNOWN_HELD);
  });

  it("will not hold a set under a short ID", async () => {
    const queue = escalationQueue({ store: memoryEscalationStore(), control: memoryControlStore(), audit: auditLog(memoryAuditStore(), () => START), now: () => START, newId: () => "x".repeat(HELD_ID_MIN_CHARS - 1) });
    await expect(queue.raise({ trigger: "tier2_action", project: "demo", runId: "run-1", changeSet: { hash: "0".repeat(64), writes: [] } })).rejects.toThrow("a held change set needs a long random ID");
    // Other items are not held sets and keep whatever ID the queue gives them.
    expect((await queue.raise({ trigger: "repeated_failure", project: "demo", runId: "run-2" })).id).toHaveLength(HELD_ID_MIN_CHARS - 1);
  });

  it("gives nothing but an answer: an ID does not open a run, a write or the console", async () => {
    const { hold, ask, sent, escalations } = world();
    const { id } = await hold();
    const before = JSON.stringify([...escalations.items]);
    for (let n = 0; n < 5; n++) await ask(id, "ben");
    await ask(id);
    // Asking changed nothing and sent nothing.
    expect(JSON.stringify([...escalations.items])).toBe(before);
    expect(sent).toEqual([]);
  });

  it("does not exist where it was not set up: the path is refused like any unknown tool", async () => {
    const { hold, run } = world({ askable: false });
    const { id } = await hold();
    const output = await run("ana", "demo", (host) => host.callTool(HELD_WRITES_PATH, { id }));
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
  });

  it("obeys the owner's switches like every other call", async () => {
    const w = world();
    const { id } = await w.hold();
    await w.queue.raise({ trigger: "security_exception", project: "demo", runId: "run-sec" });
    const output = await w.run("ana", "demo", (host) => host.callTool(HELD_WRITES_PATH, { id }));
    expect(output.status).not.toBe("completed");
  });
});
