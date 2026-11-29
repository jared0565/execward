/**
 * Task 3.1.3: a script's tier-1 writes run through the dry run, for the owner's own
 * projects only. The whole service in memory, with made-up tools: no tool that
 * writes exists in ExecWard yet.
 */
import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { memoryProjectStore } from "../src/broker/exposure";
import { OWNER_GRANTS, OWNER_PROJECTS, ownerGrant, ownerProject } from "../src/broker/own-projects";
import { grantedDoor, type EffectOf, type TargetsOf, type WriteGrant } from "../src/broker/write-door";
import { changeSetProblems, compensationOf, policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { memoryPolicyStore, pathOf } from "../src/broker/policy-store";
import { policyRecordSchema, type PolicyRecord } from "../src/contracts/policy";
import { memoryQuotaStore } from "../src/broker/quotas";
import { attemptGate } from "../src/code-tool/attempts";
import { HELD_ASK_NOTICE, writesHeldNotice, writesNotice } from "../src/code-tool/run";
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue, memoryEscalationStore } from "../src/console/escalations";
import { heldWritesLookup } from "../src/console/held-writes";
import type { Executor } from "../src/executor";
import { memoryMeterSink, meter } from "../src/meter/meter";
import { memoryMetricsSink } from "../src/metrics/metrics";
import { codeToolService, type WritesWiring } from "../src/service";
import { record } from "./fixtures/policy";

const NOW = 1_800_000_000_000;
const RECORDS = [record("list_issues"), record("create_issue", { tier: 1 }), record("merge_pull_request", { tier: 2 })];
type Call = readonly [path: string, args: unknown];

/** The service as production joins it up, on stores in memory. `mine` is the one project that may write. */
const MINE_REPO = "github:repository:11";

function world(options: { readonly writes?: "off"; readonly mine?: string; readonly grants?: Record<string, WriteGrant>; readonly effectOf?: EffectOf } = {}) {
  const mine = options.mine ?? "mine";
  /** What went through the door for reads. */
  const sent: { tool: string; args: unknown }[] = [];
  /** What went through the door for writes. */
  const written: { tool: string; args: unknown }[] = [];
  const grants = { [mine]: { targets: [MINE_REPO] }, ...(options.grants ?? {}) };
  const targetsOf: TargetsOf = async ({ args }) => {
    const repo = (args as { repo?: unknown } | null)?.repo;
    return repo === undefined ? [MINE_REPO] : typeof repo === "number" ? [`github:repository:${repo}`] : undefined;
  };
  const auditStore = memoryAuditStore();
  const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
  const escalations = memoryEscalationStore();
  let ids = 0;
  const queue = escalationQueue({ store: escalations, control, audit: auditLog(auditStore, () => NOW), now: () => NOW, newId: () => `held${++ids}aBcDeFgHiJkLmNoPqRsT` });
  const lookup = heldWritesLookup(escalations, () => NOW);
  // The same three parts production passes (src/mcp/production.ts), on these stores.
  const wiring: WritesWiring = {
    projectMayWrite: (project) => ownerProject(project, [mine]),
    hold: async (held, user) =>
      (await queue.raise({ trigger: "tier2_action", project: held.project, runId: held.runId, report: held.report, changeSet: { hash: held.hash, writes: held.writes }, heldFor: { user }, context: { everyCheckPassed: true } })).id,
    heldWrites: (id, asker) => lookup(id, asker),
    // As production does: a door of its own for writes, and the project's grant. The made-up
    // tools here write to one repository, named in the call's arguments by its number.
    door: (project) => grantedDoor(ownerGrant(project, grants), async ({ record: called, args }) => (written.push({ tool: called.tool, args }), { ok: true }), targetsOf),
  };
  let calls: readonly Call[] = [];
  const answers: unknown[] = [];
  const executor: Executor = {
    name: "scripted",
    async execute(request) {
      try {
        for (const [path, args] of calls) answers.push(await request.host.callTool(path, args));
        return { status: "completed", result: "done", logs: [], truncated: false };
      } catch (error) {
        // As the sandbox does: a call that throws ends the script, and the script's error is reported.
        return { status: "failed", failure: { kind: "script_error", message: error instanceof Error ? error.message : "failed" }, logs: [] };
      } finally {
        await request.host.close?.();
      }
    },
  };
  let runs = 0;
  const serve = codeToolService({
    executor,
    requireKnownProject: true,
    writes: options.writes ?? wiring,
    effectOf: options.effectOf ?? "unchecked",
    policy: memoryPolicyStore(RECORDS),
    projects: memoryProjectStore([
      { project: mine, dataClass: "internal" },
      { project: "clients", dataClass: "internal" },
    ]),
    quotas: memoryQuotaStore(),
    audit: auditStore,
    upstream: async ({ record: called, args }) => (sent.push({ tool: called.tool, args }), { ok: true }),
    definitionFor: async () => ({ description: "t", inputSchema: { type: "object", additionalProperties: true } }),
    docsFor: async () => undefined,
    meter: meter({ level: "off", sink: memoryMeterSink() }),
    metrics: memoryMetricsSink(),
    control,
    now: () => NOW,
    newRunId: () => `run-${++runs}`,
  });
  /** One run of a script that makes `these` calls, by `user`, in `project`. */
  const run = (these: readonly Call[], project = mine, user: string | null = "owner:1") => {
    calls = these;
    answers.length = 0;
    return serve({ script: "return 1;", project }, { providerRoute: "anthropic_api_commercial", attempts: attemptGate(), ...(user === null ? {} : { user }) });
  };
  return { run, sent, written, answers, escalations, mine };
}

const ISSUE: Call = ["github_create_issue", { title: "from a script" }];
const MERGE: Call = ["github_merge_pull_request", { number: 3 }];

describe("which projects may write (task 3.1.3)", () => {
  it("names the owner's own projects in the source, and matches a name exactly", () => {
    expect(OWNER_PROJECTS).toEqual(["execward"]);
    expect(ownerProject("execward")).toBe(true);
    for (const other of ["Execward", "execward ", "execward-test", "", undefined, null, ["execward"], { toString: () => "execward" }]) expect(ownerProject(other), String(other)).toBe(false);
  });
});

describe("a tier-1 write from a script, in a project that may write", () => {
  it("is kept during the run, sent once the script has ended, and reported", async () => {
    const { run, sent, written, answers } = world();
    const output = await run([["github_list_issues", {}], ISSUE]);
    expect(output).toMatchObject({ status: "completed", notices: [writesNotice(1)], report: { recordsWritten: 1, sideEffects: [{ tool: "github_create_issue", summary: "write 1 of 1, made" }] } });
    // The script itself was answered with the dry run's marker, not the tool's answer.
    expect(answers[1]).toMatchObject({ dryRun: true, change: 1 });
    // The read went through the door for reads and the write through the door for writes, and neither through the other.
    expect(sent.map((call) => call.tool)).toEqual(["list_issues"]);
    expect(written.map((call) => call.tool)).toEqual(["create_issue"]);
  });

  it("is not sent a second time when the same script is run again", async () => {
    const { run, written } = world();
    await run([ISSUE]);
    const again = await run([ISSUE]);
    expect(again).toMatchObject({ status: "completed", report: { recordsWritten: 0 } });
    expect(written.map((call) => call.tool)).toEqual(["create_issue"]);
  });

  it("holds a set with a tier-2 write for the owner, for the signed-in user, and sends none of it", async () => {
    const { run, sent, written, escalations } = world();
    const output = await run([ISSUE, MERGE]);
    expect(output).toMatchObject({ status: "paused", notices: [writesHeldNotice(2), HELD_ASK_NOTICE] });
    expect([...sent, ...written]).toEqual([]);
    if (output.status !== "paused") throw new Error("not paused");
    expect(escalations.items.get(output.escalation_id)).toMatchObject({ trigger: "tier2_action", status: "open", project: "mine", heldFor: { user: "owner:1" } });
  });

  it("lets the same user ask what became of a held set, and nobody else", async () => {
    const { run, answers } = world();
    const held = await run([MERGE]);
    if (held.status !== "paused") throw new Error("not paused");
    await run([["execward_held_writes", { id: held.escalation_id }]]);
    expect(answers[0]).toMatchObject({ status: "waiting", planned: 1 });
    await run([["execward_held_writes", { id: held.escalation_id }]], "mine", "someone:else");
    expect(answers[0]).toMatchObject({ status: "unknown" });
  });
});

describe("a write from a script anywhere else is refused, as before", () => {
  const refusedAsBefore = async (found: ReturnType<typeof world>, project: string, user: string | null) => {
    const output = await found.run([ISSUE], project, user);
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" }, report: { recordsWritten: 0 } });
    expect([...found.sent, ...found.written]).toEqual([]);
  };

  it("in a project that is not the owner's own", async () => {
    await refusedAsBefore(world(), "clients", "owner:1");
  });

  it("for a caller with no signed-in user", async () => {
    await refusedAsBefore(world(), "mine", null);
    await refusedAsBefore(world(), "mine", "");
  });

  it("when writes are off", async () => {
    await refusedAsBefore(world({ writes: "off" }), "mine", "owner:1");
  });

  it("and the lookup of a held set does not exist there", async () => {
    for (const [found, project] of [[world(), "clients"], [world({ writes: "off" }), "mine"]] as const) {
      const output = await found.run([["execward_held_writes", { id: "held1aBcDeFgHiJkLmNoPqRsT" }]], project);
      expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
    }
  });

  it("still reads in such a project", async () => {
    const found = world();
    expect(await found.run([["github_list_issues", {}]], "clients")).toMatchObject({ status: "completed" });
    expect(found.sent.map((call) => call.tool)).toEqual(["list_issues"]);
  });
});

describe("a project is tied to what it may write to (condition 1 of the review of task 3.1.3)", () => {
  const issueIn = (repo: unknown): Call => ["github_create_issue", { title: "from a script", repo }];
  const refused = async (found: ReturnType<typeof world>, call: Call) => {
    const output = await found.run([call]);
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" }, report: { recordsWritten: 0 } });
    expect([...found.sent, ...found.written]).toEqual([]);
    return JSON.stringify(output);
  };

  it("names the ExecWard repository, by GitHub's number for it and not by a name that can change", () => {
    expect(OWNER_GRANTS).toEqual({ execward: { targets: ["github:repository:1467671311"] } });
    expect(Object.keys(OWNER_GRANTS)).toEqual(OWNER_PROJECTS);
    expect(ownerGrant("execward")).toBe(OWNER_GRANTS.execward);
    for (const other of ["Execward", "", "__proto__", "constructor", "toString", undefined, null, ["execward"]]) expect(ownerGrant(other), String(other)).toBeUndefined();
  });

  it("makes a write to the repository the project was given", async () => {
    const found = world();
    expect(await found.run([issueIn(11)])).toMatchObject({ status: "completed", report: { recordsWritten: 1 } });
    expect(found.written.map((call) => call.tool)).toEqual(["create_issue"]);
  });

  it("refuses, when it is recorded, a write to any other repository, and does not repeat where it was going", async () => {
    const said = await refused(world(), issueIn(987654));
    expect(said).not.toContain("987654");
  });

  it("refuses a write when the connector cannot tell what it would change", async () => {
    await refused(world(), issueIn("some/name"));
  });

  it("refuses every write in a project that may write but was given nothing to write to", async () => {
    await refused(world({ grants: { mine: { targets: [] } } }), issueIn(11));
  });

  it("refuses a set held for the owner too, before it is held", async () => {
    const found = world();
    const output = await found.run([issueIn(11), ["github_merge_pull_request", { number: 3, repo: 987654 }]]);
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
    expect(found.escalations.items.size).toBe(0);
    expect(found.written).toEqual([]);
  });
});

describe("a policy record cannot make a write into a read (finding F3 of the review of task 3.1.3)", () => {
  it("calls a tier-0 tool only when the connector itself says it reads", async () => {
    const reads = world({ effectOf: () => "read" });
    expect(await reads.run([["github_list_issues", {}]])).toMatchObject({ status: "completed" });
    expect(reads.sent.map((call) => call.tool)).toEqual(["list_issues"]);
    for (const effectOf of [() => "write" as const, () => undefined]) {
      // In a project that may not write, too: this is the read path.
      for (const project of ["mine", "clients"]) {
        const found = world({ effectOf });
        expect(await found.run([["github_list_issues", {}]], project)).toMatchObject({ status: "error", error: { code: "policy_denied" } });
        expect([...found.sent, ...found.written]).toEqual([]);
      }
    }
  });
});

describe("each write is logged with how it is undone (FR-6, contract 1.10.0)", () => {
  const withWords = record("create_issue", { tier: 1 });
  const { compensation: _left, ...withoutWords } = withWords;
  const planned = (from: PolicyRecord): PlannedWrite => ({ index: 1, path: pathOf(from), server: from.server, tool: from.tool, tier: 1, definitionHash: from.definitionHash, argsJson: "{}", policy: policyFingerprint(from) });

  it("takes the words from the tool's policy record as it stood when the call was checked", () => {
    expect(_left).toBe("undo create_issue by hand");
    expect(compensationOf(planned(withWords))).toBe("undo create_issue by hand");
    expect(compensationOf(planned(withoutWords))).toBeUndefined();
    expect(compensationOf(planned({ ...withoutWords, compensation: "   " }))).toBeUndefined();
    expect(compensationOf({ policy: "not json" })).toBeUndefined();
  });

  it("does not send a write from a tool whose record does not say how it is undone", () => {
    expect(changeSetProblems([planned(withWords)], new Map([[pathOf(withWords), withWords]]))).toEqual([]);
    const problems = changeSetProblems([planned(withoutWords)], new Map([[pathOf(withoutWords), withoutWords]]));
    expect(problems).toMatchObject([{ code: "policy_denied", message: expect.stringContaining("does not say how its write is undone") }]);
  });

  it("accepts the words in a policy record, within a length, and not empty", () => {
    expect(policyRecordSchema.safeParse(withWords).success).toBe(true);
    expect(policyRecordSchema.safeParse(withoutWords).success).toBe(true);
    expect(policyRecordSchema.safeParse({ ...withoutWords, compensation: "" }).success).toBe(false);
    expect(policyRecordSchema.safeParse({ ...withoutWords, compensation: "x".repeat(501) }).success).toBe(false);
  });
});
