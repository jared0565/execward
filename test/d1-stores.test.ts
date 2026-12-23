/**
 * The database-backed stores, on the local D1 database inside the local
 * Workers runtime, through the test-only Worker in ./workers/harness.ts.
 *
 * Local D1 is SQLite, as deployed D1 is, so the SQL is the same. What this
 * cannot show is behaviour under real concurrent Workers; the "all at once"
 * cases below run in one process.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { INITIAL_CONTROL_STATE, type ControlState } from "../src/console/control";
import { ESCALATION_MENU, type EscalationItem } from "../src/console/escalations";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;

beforeAll(async () => {
  worker = await unstable_startWorker({ config: "test/workers/wrangler.jsonc", 
    // Its own local database folder: another test file uses the same Worker, and two processes on one SQLite file lock each other.
    dev: { server: { port: 0 }, inspector: false, logLevel: "error", persist: "test/workers/.wrangler/state-stores" },
  });
  // The runtime is handed back before it is ready: the first request waits while the Worker is
  // built and the database opened. That request is made here, so that the wait counts as setup
  // and not against the first test, which took 2.3 seconds alone with it and 0.6 without. At
  // the push gate on 2026-12-22 the first test was given up at its thirty seconds; that it was
  // still waiting for the startup then is likely, and was not seen.
  // The request changes nothing a test relies on: every request starts from empty tables.
  await stores([]);
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

type Result = { value: unknown } | { error: string };
interface Reply {
  readonly results: Result[];
  readonly counters: { id: string; total: number }[];
  readonly slots: string[];
}
type Op = [store: string, op: string, ...args: unknown[]];

async function stores(ops: readonly Op[], options: { together?: boolean; noTables?: boolean; rawSql?: string[] } = {}): Promise<Reply> {
  const response = await worker.fetch("http://harness.invalid/stores", {
    method: "POST",
    body: JSON.stringify({ ops: ops.map(([store, op, ...args]) => ({ store, op, args })), ...options }),
  });
  return (await response.json()) as Reply;
}
const values = (reply: Reply): unknown[] => reply.results.map((result) => ("value" in result ? result.value : `error: ${result.error}`));

const MINUTE = 60_000;
const T = 1_800_000_000_000;

describe("database-backed stores, on a local D1 database", { timeout: 30_000 }, () => {
  describe("quota counters (FR-27)", () => {
    it("adds to a counter and returns the running total", async () => {
      const reply = await stores([
        ["quota", "add", "runs:work", MINUTE, 1, T],
        ["quota", "add", "runs:work", MINUTE, 1, T + 1_000],
        ["quota", "add", "runs:work", MINUTE, 5, T + 2_000],
      ]);
      expect(values(reply)).toEqual([1, 2, 7]);
    });

    it("starts a new count in each window, and keeps keys and window sizes apart", async () => {
      const startOfWindow = Math.ceil(T / MINUTE) * MINUTE;
      const reply = await stores([
        ["quota", "add", "runs:work", MINUTE, 1, startOfWindow],
        ["quota", "add", "runs:work", MINUTE, 1, startOfWindow + MINUTE - 1],
        ["quota", "add", "runs:work", MINUTE, 1, startOfWindow + MINUTE],
        ["quota", "add", "runs:other", MINUTE, 1, startOfWindow],
        ["quota", "add", "runs:work", 24 * 60 * MINUTE, 1, startOfWindow],
      ]);
      expect(values(reply)).toEqual([1, 2, 1, 1, 1]);
      expect(reply.counters.length).toBe(4);
    });

    it("loses no count when twenty adds arrive at once", async () => {
      const ops: Op[] = Array.from({ length: 20 }, () => ["quota", "add", "runs:work", MINUTE, 1, T]);
      const reply = await stores(ops, { together: true });
      expect((values(reply) as number[]).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
      expect(reply.counters).toMatchObject([{ total: 20 }]);
    });

    it("sweeps counters whose window has ended, and only those", async () => {
      const reply = await stores([
        ["quota", "add", "runs:work", MINUTE, 1, T],
        ["quota", "add", "runs:work", 24 * 60 * MINUTE, 1, T],
        ["sweep", "counters", T + 2 * MINUTE],
      ]);
      expect(reply.counters.map((counter) => counter.id.split("@")[1]?.split(":")[0])).toEqual(["86400000"]);
    });

    it("sweeps slots past their time, which nothing else removes for a key nobody asks about again (review of task 3.1.3, finding F8)", async () => {
      const reply = await stores([
        // As the write ledger keeps them: one key per write, held for a window.
        ["quota", "acquire", "write-sent:old", "run-1", 1, MINUTE, T],
        ["quota", "acquire", "write-made:old", "run-1", 1, MINUTE, T],
        ["quota", "acquire", "write-sent:new", "run-2", 1, 10 * MINUTE, T],
        // Counted for nothing once past its time, but the row is still there.
        ["quota", "held", "write-sent:old", T + 2 * MINUTE],
        ["sweep", "counters", T + 2 * MINUTE],
        ["quota", "held", "write-sent:new", T + 2 * MINUTE],
      ]);
      expect(values(reply)).toEqual([true, true, true, 0, null, 1]);
      expect(reply.slots).toEqual(["write-sent:new"]);
    });

    it("fails, so that the caller refuses the run, when the table is missing", async () => {
      const reply = await stores([["quota", "add", "runs:work", MINUTE, 1, T], ["quota", "acquire", "running:work", "run-1", 2, MINUTE, T]], { noTables: true });
      expect(reply.results.every((result) => "error" in result)).toBe(true);
    });
  });

  describe("concurrent-run slots (FR-27)", () => {
    it("gives out as many slots as the limit and no more", async () => {
      const reply = await stores([
        ["quota", "acquire", "running:work", "run-1", 2, MINUTE, T],
        ["quota", "acquire", "running:work", "run-2", 2, MINUTE, T],
        ["quota", "acquire", "running:work", "run-3", 2, MINUTE, T],
        ["quota", "acquire", "running:other", "run-4", 2, MINUTE, T],
      ]);
      expect(values(reply)).toEqual([true, true, false, true]);
    });

    it("frees a slot on release, and on its own after its time is up", async () => {
      const reply = await stores([
        ["quota", "acquire", "running:work", "run-1", 1, MINUTE, T],
        ["quota", "acquire", "running:work", "run-2", 1, MINUTE, T],
        ["quota", "release", "running:work", "run-1"],
        ["quota", "acquire", "running:work", "run-2", 1, MINUTE, T],
        // run-2 never releases. Its slot lapses a minute later.
        ["quota", "acquire", "running:work", "run-3", 1, MINUTE, T + MINUTE - 1],
        ["quota", "acquire", "running:work", "run-3", 1, MINUTE, T + MINUTE],
      ]);
      expect(values(reply)).toEqual([true, false, null, true, false, true]);
    });

    it("never gives out more than the limit when ten runs ask at once", async () => {
      const ops: Op[] = Array.from({ length: 10 }, (_, n) => ["quota", "acquire", "running:work", `run-${n}`, 3, MINUTE, T]);
      const reply = await stores(ops, { together: true });
      expect(values(reply).filter((taken) => taken === true).length).toBe(3);
    });

    it("counts the slots held without taking, freeing or clearing one (review finding F3 of 2026-11-29)", async () => {
      const reply = await stores([
        ["quota", "held", "write-made:k", T],
        ["quota", "acquire", "write-made:k", "run-1", 1, MINUTE, T],
        ["quota", "held", "write-made:k", T],
        ["quota", "held", "write-made:k", T],
        // Reading did not take the slot: a second holder is still refused, and the first still holds it.
        ["quota", "acquire", "write-made:k", "run-2", 1, MINUTE, T],
        ["quota", "held", "write-made:other", T],
        // Past its time it is not counted.
        ["quota", "held", "write-made:k", T + MINUTE],
      ]);
      expect(values(reply)).toEqual([0, true, 1, 1, false, 0, 0]);
    });
  });

  describe("the owner's switches (FR-16, FR-27)", () => {
    const on: ControlState = { ...INITIAL_CONTROL_STATE, codeMode: true, version: 1 };

    it("reads everything as off when nothing has been written", async () => {
      expect(values(await stores([["control", "read"]]))).toEqual([INITIAL_CONTROL_STATE]);
    });

    it("writes a change and reads it back", async () => {
      const killed: ControlState = { ...on, killed: true, pausedProjects: ["work"], blockedTools: ["github_get_file"], version: 2 };
      const reply = await stores([["control", "write", on, 0], ["control", "read"], ["control", "write", killed, 1], ["control", "read"]]);
      expect(values(reply)).toEqual([true, on, true, killed]);
    });

    it("refuses a write made from a stale read", async () => {
      const reply = await stores([
        ["control", "write", on, 0],
        // A second first-write, and a write that names a version that is no longer current.
        ["control", "write", { ...on, killed: true }, 0],
        ["control", "write", { ...on, version: 3 }, 2],
        ["control", "read"],
      ]);
      expect(values(reply)).toEqual([true, false, false, on]);
    });

    it("lets exactly one of five writers win when they all start from the same read", async () => {
      const ops: Op[] = Array.from({ length: 5 }, (_, n) => ["control", "write", { ...on, pausedProjects: [`project-${n}`] }, 0]);
      const reply = await stores(ops, { together: true });
      expect(values(reply).filter((won) => won === true).length).toBe(1);
    });

    it("fails, so that every reader fails closed, on a state it cannot understand or a missing table", async () => {
      const corrupt = await stores([["control", "read"]], { rawSql: [`INSERT INTO control_state (id, version, state) VALUES (1, 4, '{"codeMode":"yes"}')`] });
      expect(values(corrupt)).toEqual(["error: the stored control state is not valid"]);
      const missing = await stores([["control", "read"]], { noTables: true });
      expect("error" in missing.results[0]!).toBe(true);
    });

    it("allows only one row", async () => {
      // The database itself refuses a second row; the request fails with its error.
      const attempt = worker
        .fetch("http://harness.invalid/stores", { method: "POST", body: JSON.stringify({ ops: [], rawSql: [`INSERT INTO control_state (id, version, state) VALUES (2, 1, '{}')`] }) })
        .then(async (response) => (response.ok ? "accepted" : await response.text()));
      await expect(attempt.catch((error: Error) => error.message)).resolves.toContain("CHECK constraint failed");
    });
  });

  describe("the escalation queue (FR-44)", () => {
    const item = (id: string, createdAt: number, status: EscalationItem["status"] = "open"): EscalationItem => ({
      id,
      trigger: "security_exception",
      project: "work",
      createdAt,
      urgent: true,
      status,
      runId: "run-7",
      error: { code: "policy_denied", message: "a call was refused: the tool has no policy record" },
      context: { toolPath: "github_get_file" },
      options: ESCALATION_MENU.security_exception.options,
      recommended: { optionId: "keep_paused", rule: "Keep paused, always. A false positive is never recommended." },
      safeAction: "Project paused at once",
      expiresAt: null,
    });

    it("stores an item whole and reads it back", async () => {
      const first = item("k3Jx9QpLm2Zt7VbN4wRs", T);
      const reply = await stores([["escalations", "put", first], ["escalations", "get", first.id], ["escalations", "get", "no-such-item"]]);
      expect(values(reply)).toEqual([null, first, null]);
    });

    it("replaces an item when it changes, and lists items oldest first", async () => {
      const older = item("aaaaaaaaaaaaaaaaaaaa", T);
      const newer = item("bbbbbbbbbbbbbbbbbbbb", T + 1_000);
      const resolved: EscalationItem = { ...older, status: "resolved", resolution: { optionId: "false_positive", by: "owner", at: T + 5_000, reason: "reviewed" } };
      const reply = await stores([["escalations", "put", newer], ["escalations", "put", older], ["escalations", "put", resolved], ["escalations", "all"]]);
      expect(values(reply)[3]).toEqual([resolved, newer]);
    });

    it("closes an item only while it is open, and lets one of several requests at once do it (review finding F2 of 2026-11-29)", async () => {
      const open = item("cccccccccccccccccccc", T);
      const rejected: EscalationItem = { ...open, status: "resolved", resolution: { optionId: "reject", by: "owner", at: T + 1 } };
      const expired: EscalationItem = { ...open, status: "expired" };
      const reply = await stores([["escalations", "close", rejected], ["escalations", "put", open], ["escalations", "close", rejected], ["escalations", "close", expired], ["escalations", "get", open.id]]);
      // No such item: nothing is made. Then the first close wins and the second changes nothing.
      expect(values(reply)).toEqual([false, null, true, false, rejected]);

      const several: Op[] = Array.from({ length: 6 }, (_, n) => ["escalations", "close", { ...open, status: "resolved", resolution: { optionId: n % 2 === 0 ? "approve_as_shown" : "reject", by: "owner", at: T + n } }]);
      // Each call starts from empty tables, so the open item is put there as the call begins.
      const together = await stores(several, { together: true, rawSql: [`INSERT INTO escalations (id, status, created_at, item) VALUES ('${open.id}', 'open', ${T}, '{}')`] });
      expect(values(together).filter((won) => won === true).length).toBe(1);
    });
  });

  describe("project records (FR-32)", () => {
    it("stores a project's data class, and reads a project with no record as absent", async () => {
      const reply = await stores([
        ["projects", "put", { project: "work", dataClass: "internal" }],
        ["projects", "get", "work"],
        ["projects", "get", "never-set-up"],
        ["projects", "put", { project: "work", dataClass: "confidential" }],
        ["projects", "get", "work"],
      ]);
      expect(values(reply)).toEqual([null, { project: "work", dataClass: "internal" }, null, null, { project: "work", dataClass: "confidential" }]);
    });

    it("stores what a project's client has asked for, and only for a project with a record", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "confidential" }],
        ["projects", "setChoice", "acme", { aiUse: "off" }],
        ["projects", "get", "acme"],
        ["projects", "setChoice", "acme", { aiUse: "on", limit: "internal" }],
        ["projects", "get", "acme"],
        ["projects", "setChoice", "never-set-up", { aiUse: "off" }],
        ["projects", "get", "never-set-up"],
        ["projects", "setChoice", "acme", { aiUse: "on", limit: "secret" }],
        ["projects", "list"],
      ]);
      expect(values(reply)).toEqual([
        null,
        true,
        { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "off" } },
        true,
        { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" } },
        // No record: nothing is written, and no record appears.
        false,
        null,
        'error: "secret" is not a data class',
        [{ project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" } }],
      ]);
    });

    it("stores the packages a project may add, only for a project with a record, beside its other settings (task 3.2.2)", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "confidential" }],
        ["projects", "setChoice", "acme", { aiUse: "on", limit: "internal" }],
        ["projects", "setDependencies", "acme", ["zod", "npm:@acme/ui", "zod"]],
        ["projects", "get", "acme"],
        // Setting the class or the client's choice again leaves the list alone.
        ["projects", "put", { project: "acme", dataClass: "internal" }],
        ["projects", "setChoice", "acme"],
        ["projects", "get", "acme"],
        ["projects", "setDependencies", "never-set-up", ["zod"]],
        ["projects", "get", "never-set-up"],
        ["projects", "setDependencies", "acme", ["zod@latest"]],
        ["projects", "list"],
        ["projects", "setDependencies", "acme", []],
        ["projects", "get", "acme"],
      ]);
      const listed = ["npm:@acme/ui", "npm:zod"];
      expect(values(reply)).toEqual([
        null,
        true,
        true,
        { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" }, dependencyAllowlist: listed },
        null,
        true,
        { project: "acme", dataClass: "internal", dependencyAllowlist: listed },
        // No record: nothing is written, and no record appears.
        false,
        null,
        "error: the list holds something that is not a plain package name. Write names like zod or @scope/name",
        [{ project: "acme", dataClass: "internal", dependencyAllowlist: listed }],
        true,
        { project: "acme", dataClass: "internal" },
      ]);
    });

    it("replaces a list only if it is still the one the change was worked out from (review finding F12 of 2026-11-29)", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "internal" }],
        // From no list, expecting no list.
        ["projects", "setDependencies", "acme", ["zod", "left-pad"], []],
        // A request built on the older, longer list would put "left-pad" back after it was taken off.
        ["projects", "setDependencies", "acme", ["zod"], ["left-pad", "zod"]],
        ["projects", "setDependencies", "acme", ["left-pad"], ["left-pad", "zod"]],
        ["projects", "get", "acme"],
        // And one built on "no list" does not overwrite a list made since.
        ["projects", "setDependencies", "acme", ["evil"], []],
        ["projects", "setDependencies", "acme", [], ["zod"]],
        ["projects", "get", "acme"],
      ]);
      expect(values(reply)).toEqual([null, true, true, false, { project: "acme", dataClass: "internal", dependencyAllowlist: ["npm:zod"] }, false, true, { project: "acme", dataClass: "internal" }]);
    });

    it("reads a stored list it does not understand as no list, and still reads the project", async () => {
      const reply = await stores([["projects", "get", "odd-list"]], { rawSql: ["INSERT INTO projects (project, data_class, dependency_allowlist) VALUES ('odd-list', 'internal', '[\"left-pad@latest\"]')"] });
      expect(values(reply)).toEqual([{ project: "odd-list", dataClass: "internal" }]);
    });

    it("stores a project's review level, only for a project with a record, beside its other settings (task 4.2.7)", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "confidential" }],
        ["projects", "setLevel", "acme", 2],
        ["projects", "get", "acme"],
        ["projects", "setChoice", "acme", { aiUse: "on", limit: "internal" }],
        ["projects", "setDependencies", "acme", ["zod"]],
        // Setting the class again, as the setup scripts do, leaves the level alone.
        ["projects", "put", { project: "acme", dataClass: "internal" }],
        ["projects", "list"],
        ["projects", "setLevel", "never-set-up", 2],
        ["projects", "get", "never-set-up"],
        ["projects", "setLevel", "acme", 7],
        ["projects", "setLevel", "acme"],
        ["projects", "get", "acme"],
      ]);
      const settings = { clientChoice: { aiUse: "on", limit: "internal" }, dependencyAllowlist: ["npm:zod"] };
      expect(values(reply)).toEqual([
        null,
        true,
        { project: "acme", dataClass: "confidential", reviewLevel: 2 },
        true,
        true,
        null,
        [{ project: "acme", dataClass: "internal", ...settings, reviewLevel: 2 }],
        // No record: nothing is written, and no record appears.
        false,
        null,
        "error: that is not a review level",
        true,
        { project: "acme", dataClass: "internal", ...settings },
      ]);
    });

    it("reads a stored review level it does not understand as level 1, where nobody is asked and nothing is billed", async () => {
      const odd = ["7", "0", "'four'", "2.5"];
      const reply = await stores(odd.map((_, index) => ["projects", "get", `odd-${index}`]), { rawSql: odd.map((level, index) => `INSERT INTO projects (project, data_class, review_level) VALUES ('odd-${index}', 'internal', ${level})`) });
      expect(values(reply)).toEqual(odd.map((_, index) => ({ project: `odd-${index}`, dataClass: "internal", reviewLevel: 1 })));
    });

    it("keeps the client's choice when the project's data class is set again, and clears it only when asked", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "confidential" }],
        ["projects", "setChoice", "acme", { aiUse: "off", limit: "public" }],
        // Setup scripts write the class again on every run. The choice must outlive that.
        ["projects", "put", { project: "acme", dataClass: "internal" }],
        ["projects", "get", "acme"],
        ["projects", "setChoice", "acme"],
        ["projects", "get", "acme"],
      ]);
      expect(values(reply).slice(3)).toEqual([{ project: "acme", dataClass: "internal", clientChoice: { aiUse: "off", limit: "public" } }, true, { project: "acme", dataClass: "internal" }]);
    });

    it("refuses to read a record whose client choice is not one it knows, so a run for it does not start", async () => {
      const reply = await stores(
        [
          ["projects", "get", "odd-use"],
          ["projects", "get", "odd-limit"],
        ],
        { rawSql: ["INSERT INTO projects (project, data_class, client_ai_use) VALUES ('odd-use', 'internal', 'sometimes')", "INSERT INTO projects (project, data_class, client_limit) VALUES ('odd-limit', 'internal', 'secret')"] },
      );
      expect(values(reply)).toEqual(["error: the project's record holds an unknown client choice", "error: the project's record holds an unknown client limit"]);
    });

    it("refuses to set a project to client personal data while the gate is uncleared", async () => {
      const reply = await stores([
        ["projects", "put", { project: "acme", dataClass: "client_personal" }],
        ["projects", "get", "acme"],
        ["projects", "put", { project: "acme", dataClass: "client_personal" }, { cleared: true }],
        ["projects", "get", "acme"],
      ]);
      expect(values(reply)).toEqual([
        'error: the project "acme" cannot be set to client personal data until gate G.7 is cleared',
        null,
        null,
        { project: "acme", dataClass: "client_personal" },
      ]);
    });

    it("fails on a data class it does not know", async () => {
      const reply = await stores([["projects", "get", "work"]], { rawSql: [`INSERT INTO projects (project, data_class) VALUES ('work', 'everything')`] });
      expect(values(reply)).toEqual(["error: the project's record holds an unknown data class"]);
    });
  });
});

describe("backup to a bucket and restore (task 1.4.5)", { timeout: 120_000 }, () => {
  const NOW = Date.UTC(2027, 0, 15, 12);
  interface BackupReply {
    readonly taken: { key: string; rows: Record<string, number>; bytes: number; sha256: string; pruned: number };
    readonly keys: string[];
    readonly restored: { rows: Record<string, number> } | { error: string };
    readonly sameAuditLog: boolean;
    readonly chain: { ok: boolean };
    readonly control: unknown;
    readonly policyPaths: string[];
    readonly project: unknown;
    readonly escalations: number;
  }
  async function backup(body: Record<string, unknown> = {}): Promise<BackupReply> {
    const response = await worker.fetch("http://harness.invalid/backup", { method: "POST", body: JSON.stringify({ now: NOW, ...body }) });
    return (await response.json()) as BackupReply;
  }

  it("backs up every table, and a restore into an empty database gives the same content back", async () => {
    const reply = await backup();
    expect(reply.taken.key).toBe("backups/2027-01-15.json");
    expect(reply.taken.rows).toMatchObject({ policy: 3, audit_log: 5, escalations: 1, control_state: 1, projects: 1 });
    expect(reply.taken.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(reply.keys).toEqual(["backups/2027-01-15.json"]);
    expect(reply.restored).toEqual({ rows: reply.taken.rows });
    // The audit log comes back entry for entry, and its hash chain still verifies.
    expect(reply.sameAuditLog).toBe(true);
    expect(reply.chain).toMatchObject({ ok: true });
    expect(reply.control).toMatchObject({ codeMode: true, pausedProjects: ["paused-one"], version: 1 });
    expect(reply.policyPaths.length).toBe(3);
    expect(reply.project).toEqual({ project: "work", dataClass: "internal" });
    expect(reply.escalations).toBe(1);
  });

  // It writes 1,100 audit entries one by one and restores them. That took 66 to 80 seconds in
  // six runs of the whole suite, too near this block's two minutes for a loaded machine.
  it("backs up a table larger than one page of rows", { timeout: 300_000 }, async () => {
    const reply = await backup({ auditEvents: 1_100 });
    expect(reply.taken.rows.audit_log).toBe(1_100);
    expect(reply.restored).toEqual({ rows: reply.taken.rows });
    expect(reply.sameAuditLog).toBe(true);
    expect(reply.chain).toMatchObject({ ok: true });
  });

  it("deletes backups older than seven days, and nothing else", async () => {
    const reply = await backup({ olderObjects: ["backups/2027-01-01.json", "backups/2027-01-08.json", "backups/2027-01-09.json", "backups/2027-01-14.json", "backups/notes.txt", "backups/2020-01-01.json.bak"] });
    expect(reply.taken.pruned).toBe(2);
    expect(reply.keys).toEqual(["backups/2020-01-01.json.bak", "backups/2027-01-09.json", "backups/2027-01-14.json", "backups/2027-01-15.json", "backups/notes.txt"]);
  });

  it("refuses to restore a backup that was changed after it was written, and writes nothing", async () => {
    const reply = await backup({ tamperBackup: true });
    expect(reply.restored).toEqual({ error: "BackupError: the backup does not match its recorded hash" });
    expect(reply.escalations).toBe(0);
    expect(reply.policyPaths).toEqual([]);
  });

  it("refuses a backup that is not there, and refuses to restore over rows that exist", async () => {
    expect((await backup({ restoreKey: "backups/1999-01-01.json" })).restored).toEqual({ error: 'BackupError: there is no backup named "backups/1999-01-01.json"' });
    expect((await backup({ restoreTwice: true })).restored).toEqual({ error: 'BackupError: the table "policy" is not empty' });
  });
});

describe("the stats rows in the database (task 2.3.1)", () => {
  const NOW = Date.UTC(2026, 10, 25, 12);
  const row = (over: Record<string, unknown>) => ({ runId: "a", at: NOW, project: "billing", session: "s-1", client: "claude-code", model: "m-1", kind: "bounded_tool_heavy", estimatedSavingTokens: 1000, verified: true, verificationTokens: 500, ...over });

  it("keeps a run once, groups the rows the way the report asks, and trims old ones", async () => {
    const reply = await stores([
      ["stats", "write", row({})],
      ["stats", "write", row({ estimatedSavingTokens: 999_999 })],
      ["stats", "write", row({ runId: "b", client: "codex", model: "m-2", session: "s-2", estimatedSavingTokens: -40, verified: false, verificationTokens: 0 })],
      ["stats", "write", row({ runId: "c", project: "dashboard", estimatedSavingTokens: 300, verificationTokens: 450 })],
      ["stats", "write", row({ runId: "old", at: NOW - 100 * 86_400_000, project: "ancient" })],
      ["stats", "groups", "project", NOW - 30 * 86_400_000],
      ["stats", "groups", "client", NOW - 30 * 86_400_000],
      ["stats", "trim", NOW - 90 * 86_400_000],
      ["stats", "groups", "project", 0],
    ]);
    const got = values(reply);
    expect(got.filter((value) => typeof value === "string" && value.startsWith("error"))).toEqual([]);
    expect(got[5]).toEqual([
      { key: "billing", runs: 2, estimated: { savingTokens: 960 }, measured: { verifiedRuns: 1, verificationTokens: 500 } },
      { key: "dashboard", runs: 1, estimated: { savingTokens: 300 }, measured: { verifiedRuns: 1, verificationTokens: 450 } },
    ]);
    expect(got[6]).toEqual([
      { key: "claude-code", runs: 2, estimated: { savingTokens: 1300 }, measured: { verifiedRuns: 2, verificationTokens: 950 } },
      { key: "codex", runs: 1, estimated: { savingTokens: -40 }, measured: { verifiedRuns: 0, verificationTokens: 0 } },
    ]);
    // After the trim the row from a hundred days ago is gone.
    expect((got[8] as { key: string }[]).map((group) => group.key)).toEqual(["billing", "dashboard"]);
  });
});

describe("the production Worker's timer (tasks 1.4.4, 1.4.5, 1.6.8)", { timeout: 120_000 }, () => {
  const DAY = 86_400_000;
  const MORNING = Date.UTC(2027, 0, 15, 0, 5);
  interface TimerReply {
    readonly runs: { frequent: { job: string; ok: boolean; detail: string }[]; daily?: { job: string; ok: boolean; detail: string }[]; backup?: { key?: string; error?: string; rows?: Record<string, number> } }[];
    readonly keys: string[];
    readonly kinds: string[];
    readonly oldTextRemoved: boolean;
    readonly chain: { ok: boolean };
    readonly escalationStatuses: string[];
  }
  async function timer(body: Record<string, unknown>): Promise<TimerReply> {
    const response = await worker.fetch("http://harness.invalid/scheduled", { method: "POST", body: JSON.stringify(body) });
    return (await response.json()) as TimerReply;
  }

  it("does the daily round once a day, at the first firing, and only the frequent round after that", async () => {
    const reply = await timer({ times: [MORNING, MORNING + 5 * 60_000, MORNING + 10 * 60_000, MORNING + DAY] });
    expect(reply.runs.map((run) => run.daily !== undefined)).toEqual([true, false, false, true]);
    expect(reply.runs[0]?.daily?.map((job) => job.job)).toEqual(["apply_retention", "check_reviewer", "sweep_counters", "trim_stats", "trim_queue"]);
    expect(reply.runs[0]?.daily?.find((job) => job.job === "trim_stats")).toMatchObject({ ok: true });
    // No verification key in this Worker: the reviewer could not be asked, so the check counted nothing.
    expect(reply.runs[0]?.daily?.find((job) => job.job === "check_reviewer")).toMatchObject({ ok: true, detail: "the reviewer could not be asked in 5 of 5 cases; nothing counted" });
    expect(reply.runs[0]?.backup).toMatchObject({ key: "backups/2027-01-15.json" });
    expect(reply.keys).toEqual(["backups/2027-01-15.json", "backups/2027-01-16.json"]);
    // Each daily round is recorded twice, before it deletes anything and after, and so is each day's check
    // of the reviewer. A frequent round that did nothing is not.
    expect(reply.kinds).toEqual(["maintenance", "reviewer_check", "maintenance", "maintenance", "reviewer_check", "maintenance"]);
    expect(reply.chain).toMatchObject({ ok: true });
  });

  it("applies retention and closes an expired escalation, and records what it did", async () => {
    const reply = await timer({ times: [MORNING], oldEntryDays: 8, expiredEscalation: true });
    expect(reply.runs[0]?.frequent).toEqual([{ job: "expire_escalations", ok: true, detail: "1 closed" }]);
    expect(reply.runs[0]?.daily?.[0]).toMatchObject({ job: "apply_retention", ok: true });
    expect(reply.oldTextRemoved).toBe(true);
    expect(reply.escalationStatuses).toEqual(["expired"]);
    expect(reply.kinds.at(-1)).toBe("maintenance");
    expect(reply.chain).toMatchObject({ ok: true });
  });

  it("deletes nothing while the kill switch is set: the old text stays, and the day is still backed up", async () => {
    const reply = await timer({ times: [MORNING], oldEntryDays: 8, killed: true });
    const held = "held: the kill switch is set, so nothing was deleted";
    expect(reply.runs[0]?.daily?.filter((job) => job.job !== "check_reviewer")).toEqual([
      { job: "apply_retention", ok: true, detail: held },
      { job: "sweep_counters", ok: true, detail: held },
      { job: "trim_stats", ok: true, detail: held },
      { job: "trim_queue", ok: true, detail: held },
    ]);
    expect(reply.oldTextRemoved).toBe(false);
    expect(reply.runs[0]?.backup).toMatchObject({ key: "backups/2027-01-15.json" });
    expect(reply.chain).toMatchObject({ ok: true });
    // Nor is the reviewer model asked: a model call costs money, and the kill switch stops that too.
    expect(reply.runs[0]?.daily?.find((job) => job.job === "check_reviewer")).toEqual({ job: "check_reviewer", ok: true, detail: "held: the kill switch is set, so the reviewer model was not asked" });
    expect(reply.kinds).not.toContain("reviewer_check");
  });

  it("tries the daily round again at the next firing when the backup failed", async () => {
    const reply = await timer({ times: [MORNING, MORNING + 5 * 60_000], brokenBucket: true });
    expect(reply.runs.map((run) => run.backup)).toEqual([{ error: "the bucket refused the write" }, { error: "the bucket refused the write" }]);
    expect(reply.keys).toEqual([]);
    // The daily round is done twice; the check of the reviewer inside it is still done once that day.
    expect(reply.kinds).toEqual(["maintenance", "reviewer_check", "maintenance", "maintenance", "maintenance"]);
  });

  // aramid review finding on src/worker/scheduled.ts, 2026-11-26: the backup was the mark that the day
  // was done whatever the jobs reported, so text past its keeping time stayed until the next day.
  it("tries a failed clean-up job again at each firing until it works, and nothing else of the daily round", async () => {
    const FIVE = 5 * 60_000;
    const reply = await timer({ times: [MORNING, MORNING + FIVE, MORNING + 2 * FIVE, MORNING + 3 * FIVE], oldEntryDays: 8, retentionFailsFor: 2 });
    const jobs = reply.runs.map((run) => run.daily?.map((job) => `${job.job}:${job.ok ? "ok" : "failed"}`));
    expect(jobs).toEqual([
      ["apply_retention:failed", "check_reviewer:ok", "sweep_counters:ok", "trim_stats:ok", "trim_queue:ok"],
      // The day is backed up, so only the jobs that are safe to repeat run again: no second check, no second email.
      ["apply_retention:failed", "sweep_counters:ok", "trim_stats:ok", "trim_queue:ok"],
      ["apply_retention:ok", "sweep_counters:ok", "trim_stats:ok", "trim_queue:ok"],
      undefined,
    ]);
    expect(reply.runs.map((run) => run.backup?.key)).toEqual(["backups/2027-01-15.json", undefined, undefined, undefined]);
    expect(reply.oldTextRemoved).toBe(true);
    // The note that a job was owed is gone once it has worked.
    expect(reply.keys).toEqual(["backups/2027-01-15.json"]);
    expect(reply.kinds.filter((kind) => kind === "reviewer_check")).toEqual(["reviewer_check"]);
    expect(reply.chain).toMatchObject({ ok: true });
  });

  it("keeps the note that a clean-up job is owed while it still fails", async () => {
    const reply = await timer({ times: [MORNING, MORNING + 5 * 60_000], oldEntryDays: 8, retentionFailsFor: 2 });
    expect(reply.keys).toEqual(["backups/2027-01-15.json", "backups/2027-01-15.json.retry"]);
    expect(reply.oldTextRemoved).toBe(false);
  });

  // aramid review finding on src/worker/scheduled.ts, 2026-11-26: the round deleted first and recorded last.
  it("deletes nothing in a daily round it could not first record, and does the round at the next firing", async () => {
    const reply = await timer({ times: [MORNING, MORNING + 5 * 60_000], oldEntryDays: 8, auditFailsFor: 1 });
    expect(reply.runs[0]?.daily).toEqual([{ job: "apply_retention", ok: false, detail: "not started: the audit log could not be written, so nothing was deleted" }]);
    expect(reply.runs[0]?.backup).toBeUndefined();
    expect(reply.runs[1]?.daily?.[0]).toMatchObject({ job: "apply_retention", ok: true });
    expect(reply.runs[1]?.backup).toMatchObject({ key: "backups/2027-01-15.json" });
    expect(reply.oldTextRemoved).toBe(true);
    // The old entry, then the second firing's round: its start, the reviewer's check, its end.
    expect(reply.kinds).toEqual(["test", "maintenance", "reviewer_check", "maintenance"]);
    expect(reply.chain).toMatchObject({ ok: true });
  });
});

describe("the code tool as production will serve it, with every store on the database (task 1.9.4)", { timeout: 120_000 }, () => {
  async function service(body: Record<string, unknown>): Promise<{ ready?: number; output?: { status: string; result?: unknown; error?: { code: string; message: string } }; auditEntries?: number; chain?: { ok: boolean } }> {
    const response = await worker.fetch("http://harness.invalid/service", { method: "POST", body: JSON.stringify(body) });
    return (await response.json()) as never;
  }

  it("runs a script that calls a tool, and writes the run to the audit log", async () => {
    expect(await service({ setup: true })).toEqual({ ready: 15 });
    const reply = await service({ verify: true, input: { project: "eval", script: `const repo = await tools.github_get_repository({ owner: "northwind-labs", repo: "web-dashboard" });\nreturn repo.name;` } });
    expect(reply.output?.error).toBeUndefined();
    expect(reply.output).toMatchObject({ status: "completed", result: "web-dashboard" });
    // Started and finished.
    expect(reply.auditEntries).toBe(2);
    expect(reply.chain).toMatchObject({ ok: true });
  });

  it("runs nothing until the owner has switched Code Mode on", async () => {
    await service({ setup: true, codeMode: false });
    const reply = await service({ input: { project: "eval", script: "return 1;" } });
    expect(reply.output).toMatchObject({ status: "refused", error: { code: "code_mode_off" } });
  });

  it("treats a project with no record as public: it may run, and may not call a tool above that class", async () => {
    await service({ setup: true });
    expect((await service({ input: { project: "unknown-project", script: "return 1;" } })).output).toMatchObject({ status: "completed", result: 1 });
    const reply = await service({ input: { project: "unknown-project", script: `return await tools.github_get_repository({ owner: "northwind-labs", repo: "web-dashboard" });` } });
    expect(reply.output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
  });
});
