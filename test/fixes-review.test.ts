/**
 * The findings of docs/reviews/3.1.3-fixes-review.md: the other model family's reading
 * of the fixes made after the review of the door for writes. Made-up tools throughout.
 */
import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost } from "../src/broker/broker";
import { CHANGE_SET_LIMITS, policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore, pathOf, type PolicyStore } from "../src/broker/policy-store";
import { DAY, memoryQuotaStore, returnCalls } from "../src/broker/quotas";
import type { WriteDoor } from "../src/broker/write-door";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { attemptGate, type Escalation } from "../src/code-tool/attempts";
import { memoryAttemptStore, storedAttemptGate } from "../src/code-tool/stored-attempts";
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { blockChangedTool, escalationHook, escalationQueue, memoryEscalationStore } from "../src/console/escalations";
import type { ExecWardError } from "../src/contracts/errors";
import type { PolicyRecord } from "../src/contracts/policy";
import { DefinitionChangedError } from "../src/registry/definition";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const DEFINITION = { description: "t", inputSchema: { type: "object", additionalProperties: true } };
const ISSUE = record("create_issue", { tier: 1 });
const LABEL = record("add_label", { tier: 1 });
const LIST = record("list_issues");
const NOW = 1000 * DAY + 60_000;
const KILLED: ExecWardError = { code: "code_mode_off", message: "ExecWard was stopped by the owner with the kill switch" };
const planned = (from: PolicyRecord, index: number): PlannedWrite => ({ index, path: pathOf(from), server: from.server, tool: from.tool, tier: 1, definitionHash: from.definitionHash, argsJson: `{"n":${index}}`, policy: policyFingerprint(from) });
type Output = Parameters<ReturnType<typeof attemptGate>["settle"]>[0];
const failed = (code: ExecWardError["code"]): Output => ({ status: "error", error: { code, message: "refused" }, report: { runId: "run-1" } }) as unknown as Output;

describe("F1: the switches are the last thing asked before a write is sent", () => {
  it("does not send a write when the kill switch is thrown during the last reading of the tool's record", async () => {
    const base = memoryPolicyStore([ISSUE]);
    const quotas = memoryQuotaStore();
    const ledger = () => quotaWriteLedger(quotas, { project: "demo", runId: "run-1" }, () => 0);
    const sent: string[] = [];
    let reads = 0;
    let killed = false;
    // The first reading is the set's check. The second is the one just before sending: the switch is thrown during it.
    const store = { get: async (path: string) => ((reads += 1) === 2 ? ((killed = true), base.get(path)) : base.get(path)) };
    const deps = { store, door: openDoor(async ({ record: called }) => (sent.push(called.tool), {})), definitionFor: async () => DEFINITION, control: async () => (killed ? KILLED : undefined) };
    const outcome = await commitChangeSet([planned(ISSUE, 1)], { ...deps, ledger: ledger() });
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "code_mode_off" } });
    expect(sent).toEqual([]);
    // The ledger was told it was not sent: with the switch back, the write is made, not held back as "maybe made".
    killed = false;
    expect(await commitChangeSet([planned(ISSUE, 1)], { ...deps, ledger: ledger() })).toMatchObject({ status: "committed" });
    expect(sent).toEqual(["create_issue"]);
  });
});

describe("F7 and F5: a set stopped part-way says so truly, and names a tool whose definition changed", () => {
  const ledger = () => quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0);

  it("does not say nothing was written after an earlier write of the set was made", async () => {
    const sent: string[] = [];
    let changed = false;
    // The second tool's record changes once the first write has gone out.
    const store = { get: async (path: string) => (path === pathOf(LABEL) && changed ? { ...LABEL, dataClass: "confidential" as const } : memoryPolicyStore([ISSUE, LABEL]).get(path)) };
    const door = openDoor(async ({ record: called }) => (sent.push(called.tool), (changed = true), {}));
    const outcome = await commitChangeSet([planned(ISSUE, 1), planned(LABEL, 2)], { store, door, definitionFor: async () => DEFINITION, ledger: ledger() });
    expect(outcome).toMatchObject({ status: "stopped", failedAt: 2, done: [{ index: 1 }] });
    if (outcome.status !== "stopped") throw new Error("not stopped");
    expect(outcome.error.message).toContain("write 2 of 2 was not made");
    expect(outcome.error.message).not.toContain("nothing was written");
    expect(sent).toEqual(["create_issue"]);
  });

  it("names the tool, as a field, when a definition is found changed while the set is being checked or sent", async () => {
    const store = memoryPolicyStore([ISSUE]);
    const door = openDoor(async () => ({}));
    const atOnce = await commitChangeSet([planned(ISSUE, 1)], { store, door, definitionFor: async () => Promise.reject(new DefinitionChangedError("changed")), ledger: ledger() });
    expect(atOnce).toMatchObject({ status: "dropped", error: { code: "definition_changed" }, tool: "github_create_issue" });
    let asked = 0;
    const later = await commitChangeSet([planned(ISSUE, 1)], { store, door, definitionFor: async () => ((asked += 1) === 1 ? DEFINITION : Promise.reject(new DefinitionChangedError("changed"))), ledger: ledger() });
    expect(later).toMatchObject({ error: { code: "definition_changed" }, tool: "github_create_issue" });
  });
});

describe("F6: the limit on writes in one run holds for writes recorded at the same moment", () => {
  it("keeps no more than the limit when several writes wait on the door together", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let hold = false;
    const door: WriteDoor = { send: async () => ({}), check: async () => (hold ? (await gate, { targets: [] }) : { targets: [] }) };
    const host = brokerHost({ store: memoryPolicyStore([ISSUE]), upstream: async () => ({}), definitionFor: async () => DEFINITION, writes: "record", writeDoor: door, ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0) });
    for (let made = 0; made < CHANGE_SET_LIMITS.maxWrites - 1; made += 1) await host.callTool("github_create_issue", { n: made });
    hold = true;
    // Three more, all past the first count before any is kept.
    const together = [1, 2, 3].map((n) => host.callTool("github_create_issue", { late: n }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const results = await Promise.allSettled(together);
    expect(host.writes.length).toBe(CHANGE_SET_LIMITS.maxWrites);
    expect(results.filter((result) => result.status === "fulfilled").length).toBe(1);
    expect(host.securityError()).toMatchObject({ code: "quota_exceeded" });
  });
});

describe("F9: the switches are asked again just before a read goes out", () => {
  it("does not send a read when the kill switch was thrown while its checks waited", async () => {
    let asked = 0;
    let read = 0;
    const host = brokerHost({
      store: memoryPolicyStore([LIST]),
      upstream: async () => ((read += 1), { ok: true }),
      definitionFor: async () => DEFINITION,
      // Clear when the call arrives; thrown by the time its checks are done.
      control: async () => ((asked += 1) === 1 ? undefined : KILLED),
    });
    await expect(host.callTool("github_list_issues", {})).rejects.toThrow("code_mode_off");
    expect(asked).toBe(2);
    expect(read).toBe(0);
    expect(host.securityError()).toMatchObject({ code: "code_mode_off" });
  });
});

describe("F2 and F3: daily call counts, their day and their limit", () => {
  it("hands calls back only to the day they were counted in, decided by one reading of the clock", async () => {
    const store = memoryQuotaStore();
    const clock = { now: NOW };
    const context = { store, project: "demo", now: () => clock.now };
    const day = Math.floor(NOW / DAY);
    await store.add("calls:demo", DAY, 3, NOW);
    await returnCalls(context, "github_list_issues", undefined, 1, day);
    expect(await store.add("calls:demo", DAY, 0, NOW)).toBe(2);
    // Midnight has passed: yesterday's call is not taken off today's count.
    clock.now += DAY;
    await returnCalls(context, "github_list_issues", undefined, 1, day);
    expect(await store.add("calls:demo", DAY, 0, clock.now)).toBe(0);
  });

  it("counts under the tool's daily limit as its record gives it now, not as it was when the run began", async () => {
    const set: { limit?: number } = {};
    const store: PolicyStore = { get: async () => ({ ...LIST, quotas: set.limit === undefined ? {} : { callsPerDay: set.limit } }), list: async () => [LIST] };
    const host = brokerHost({ store, upstream: async () => ({ ok: true }), definitionFor: async () => DEFINITION, quotas: { store: memoryQuotaStore(), project: "demo", now: () => NOW } });
    await host.callTool("github_list_issues", {});
    // The owner gives the tool a limit of two a day while the run is under way.
    set.limit = 2;
    await host.callTool("github_list_issues", {});
    await host.callTool("github_list_issues", {});
    await expect(host.callTool("github_list_issues", {})).rejects.toThrow("quota_exceeded");
  });
});

describe("F4 and F5: every changed definition blocks its tool", () => {
  it("blocks both tools when two runs find two changed definitions at the same moment, though only one tells the owner", async () => {
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    const audit = auditLog(memoryAuditStore(), () => NOW);
    const store = memoryAttemptStore();
    const told: Escalation[] = [];
    const deps = { store, now: () => NOW, escalate: async (escalation: Escalation) => (told.push(escalation), "item-1"), onChangedDefinition: (tool: string) => blockChangedTool({ control, audit }, tool, "definition changed") };
    const [one, two] = await Promise.all([storedAttemptGate(deps, "caller:demo"), storedAttemptGate(deps, "caller:demo")]);
    await Promise.all([one.settle(failed("definition_changed"), { tool: "github_list_issues" }), two.settle(failed("definition_changed"), { tool: "github_get_issue" })]);
    expect(told.length).toBe(1);
    expect([...control.current().blockedTools].sort()).toEqual(["github_get_issue", "github_list_issues"]);
  });

  it("blocks nothing for another kind of failure, or with no tool named, and blocking twice changes nothing", async () => {
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    const audit = auditLog(memoryAuditStore(), () => NOW);
    const blocked: string[] = [];
    const deps = { store: memoryAttemptStore(), now: () => NOW, onChangedDefinition: async (tool: string) => blocked.push(tool) };
    await (await storedAttemptGate(deps, "a:demo")).settle(failed("policy_denied"), { tool: "github_list_issues" });
    await (await storedAttemptGate(deps, "b:demo")).settle(failed("definition_changed"));
    expect(blocked).toEqual([]);
    await blockChangedTool({ control, audit }, "github_list_issues", "definition changed");
    await blockChangedTool({ control, audit }, "github_list_issues", "definition changed");
    expect(control.current().blockedTools).toEqual(["github_list_issues"]);
  });

  it("passes the tool's name from the escalation to the queue through the hook", async () => {
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    const queue = escalationQueue({ store: memoryEscalationStore(), control, audit: auditLog(memoryAuditStore(), () => NOW), now: () => NOW, newId: () => "item1aBcDeFgHiJkLmNoPqRsT" });
    await escalationHook(queue, "demo")({ reason: "security", error: { code: "definition_changed", message: "refused" }, runId: "run-1", tool: "github_list_issues" });
    expect(control.current().blockedTools).toEqual(["github_list_issues"]);
  });
});
