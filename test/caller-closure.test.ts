/**
 * A security failure in one project closes every project to that caller (review finding,
 * 2026-11-30, and the project owner's choice the same day). The project's name is the
 * calling model's own word: before this, a model following planted text could name
 * another project and try again there.
 */
import { describe, expect, it } from "vitest";
import type { Escalation } from "../src/code-tool/attempts";
import { ALL_PROJECTS_CLOSED, ATTEMPT_IDLE_MS, attemptKey, callerAttemptGates, callerKey, memoryAttemptStore } from "../src/code-tool/stored-attempts";
import type { CodeToolOutput } from "../src/contracts/code-tool";
import type { ErrorCode } from "../src/contracts/errors";

const START = Date.UTC(2026, 10, 30, 13);

const report = (runId: string): CodeToolOutput["report"] => ({
  runId,
  scriptHash: "a".repeat(64),
  callsByTool: {},
  recordsRead: 0,
  recordsWritten: 0,
  errors: [],
  retries: 0,
  assertions: { passed: 0, failed: 0 },
  sideEffects: [],
  verification: "not_applicable",
  durationMs: 1,
});
const failed = (code: ErrorCode = "script_error"): CodeToolOutput => ({ status: code === "script_error" ? "error" : "refused", error: { code, message: "it failed" }, report: report("run") }) as CodeToolOutput;
const completed: CodeToolOutput = { status: "completed", result: 1, truncated: false, untrusted: true, report: { ...report("ok"), verification: "unreviewed" } };

function setup(options: { readonly raises?: boolean } = {}) {
  const store = memoryAttemptStore();
  const raised: { project: string; reason: Escalation["reason"] }[] = [];
  const open = new Set<string>();
  let clock = START;
  const gatesFor = (callerId: string) =>
    callerAttemptGates(
      {
        store,
        now: () => clock,
        raise: async (project, escalation) => {
          if (options.raises === false) return undefined;
          raised.push({ project, reason: escalation.reason });
          const id = `item-${raised.length}`;
          open.add(id);
          return id;
        },
        stillOpen: async (id) => open.has(id),
      },
      callerId,
    );
  /** One request: a fresh gate, as each MCP request gets, then how the run ended. */
  const attempt = async (project: string, output: CodeToolOutput, callerId = "owner:1") => {
    const gate = await gatesFor(callerId)(project);
    const blocked = gate.blocked();
    const remaining = gate.remaining();
    await gate.settle(blocked ? ({ status: "refused", error: blocked, report: report("refused") } as CodeToolOutput) : output);
    return { blocked, remaining };
  };
  return { store, raised, open, attempt, advance: (ms: number) => void (clock += ms) };
}

describe("a security failure in one project", () => {
  it("closes every other project to that caller, and says why", async () => {
    const { attempt } = setup();
    expect((await attempt("acme", failed("policy_denied"))).blocked).toBeUndefined();
    const other = await attempt("other", completed);
    expect(other.blocked).toEqual({ code: "policy_denied", message: ALL_PROJECTS_CLOSED });
    expect(other.remaining).toBe(0);
    // And a project never used before.
    expect((await attempt("third", completed)).blocked?.message).toBe(ALL_PROJECTS_CLOSED);
    // The project it happened in says so in its own words.
    expect((await attempt("acme", completed)).blocked?.message).toContain("this project was closed");
  });

  it("tells the owner once, however many projects are tried after it", async () => {
    const { attempt, raised, store } = setup();
    await attempt("acme", failed("policy_denied"));
    for (const project of ["other", "third", "other", "acme"]) await attempt(project, completed);
    expect(raised).toEqual([{ project: "acme", reason: "security" }]);
    // Being refused everywhere did not close the other projects themselves.
    expect(store.states.get(attemptKey("owner:1", "other"))?.closed).toBeUndefined();
    expect(store.states.get(attemptKey("owner:1", "third"))?.closed).toBeUndefined();
  });

  it("reopens every project together when the owner has dealt with the one queue item", async () => {
    const { attempt, open } = setup();
    await attempt("acme", failed("policy_denied"));
    expect((await attempt("other", completed)).blocked).toBeDefined();
    open.clear();
    expect((await attempt("other", completed)).blocked).toBeUndefined();
    expect((await attempt("acme", completed)).blocked).toBeUndefined();
  });

  it("does not lapse by being left alone while the owner's item is open", async () => {
    const { attempt, advance } = setup();
    await attempt("acme", failed("policy_denied"));
    advance(ATTEMPT_IDLE_MS * 20);
    expect((await attempt("other", completed)).blocked?.message).toBe(ALL_PROJECTS_CLOSED);
  });

  it("lapses after thirty minutes alone when nobody could be told, so it cannot stay closed for ever", async () => {
    const { attempt, advance } = setup({ raises: false });
    await attempt("acme", failed("policy_denied"));
    expect((await attempt("other", completed)).blocked).toBeDefined();
    advance(ATTEMPT_IDLE_MS + 1);
    expect((await attempt("other", completed)).blocked).toBeUndefined();
  });

  it("does not close anything to another caller", async () => {
    const { attempt } = setup();
    await attempt("acme", failed("policy_denied"));
    expect((await attempt("acme", completed, "owner:2")).blocked).toBeUndefined();
    expect((await attempt("other", completed, "owner:2")).blocked).toBeUndefined();
  });

  it("hangs both closures on the one queue item", async () => {
    const { attempt, store } = setup();
    await attempt("acme", failed("policy_denied"));
    expect(store.states.get(attemptKey("owner:1", "acme"))?.escalationId).toBe("item-1");
    expect(store.states.get(callerKey("owner:1"))?.escalationId).toBe("item-1");
  });

  it("is any failure that counts as one: a limit reached closes the rest as well", async () => {
    for (const code of ["quota_exceeded", "definition_changed", "injection_suspected", "static_check_failed", "circuit_open"] as const) {
      const { attempt } = setup();
      await attempt("acme", failed(code));
      expect((await attempt("other", completed)).blocked?.message, code).toBe(ALL_PROJECTS_CLOSED);
    }
  });
});

describe("what does not close every project", () => {
  it("is a failure the model can fix: each project keeps its own count of retries", async () => {
    const { attempt, raised } = setup();
    for (let at = 0; at < 4; at += 1) await attempt("acme", failed());
    // The retry limit closed that project, and the owner was told.
    expect((await attempt("acme", completed)).blocked?.code).toBe("quota_exceeded");
    expect(raised).toEqual([{ project: "acme", reason: "retries_exhausted" }]);
    // More tries at the closed project are refused with a code that counts as security.
    // That is the refusal talking, not a new failure: the other projects stay open.
    expect((await attempt("acme", completed)).blocked?.code).toBe("quota_exceeded");
    const other = await attempt("other", completed);
    expect(other.blocked).toBeUndefined();
    expect(other.remaining).toBeGreaterThan(0);
  });

  it("is a refusal by a switch the owner threw", async () => {
    const { attempt } = setup();
    await attempt("acme", failed("code_mode_off"));
    expect((await attempt("other", completed)).blocked).toBeUndefined();
  });

  it("is a run that completes: it clears that project's count and touches no other", async () => {
    const { attempt, store } = setup();
    await attempt("acme", failed());
    await attempt("other", completed);
    expect(store.states.get(attemptKey("owner:1", "acme"))?.failures).toBe(1);
    expect(store.states.get(callerKey("owner:1"))).toBeUndefined();
  });
});

describe("the name the closure over all projects is kept under", () => {
  it("is no project's own: a project's name is never empty", () => {
    expect(callerKey("owner:1")).toBe(attemptKey("owner:1", ""));
    expect(callerKey("owner:1")).not.toBe(attemptKey("owner:1", "acme"));
  });
});
