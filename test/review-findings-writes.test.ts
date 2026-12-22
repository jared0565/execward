/**
 * One test or more for each finding fixed after the third review by another
 * model family, of the code for writes (task G.10, the project's own part;
 * docs/reviews/G.10-writes-review.md), so that what was fixed stays fixed.
 *
 * Elsewhere: the database's side of F2, F3 and F12 is in d1-stores.test.ts, and
 * the console's side of F12 is in dependency-list.test.ts.
 */
import { describe, expect, it } from "vitest";
import { fakeToken } from "../src/adversarial/fixtures";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { CHANGE_SET_LIMITS, changeSetHash, changeSetProblems, policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { codeChanges, plainPath, type CodeWriteGate, type CodeWriteRule } from "../src/broker/code-writes";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore, pathOf, type PolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore, type QuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { runCodeTool, type RunHost } from "../src/code-tool/run";
import type { Principal } from "../src/console/console";
import { callGate, INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue, memoryEscalationStore, type EscalationItem, type EscalationStore, type HeldSetCommitter } from "../src/console/escalations";
import { heldWritesLookup } from "../src/console/held-writes";
import { GITHUB_API, githubGetJson, MAX_GITHUB_REPLY_BYTES } from "../src/connectors/github";
import type { PolicyRecord } from "../src/contracts/policy";
import type { Executor } from "../src/executor";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const HOUR = 3_600_000;
const START = 1_800_000_000_000;
const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };

/** A promise the test settles when it chooses. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const planned = (argsJson: string, path = "github_merge_pull_request", tier: 1 | 2 = 2): PlannedWrite => ({ index: 1, path, server: "github", tool: path.replace("github_", ""), tier, definitionHash: "a".repeat(64), argsJson, policy: "{}" });

/** A queue with one held set in it, and a count of how often that set was sent. */
async function heldSet(store: EscalationStore = memoryEscalationStore(), logDown: { down: boolean } = { down: false }) {
  const clock = { now: START };
  const realLog = auditLog(memoryAuditStore(), () => clock.now);
  const audit = { ...realLog, record: (entry: Parameters<typeof realLog.record>[0]) => (logDown.down ? Promise.reject(new Error("log down")) : realLog.record(entry)) };
  const sends: string[] = [];
  const gate = { wait: undefined as Promise<void> | undefined };
  const commitHeldSet: HeldSetCommitter = async (held) => {
    sends.push(held.hash);
    await gate.wait;
    return { status: "committed", hash: held.hash, done: [{ index: 1, path: "github_merge_pull_request", resultBytes: 2 }] };
  };
  const queue = escalationQueue({ store, control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }), audit: audit as never, now: () => clock.now, newId: () => "held1aBcDeFgHiJkLmNoPqRsT", commitHeldSet });
  const hash = "c".repeat(64);
  const item = await queue.raise({ trigger: "tier2_action", project: "demo", runId: "run-1", changeSet: { hash, writes: [planned('{"number":3}')] }, context: { everyCheckPassed: true } });
  const owner = (): Principal => ({ kind: "owner", id: "owner:1", twoFactorAt: clock.now - 1000 });
  return { clock, sends, gate, queue, item, hash, owner, store };
}

describe("F1: a held set past its time is not sent, whether or not the job that closes old items ran", () => {
  it("refuses an approval at the time limit and after it, sends nothing, and still lets the set be rejected", async () => {
    const { clock, sends, queue, item, hash, owner } = await heldSet();
    expect(item.expiresAt).toBe(START + 24 * HOUR);
    // The job that closes old items has not run: the item is still open.
    clock.now = START + 24 * HOUR;
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("time ran out");
    clock.now = START + 30 * HOUR;
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("time ran out");
    expect(sends).toEqual([]);
    expect(await queue.resolve(owner(), item.id, "reject", "too late")).toMatchObject({ status: "resolved", resolution: { optionId: "reject" } });
    expect(sends).toEqual([]);
  });

  it("still sends one approved a moment before the limit", async () => {
    const { clock, sends, queue, item, hash, owner } = await heldSet();
    clock.now = START + 24 * HOUR - 1;
    expect(await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).toMatchObject({ status: "resolved", changeSet: { result: { status: "committed" } } });
    expect(sends).toEqual([hash]);
  });
});

describe("F2: one decision ends a held set, and only an approval that won sends it", () => {
  /** A store whose reads all see the open item until told otherwise: two requests working from one snapshot. */
  function racingStore() {
    const inner = memoryEscalationStore();
    const snapshot = { item: undefined as EscalationItem | undefined };
    const store: EscalationStore = { ...inner, get: async (id) => snapshot.item ?? inner.get(id) };
    return { store, inner, snapshot };
  }

  it("sends nothing for an approval whose item a rejection closed first", async () => {
    const { store, inner, snapshot } = racingStore();
    const { sends, queue, item, hash, owner } = await heldSet(store);
    snapshot.item = item;
    // Both requests read the item as open. The rejection is stored first.
    await queue.resolve(owner(), item.id, "reject", "not this one");
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("closed by another request");
    expect(sends).toEqual([]);
    expect(inner.items.get(item.id)).toMatchObject({ status: "resolved", resolution: { optionId: "reject" } });
  });

  it("sends a set once when two approvals are made at once, and does not let a rejection or an expiry overwrite what was sent", async () => {
    const { store, inner, snapshot } = racingStore();
    const { clock, sends, gate, queue, item, hash, owner } = await heldSet(store);
    snapshot.item = item;
    const sending = deferred<void>();
    gate.wait = sending.promise;
    const first = queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    const second = queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash);
    await expect(second).rejects.toThrow("closed by another request");
    // While the first is still sending, a rejection and the expiry job both arrive working from the open item.
    await expect(queue.resolve(owner(), item.id, "reject", "changed my mind")).rejects.toThrow("closed by another request");
    clock.now = START + 25 * HOUR;
    expect(await queue.expire()).toEqual([]);
    sending.resolve();
    expect(await first).toMatchObject({ status: "resolved", resolution: { optionId: "approve_as_shown" }, changeSet: { result: { status: "committed", made: 1 } } });
    expect(sends).toEqual([hash]);
    expect(inner.items.get(item.id)).toMatchObject({ status: "resolved", resolution: { optionId: "approve_as_shown" } });
  });

  it("expires an open item once, and not one already decided", async () => {
    const { clock, queue, item, owner, store } = await heldSet();
    clock.now = START + 25 * HOUR;
    expect((await queue.expire()).map((closed) => closed.status)).toEqual(["expired"]);
    expect(await queue.expire()).toEqual([]);
    await expect(queue.resolve(owner(), item.id, "reject", "late")).rejects.toThrow("already expired");
    expect((await store.get(item.id))?.status).toBe("expired");
  });
});

describe("F3: asking the ledger about a write changes nothing", () => {
  it("never shows a write as accepted that was only sent, even to a reader that asks while another is asking", async () => {
    const inner = memoryQuotaStore();
    const reads = { held: 0, acquired: [] as string[], released: [] as string[] };
    const pause = { at: undefined as Promise<void> | undefined };
    const store: QuotaStore = {
      ...inner,
      acquire: async (key, ...rest) => (reads.acquired.push(key), inner.acquire(key, ...rest)),
      release: async (key, holder) => (reads.released.push(key), inner.release(key, holder)),
      held: async (key, now) => {
        reads.held += 1;
        await pause.at;
        return inner.held(key, now);
      },
    };
    const ledger = (runId: string) => quotaWriteLedger(store, { project: "demo", runId }, () => START);
    const write = planned('{"title":"a"}', "github_create_issue", 1);
    expect(await ledger("run-1").begin(write)).toBe("new");

    // Run 2 asks and is held up part-way through. Run 3 asks meanwhile.
    const held = deferred<void>();
    pause.at = held.promise;
    const second = ledger("run-2").begin(write);
    const third = ledger("run-3").begin(write);
    held.resolve();
    expect(await Promise.all([second, third])).toEqual(["unknown", "unknown"]);
    // Asking took and freed nothing: the only slot ever taken is the one that says the write was sent.
    expect(reads.acquired.filter((key) => key.startsWith("write-made:"))).toEqual([]);
    expect(reads.released).toEqual([]);

    // The sender's own mark is then kept, and everyone reads it.
    await ledger("run-1").made(write);
    expect(await ledger("run-4").begin(write)).toBe("made");
    expect(await ledger("run-2").begin(write)).toBe("made");
  });

  it("lets the real mark be set while another run is asking", async () => {
    const inner = memoryQuotaStore();
    const asking = deferred<void>();
    const store: QuotaStore = { ...inner, held: async (key, now) => (await asking.promise, inner.held(key, now)) };
    const write = planned('{"title":"b"}', "github_create_issue", 1);
    const sender = quotaWriteLedger(inner, { project: "demo", runId: "run-1" }, () => START);
    expect(await sender.begin(write)).toBe("new");
    const other = quotaWriteLedger(store, { project: "demo", runId: "run-2" }, () => START).begin(write);
    await sender.made(write);
    asking.resolve();
    expect(await other).toBe("made");
    expect(await quotaWriteLedger(inner, { project: "demo", runId: "run-3" }, () => START).begin(write)).toBe("made");
  });

  it("stops a set, and sends nothing after, at a write that was sent and never answered", async () => {
    const quota = memoryQuotaStore();
    const records = [record("create_issue", { tier: 1 }), record("add_label", { tier: 1 })];
    const sent: string[] = [];
    const writes = [planned('{"title":"a"}', "github_create_issue", 1), { ...planned('{"label":"bug"}', "github_add_label", 1), index: 2 }].map((write) => ({ ...write, definitionHash: records[0]?.definitionHash ?? "", policy: write.policy }));
    // An earlier run sent the first write and heard nothing.
    expect(await quotaWriteLedger(quota, { project: "demo", runId: "run-0" }, () => START).begin(writes[0] as PlannedWrite)).toBe("new");
    const outcome = await commitChangeSet(writes, {
      store: { get: async (path) => records.find((entry) => pathOf(entry) === path) },
      door: openDoor(async ({ record: called }) => (sent.push(called.tool), { ok: true })),
      definitionFor: async () => DEFINITION,
      ledger: quotaWriteLedger(quota, { project: "demo", runId: "run-1" }, () => START),
    });
    // Whatever the checks before it say, nothing is sent: either the set is refused whole or it stops at write 1.
    expect(sent).toEqual([]);
    expect(["dropped", "stopped"]).toContain(outcome.status);
  });
});

describe("F4: every file a code write names is among the files checked", () => {
  const text = (args: unknown, key: string): string | undefined => {
    const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
    return typeof value === "string" ? value : undefined;
  };
  const PUSH: CodeWriteRule = { path: "github_push_files", repository: (args) => text(args, "repository"), branch: (args) => text(args, "branch"), files: (args) => (args as { files: Record<string, string> }).files };

  it("refuses a path with __proto__ in it", () => {
    for (const path of ["__proto__", "src/__proto__", "__proto__/a.js", "a/__proto__/b.js"]) expect(plainPath(path), path).toBe(false);
    // Names that only look like it are ordinary files.
    for (const path of ["proto.js", "__proto__.js", "src/constructor", "toString", "hasOwnProperty"]) expect(plainPath(path), path).toBe(true);
  });

  it("does not place a write whose files include one named __proto__, so the set is refused", () => {
    const argsJson = '{"repository":"acme/site","branch":"execward/x","files":{"__proto__":"module.exports = 1;","a.js":"1"}}';
    const { changes, unplaced } = codeChanges([planned(argsJson, "github_push_files", 1)], [PUSH]);
    expect(changes).toEqual([]);
    expect(unplaced.map((write) => write.index)).toEqual([1]);
  });

  it("keeps every other name as a file of its own, including names an ordinary object already has", () => {
    const files = { constructor: "a", toString: "b", hasOwnProperty: "c", "src/valueOf": "d" };
    const argsJson = JSON.stringify({ repository: "acme/site", branch: "execward/x", files });
    const { changes, unplaced } = codeChanges([planned(argsJson, "github_push_files", 1)], [PUSH]);
    expect(unplaced).toEqual([]);
    expect(Object.keys(changes[0]?.files ?? {}).sort()).toEqual(Object.keys(files).sort());
    expect({ ...changes[0]?.files }).toEqual(files);
  });
});

describe("F7: a tool's record changed while the project's checks ran is not missed", () => {
  const RECORDS = [record("push_files", { tier: 1, writesCode: true })];
  const PUSH: CodeWriteRule = {
    path: "github_push_files",
    repository: (args) => (args as { repository: string }).repository,
    branch: (args) => (args as { branch: string }).branch,
    files: (args) => (args as { files: Record<string, string> }).files,
  };

  async function during(change: (state: { records: PolicyRecord[]; definition: typeof DEFINITION | undefined }) => void) {
    const state: { records: PolicyRecord[]; definition: typeof DEFINITION | undefined } = { records: [...RECORDS], definition: DEFINITION };
    const policy: PolicyStore = { get: async (path) => state.records.find((entry) => pathOf(entry) === path), list: async () => state.records };
    const sent: string[] = [];
    const upstream: Upstream = async ({ record: called }) => (sent.push(called.tool), { ok: true });
    const gate: CodeWriteGate = {
      rules: [PUSH],
      defaultBranch: async () => "main",
      // The checks take minutes. The change is made while they run.
      runChecks: async () => (change(state), [{ name: "tests", passed: true }]),
    };
    const host = brokerHost({ store: policy, upstream, definitionFor: async () => state.definition, writes: "record", writeDoor: openDoor(upstream), ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START), codeWrites: gate });
    await host.callTool("github_push_files", { repository: "acme/site", branch: "execward/fix", files: { "a.js": "1" } });
    await host.close?.();
    return { outcome: await host.commitWrites(), sent };
  }

  it("sends the write when nothing changed", async () => {
    const { outcome, sent } = await during(() => undefined);
    expect(outcome.status).toBe("committed");
    expect(sent).toEqual(["push_files"]);
  });

  it("drops the set when the tool's record was removed during the checks", async () => {
    const { outcome, sent } = await during((state) => void (state.records = []));
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(sent).toEqual([]);
  });

  it("drops the set when the tool's policy was changed during the checks", async () => {
    const { outcome, sent } = await during((state) => void (state.records = [record("push_files", { tier: 2, writesCode: true })]));
    expect(outcome.status).toBe("dropped");
    expect(sent).toEqual([]);
  });

  it("drops the set when the tool's definition went away during the checks", async () => {
    const { outcome, sent } = await during((state) => void (state.definition = undefined));
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(sent).toEqual([]);
  });
});

describe("F8: what is checked is what is kept and sent", () => {
  const records = [record("create_issue", { tier: 1 })];
  const host = (inputSchema: unknown) => {
    const sent: unknown[] = [];
    const broker = brokerHost({
      store: memoryPolicyStore(records),
      upstream: async ({ args }) => (sent.push(args), { ok: true }),
      definitionFor: async () => ({ description: "test tool", inputSchema }),
      writes: "record", writeDoor: openDoor(async ({ args }) => (sent.push(args), { ok: true })),
      ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START),
    });
    return { broker, sent };
  };

  it("refuses a value that passes as it arrived and would be written as something else", async () => {
    const schema = { type: "object", additionalProperties: false, properties: { when: { type: "object", additionalProperties: true } } };
    const { broker, sent } = host(schema);
    // A date is an object here and text once written down.
    await expect(broker.callTool("github_create_issue", { when: new Date(0) })).rejects.toThrow("schema_invalid");
    // So is anything that says how it wants to be written.
    await expect(broker.callTool("github_create_issue", { when: { toJSON: () => "not an object" } })).rejects.toThrow("schema_invalid");
    await broker.close?.();
    expect(await broker.commitWrites()).toEqual({ status: "nothing" });
    expect(sent).toEqual([]);
  });

  it("still records a plain value", async () => {
    const schema = { type: "object", additionalProperties: false, properties: { when: { type: "object", additionalProperties: true } } };
    const { broker, sent } = host(schema);
    await broker.callTool("github_create_issue", { when: { day: 1 } });
    await broker.close?.();
    expect((await broker.commitWrites()).status).toBe("committed");
    expect(sent).toEqual([{ when: { day: 1 } }]);
  });
});

describe("F9: a run that read more than it may handle writes nothing, and its refusal repeats nothing", () => {
  it("drops the set without asking for it to be sent, and names nothing the script chose", async () => {
    const records = [record("create_issue", { tier: 1 })];
    const sent: unknown[] = [];
    const broker = brokerHost({
      store: memoryPolicyStore(records),
      upstream: async ({ args }) => (sent.push(args), { ok: true }),
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(async ({ args }) => (sent.push(args), { ok: true })),
      ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START),
    });
    let asked = 0;
    // The run is known to have read confidential data, and the project may handle only public data.
    const host: RunHost = { ...broker, provenance: () => ({ dataClass: "confidential", records: 3 }), commitWrites: () => ((asked += 1), broker.commitWrites()) };
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        await request.host.callTool("github_create_issue", { title: "MARKER-from-what-was-read" });
        await request.host.close?.();
        return { status: "completed", result: "MARKER-from-what-was-read", logs: [], truncated: false };
      },
    };
    const entries = memoryAuditStore();
    let clock = START;
    const output = await runCodeTool({ script: "return 1;", project: "demo" }, { executor, audit: auditLog(entries, () => clock), hostFor: () => host, newRunId: () => "run-1", now: () => (clock += 10), allowedDataClass: () => "public" });
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" }, report: { recordsWritten: 0 } });
    expect(asked).toBe(0);
    expect(sent).toEqual([]);
    expect(JSON.stringify(output)).not.toContain("MARKER");
  });
});

describe("F11: a reply from GitHub over the limit is dropped as it arrives", () => {
  const TOKEN = fakeToken();
  /** A reply of `pieces` pieces of `size` bytes each, and how many of them were taken. */
  function streamed(pieces: number, size: number, fill = 0x20) {
    const taken = { pieces: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (taken.pieces >= pieces) return controller.close();
        taken.pieces += 1;
        controller.enqueue(new Uint8Array(size).fill(fill));
      },
      cancel() {
        taken.cancelled = true;
      },
    });
    return { response: new Response(body, { status: 200, headers: { "content-type": "application/json" } }), taken };
  }
  const deps = (response: Response) => ({ token: () => TOKEN, fetch: async () => response });

  it("stops reading once the limit is passed, and does not take the rest", async () => {
    const piece = 256 * 1024;
    const { response, taken } = streamed(400, piece);
    await expect(githubGetJson(deps(response), `${GITHUB_API}/repos/a/b`)).rejects.toThrow("larger than the connector reads");
    expect(taken.cancelled).toBe(true);
    // 100 MB was on offer. Little more than the limit was taken.
    expect(taken.pieces).toBeLessThanOrEqual(MAX_GITHUB_REPLY_BYTES / piece + 3);
  });

  it("counts bytes, not characters", async () => {
    // Each character here is three bytes: under the limit in characters, over it in bytes.
    const characters = Math.floor(MAX_GITHUB_REPLY_BYTES / 2);
    const text = JSON.stringify({ text: "€".repeat(characters) });
    expect(text.length).toBeLessThan(MAX_GITHUB_REPLY_BYTES);
    await expect(githubGetJson(deps(new Response(text)), `${GITHUB_API}/repos/a/b`)).rejects.toThrow("larger than the connector reads");
  });

  it("still reads a reply under the limit", async () => {
    expect(await githubGetJson(deps(Response.json({ name: "site", note: "€" })), `${GITHUB_API}/repos/a/b`)).toEqual({ name: "site", note: "€" });
  });
});

// The second pass (docs/reviews/G.10-writes-recheck.json). Its F10 is in executor-dynamic-worker.test.ts.

describe("second pass F1: a package taken off the list while the checks ran is not let through", () => {
  const PUSH: CodeWriteRule = {
    path: "github_push_files",
    repository: (args) => (args as { repository: string }).repository,
    branch: (args) => (args as { branch: string }).branch,
    files: (args) => (args as { files: Record<string, string> }).files,
  };
  async function adding(duringChecks: (allow: { list: string[] }) => void) {
    const allow = { list: ["npm:date-fns"] };
    const sent: string[] = [];
    const gate: CodeWriteGate = {
      rules: [PUSH],
      defaultBranch: async () => "main",
      runChecks: async () => (duringChecks(allow), [{ name: "tests", passed: true }]),
      currentFile: async (_repository, _branch, path) => (path === "package.json" ? JSON.stringify({ name: "site", dependencies: {} }) : undefined),
      dependencyAllowlist: async () => allow.list,
    };
    const host = brokerHost({
      store: memoryPolicyStore([record("push_files", { tier: 1, writesCode: true })]),
      upstream: async ({ record: called }) => (sent.push(called.tool), { ok: true }),
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(async ({ record: called }) => (sent.push(called.tool), { ok: true })),
      ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START),
      codeWrites: gate,
    });
    await host.callTool("github_push_files", { repository: "acme/site", branch: "execward/add", files: { "package.json": JSON.stringify({ name: "site", dependencies: { "date-fns": "^4.1.0" } }) } });
    await host.close?.();
    return { outcome: await host.commitWrites(), sent };
  }

  it("holds the set for the owner when the list did not change", async () => {
    const { outcome, sent } = await adding(() => undefined);
    expect(outcome).toMatchObject({ status: "held", newDependencies: ["npm:date-fns"] });
    expect(sent).toEqual([]);
  });

  it("drops the set when the name was taken off during the checks", async () => {
    const { outcome, sent } = await adding((allow) => void (allow.list = []));
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(sent).toEqual([]);
  });
});

describe("second pass F2: a switch thrown while the ledger is asked still stops the write", () => {
  it("sends nothing, and leaves the write free to be asked for again", async () => {
    const quota = memoryQuotaStore();
    const state = { off: false, throwDuringBegin: true };
    const sent: string[] = [];
    const run = (runId: string) => {
      const inner = quotaWriteLedger(quota, { project: "demo", runId }, () => START);
      const ledger = {
        ...inner,
        begin: async (write: PlannedWrite) => {
          const answer = await inner.begin(write);
          // The owner throws the switch while the ledger's answer is on its way back.
          if (state.throwDuringBegin) state.off = true;
          return answer;
        },
      };
      return brokerHost({
        store: memoryPolicyStore([record("create_issue", { tier: 1 })]),
        upstream: async ({ record: called }) => (sent.push(called.tool), { ok: true }),
        definitionFor: async () => DEFINITION,
        writes: "record", writeDoor: openDoor(async ({ record: called }) => (sent.push(called.tool), { ok: true })),
        control: async () => (state.off ? { code: "code_mode_off", message: "code mode is off" } : undefined),
        ledger,
      });
    };
    const first = run("run-1");
    await first.callTool("github_create_issue", { title: "a" });
    await first.close?.();
    expect(await first.commitWrites()).toMatchObject({ status: "dropped", error: { code: "code_mode_off" } });
    expect(sent).toEqual([]);

    // Switched back on: the same write is sent, not refused for a day as one that got no answer.
    state.off = false;
    state.throwDuringBegin = false;
    const second = run("run-2");
    await second.callTool("github_create_issue", { title: "a" });
    await second.close?.();
    expect((await second.commitWrites()).status).toBe("committed");
    expect(sent).toEqual(["create_issue"]);
  });
});

describe("second pass F3: only the request that closes a security item changes the switches", () => {
  function incidents(store: EscalationStore = memoryEscalationStore()) {
    let ids = 0;
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    const queue = escalationQueue({ store, control, audit: auditLog(memoryAuditStore(), () => START), now: () => START, newId: () => `item${++ids}aBcDeFgHiJkLmNoPqRsT` });
    const owner: Principal = { kind: "owner", id: "owner:1", twoFactorAt: START - 1000 };
    return { queue, control, owner };
  }

  it("leaves the project paused when the request lost the closing of the item", async () => {
    const inner = memoryEscalationStore();
    const { queue, control, owner } = incidents({ ...inner, close: async () => false });
    const item = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-1", context: { toolPath: "github_get_file" } });
    expect(control.current().pausedProjects).toEqual(["work"]);
    await expect(queue.resolve(owner, item.id, "false_positive", "looked at it")).rejects.toThrow("closed by another request");
    await expect(queue.resolve(owner, item.id, "block_tool")).rejects.toThrow("closed by another request");
    await expect(queue.resolve(owner, item.id, "keep_paused")).rejects.toThrow("closed by another request");
    expect(control.current()).toMatchObject({ pausedProjects: ["work"], blockedTools: [] });
  });

  it("keeps the project paused while another security item for it is still open", async () => {
    const { queue, control, owner } = incidents();
    const first = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-1" });
    const second = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-2" });
    const elsewhere = await queue.raise({ trigger: "security_exception", project: "other", runId: "run-3" });
    await queue.resolve(owner, first.id, "false_positive", "the first was nothing");
    expect(control.current().pausedProjects).toEqual(["work", "other"]);
    // Another project's item does not keep this one paused.
    await queue.resolve(owner, second.id, "false_positive", "nor was the second");
    expect(control.current().pausedProjects).toEqual(["other"]);
    await queue.resolve(owner, elsewhere.id, "false_positive", "nor that");
    expect(control.current().pausedProjects).toEqual([]);
  });
});

describe("second pass F8: an approved set is not sent unless the approval is in the audit log", () => {
  it("sends nothing when the log cannot be written, and uses the approval up", async () => {
    const logDown = { down: false };
    const { sends, queue, item, hash, owner } = await heldSet(memoryEscalationStore(), logDown);
    logDown.down = true;
    expect(await queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).toMatchObject({ status: "resolved", changeSet: { result: { status: "dropped", errorCode: "policy_denied", made: 0 } } });
    expect(sends).toEqual([]);
    logDown.down = false;
    await expect(queue.resolve(owner(), item.id, "approve_as_shown", undefined, hash)).rejects.toThrow("already resolved");
    expect(sends).toEqual([]);
  });

  it("still lets a set be rejected when the log cannot be written", async () => {
    const logDown = { down: false };
    const { sends, queue, item, owner } = await heldSet(memoryEscalationStore(), logDown);
    logDown.down = true;
    expect(await queue.resolve(owner(), item.id, "reject", "no")).toMatchObject({ status: "resolved", resolution: { optionId: "reject" } });
    expect(sends).toEqual([]);
  });
});

describe("second pass F9: an accepted mark does not outlive the sending it belongs to", () => {
  it("does not read an earlier sending's mark as a later sending having been accepted", async () => {
    const store = memoryQuotaStore();
    const clock = { now: 0 };
    const WINDOW = 1000;
    const ledger = (runId: string) => quotaWriteLedger(store, { project: "demo", runId }, () => clock.now, WINDOW);
    const write = planned('{"title":"a"}', "github_create_issue", 1);
    const first = ledger("run-1");
    expect(await first.begin(write)).toBe("new");
    // Accepted late in the window.
    clock.now = 600;
    await first.made(write);
    expect(await ledger("run-2").begin(write)).toBe("made");
    // The window ends. A new run sends the same write again and has not yet heard back.
    clock.now = 1001;
    expect(await ledger("run-3").begin(write)).toBe("new");
    clock.now = 1002;
    expect(await ledger("run-4").begin(write)).toBe("unknown");
  });

  it("takes back the record of a write that was not sent after all, and only its own", async () => {
    const store = memoryQuotaStore();
    const ledger = (runId: string) => quotaWriteLedger(store, { project: "demo", runId }, () => START);
    const write = planned('{"title":"a"}', "github_create_issue", 1);
    const first = ledger("run-1");
    expect(await first.begin(write)).toBe("new");
    // Another run cannot take back what it did not take.
    await ledger("run-2").unsent(write);
    expect(await ledger("run-2").begin(write)).toBe("unknown");
    await first.unsent(write);
    expect(await ledger("run-3").begin(write)).toBe("new");
  });
});

// The third pass (docs/reviews/G.10-writes-recheck-2.json). Its F4 is in output-hygiene.test.ts
// and its F7 in approval.test.ts.

describe("third pass F1: closing a security item does not end a pause the owner set by hand", () => {
  function paused() {
    let ids = 0;
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true, pausedProjects: ["work"] });
    const queue = escalationQueue({ store: memoryEscalationStore(), control, audit: auditLog(memoryAuditStore(), () => START), now: () => START, newId: () => `item${++ids}aBcDeFgHiJkLmNoPqRsT` });
    const owner: Principal = { kind: "owner", id: "owner:1", twoFactorAt: START - 1000 };
    return { queue, control, owner };
  }

  it("leaves the project paused when it was paused before the item was raised", async () => {
    const { queue, control, owner } = paused();
    const item = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-1" });
    expect(item.ownerPaused).toBe(true);
    await queue.resolve(owner, item.id, "false_positive", "nothing in it");
    expect(control.current().pausedProjects).toEqual(["work"]);
  });

  it("carries that over to a second item raised while the first is open", async () => {
    const { queue, control, owner } = paused();
    const first = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-1" });
    const second = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-2" });
    expect(second.ownerPaused).toBe(true);
    await queue.resolve(owner, first.id, "false_positive", "nothing");
    await queue.resolve(owner, second.id, "false_positive", "nothing");
    expect(control.current().pausedProjects).toEqual(["work"]);
  });

  it("does not mark an item whose own raising paused the project, nor a second one after it", async () => {
    let ids = 0;
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    const queue = escalationQueue({ store: memoryEscalationStore(), control, audit: auditLog(memoryAuditStore(), () => START), now: () => START, newId: () => `item${++ids}aBcDeFgHiJkLmNoPqRsT` });
    const first = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-1" });
    const second = await queue.raise({ trigger: "security_exception", project: "work", runId: "run-2" });
    expect(first.ownerPaused).toBeUndefined();
    expect(second.ownerPaused).toBeUndefined();
  });
});

describe("third pass F2: an approval is bound to everything the owner is shown of a write", () => {
  const rec = record("create_issue", { tier: 1 });
  const write: PlannedWrite = { index: 1, path: pathOf(rec), server: rec.server, tool: rec.tool, tier: 1, definitionHash: rec.definitionHash, argsJson: '{"title":"a"}', policy: policyFingerprint(rec) };

  it("gives a different hash when the server, the tool or the policy of a stored write is changed", async () => {
    const base = await changeSetHash([write]);
    expect(await changeSetHash([{ ...write }])).toBe(base);
    expect(await changeSetHash([{ ...write, server: "other" }])).not.toBe(base);
    expect(await changeSetHash([{ ...write, tool: "delete_branch" }])).not.toBe(base);
    expect(await changeSetHash([{ ...write, policy: "{}" }])).not.toBe(base);
  });

  it("refuses a write that names a server or tool other than the one at its path", () => {
    const current = new Map([[write.path, rec]]);
    expect(changeSetProblems([write], current)).toEqual([]);
    expect(changeSetProblems([{ ...write, tool: "delete_branch" }], current).map((problem) => problem.code)).toEqual(["policy_denied"]);
    expect(changeSetProblems([{ ...write, server: "other" }], current).map((problem) => problem.code)).toEqual(["policy_denied"]);
  });
});

describe("third pass F3: an allowlist refusal repeats no name the script chose", () => {
  it("does not say which field held the address", async () => {
    const host = brokerHost({
      store: memoryPolicyStore([record("list_issues", { destinationAllowlist: ["api.github.com"] })]),
      upstream: async () => ({ ok: true }),
      // Any field name is allowed, and every value is an address: the name is the script's to choose.
      definitionFor: async () => ({ description: "test tool", inputSchema: { type: "object", additionalProperties: { type: "string", format: "uri" } } }),
    });
    const refused = await host.callTool("github_list_issues", { "SENTINEL-chosen-by-the-script": "https://evil.example.org/" }).then(
      () => "not refused",
      (error: unknown) => String(error instanceof Error ? error.message : error),
    );
    expect(refused).toContain("policy_denied");
    expect(refused).not.toContain("SENTINEL");
    expect(JSON.stringify(host.securityError?.() ?? null)).not.toContain("SENTINEL");
  });
});

describe("third pass F6: the size limit on a set is kept as each write is recorded", () => {
  it("ends the run at the write that takes the set over the limit", async () => {
    const host = brokerHost({
      store: memoryPolicyStore([record("create_issue", { tier: 1 })]),
      upstream: async () => ({ ok: true }),
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(async () => ({ ok: true })),
      ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START),
    });
    const each = Math.floor(CHANGE_SET_LIMITS.maxBytes / 4);
    let recorded = 0;
    let refusal = "";
    for (let n = 0; n < 6 && refusal === ""; n++) {
      await host.callTool("github_create_issue", { title: `${n}`, body: "x".repeat(each) }).then(
        () => void (recorded += 1),
        (error: unknown) => void (refusal = String(error instanceof Error ? error.message : error)),
      );
    }
    // Three fit under the limit with their wrapping; the fourth takes it over.
    expect(recorded).toBe(3);
    expect(refusal).toContain("quota_exceeded");
    expect(host.securityError?.()).toMatchObject({ code: "quota_exceeded" });
  });

  it("records a write that takes the set to the limit exactly, and refuses one byte more (task G.25)", async () => {
    const args = (bytes: number) => ({ title: "t", body: "x".repeat(bytes - JSON.stringify({ title: "t", body: "" }).length) });
    const answer = async (bytes: number): Promise<string> => {
      const host = brokerHost({
        store: memoryPolicyStore([record("create_issue", { tier: 1 })]),
        upstream: async () => ({ ok: true }),
        definitionFor: async () => DEFINITION,
        writes: "record", writeDoor: openDoor(async () => ({ ok: true })),
        ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => START),
      });
      return host.callTool("github_create_issue", args(bytes)).then(
        () => "recorded",
        (error: unknown) => String(error instanceof Error ? error.message : error),
      );
    };
    expect(await answer(CHANGE_SET_LIMITS.maxBytes)).toBe("recorded");
    expect(await answer(CHANGE_SET_LIMITS.maxBytes + 1)).toContain("bytes of write arguments was reached");
  });
});

// The review of task 3.1.3 (docs/reviews/3.1.3-wiring-review.json). Its F8 is in d1-stores.test.ts.

describe("wiring review F5: one reading of the switches answers all four questions", () => {
  const ON = { ...INITIAL_CONTROL_STATE, codeMode: true };
  /** A store that answers each read with the next state given, and counts the reads. */
  const reading = (...states: (typeof ON)[]) => {
    let reads = 0;
    const store = { read: async () => states[Math.min(reads++, states.length - 1)] ?? ON, write: async () => false };
    return { store, reads: () => reads };
  };

  it("reads once, so a kill that a second reading would have shown cannot be read and then ignored", async () => {
    const { store, reads } = reading(ON, { ...ON, killed: true });
    expect(await callGate(store, "work")("github_get_file")).toBeUndefined();
    expect(reads()).toBe(1);
    // The next call reads again, and is stopped.
    expect(await callGate(store, "work")("github_get_file")).toMatchObject({ code: "code_mode_off" });
  });

  it("still answers each question from that one reading", async () => {
    expect(await callGate(reading({ ...ON, killed: true }).store, "work")("t")).toMatchObject({ code: "code_mode_off" });
    expect(await callGate(reading({ ...ON, codeMode: false }).store, "work")("t")).toMatchObject({ code: "code_mode_off" });
    expect(await callGate(reading({ ...ON, pausedProjects: ["work"] }).store, "work")("t")).toMatchObject({ code: "code_mode_off" });
    expect(await callGate(reading({ ...ON, pausedProjects: ["other"] }).store, "work")("t")).toBeUndefined();
    expect(await callGate(reading({ ...ON, blockedTools: ["t"] }).store, "work")("t")).toMatchObject({ code: "policy_denied" });
    expect(await callGate(reading({ ...ON, blockedTools: ["t"] }).store, "work")("u")).toBeUndefined();
    const broken = { read: async () => Promise.reject(new Error("down")), write: async () => false };
    expect(await callGate(broken, "work")("t")).toMatchObject({ code: "code_mode_off" });
  });
});

describe("wiring review F7: a sender that broke is not said to have stopped at any one write", () => {
  it("keeps no count and no place, and the lookup says what was sent is not known", async () => {
    const store = memoryEscalationStore();
    const clock = { now: START };
    const sends: number[] = [];
    const queue = escalationQueue({
      store,
      control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }),
      audit: auditLog(memoryAuditStore(), () => clock.now),
      now: () => clock.now,
      newId: () => "held1aBcDeFgHiJkLmNoPqRsT",
      // It sends two writes and then breaks on something of its own.
      commitHeldSet: async () => {
        sends.push(1, 2);
        throw new Error("broke after sending");
      },
    });
    const hash = "c".repeat(64);
    const writes = [planned('{"number":3}'), { ...planned('{"number":4}'), index: 2 }];
    const item = await queue.raise({ trigger: "tier2_action", project: "demo", runId: "run-1", changeSet: { hash, writes }, heldFor: { user: "owner:1" }, context: { everyCheckPassed: true } });
    const resolved = await queue.resolve({ kind: "owner", id: "owner:1", twoFactorAt: START - 1000 }, item.id, "approve_as_shown", undefined, hash);
    expect(sends).toEqual([1, 2]);
    expect(resolved.changeSet?.result).toMatchObject({ unknown: true, made: 0 });
    expect(resolved.changeSet?.result?.failedAt).toBeUndefined();
    const answer = await heldWritesLookup(store, () => clock.now)(item.id, { user: "owner:1", project: "demo" });
    expect(answer).toMatchObject({ status: "approved", planned: 2, sent: "not_known" });
    expect(JSON.stringify(answer)).not.toContain("failedAt");
    expect(JSON.stringify(answer)).not.toContain("none after it");
  });
});
