import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { branchProblem, CODE_BRANCH_PREFIX, CODE_WRITE_RULES, codeChanges, codeWriteProblem, type CheckResult, type CodeChange, type CodeWriteGate, type CodeWriteRule } from "../src/broker/code-writes";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { runCodeTool, writesNotice } from "../src/code-tool/run";
import { isRetryable } from "../src/contracts/errors";
import type { Executor } from "../src/executor";
import { GITHUB_READ_ONLY_TOOLS } from "../src/tools/github-inventory";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
const RECORDS = [record("push_files", { tier: 1, writesCode: true }), record("create_issue", { tier: 1 }), record("open_pull_request", { tier: 2 })];

const text = (args: unknown, key: string): string | undefined => {
  const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" ? value : undefined;
};
/** A made-up tool that writes files to a branch. No such tool exists in ExecWard yet. */
const PUSH: CodeWriteRule = { path: "github_push_files", repository: (args) => text(args, "repository"), branch: (args) => text(args, "branch"), files: (args) => (typeof args === "object" && args !== null ? ((args as Record<string, unknown>).files as Record<string, string> | undefined) : undefined) };
const RULES = [PUSH];

const push = (branch: unknown, repository: unknown = "acme/site", files: unknown = { "src/a.ts": "export const a = 1;" }) => ["github_push_files", { repository, branch, files }] as const;

function world(options: { readonly checks?: (change: CodeChange) => Promise<readonly CheckResult[]>; readonly defaultBranch?: (repository: string) => Promise<string>; readonly gate?: false } = {}) {
  const sent: { tool: string; args: unknown }[] = [];
  const upstream: Upstream = async ({ record: called, args }) => {
    sent.push({ tool: called.tool, args });
    return { ok: true };
  };
  const checked: CodeChange[] = [];
  const gate: CodeWriteGate = {
    rules: RULES,
    defaultBranch: options.defaultBranch ?? (async () => "main"),
    runChecks: async (change) => {
      checked.push(change);
      return options.checks
        ? options.checks(change)
        : [
            { name: "tests", passed: true },
            { name: "lint", passed: true },
          ];
    },
  };
  const quota = memoryQuotaStore();
  let runs = 0;
  const host = () =>
    brokerHost({
      store: memoryPolicyStore(RECORDS),
      upstream,
      definitionFor: async () => DEFINITION,
      writes: "record", writeDoor: openDoor(upstream),
      ledger: quotaWriteLedger(quota, { project: "demo", runId: `run-${++runs}` }, () => 0),
      ...(options.gate === false ? {} : { codeWrites: gate }),
    });
  /** Records `calls`, ends the script and asks for the set to be sent. */
  const commit = async (calls: readonly (readonly [string, unknown])[]) => {
    const broker = host();
    for (const [path, args] of calls) await broker.callTool(path, args);
    await broker.close?.();
    return broker.commitWrites();
  };
  return { sent, checked, gate, commit, host };
}

describe("code is written only to a branch (FR-37, task 3.2.1)", () => {
  it("sends a change to an ExecWard branch once the project's checks have passed on it", async () => {
    const { commit, sent, checked } = world();
    expect(await commit([push("execward/fix-typo")])).toMatchObject({ status: "committed", done: [{ index: 1, path: "github_push_files" }] });
    expect(sent.map((call) => call.tool)).toEqual(["push_files"]);
    // The checks were run on that change, before it was sent.
    expect(checked).toMatchObject([{ repository: "acme/site", branch: "execward/fix-typo", writes: [{ index: 1 }] }]);
  });

  it("never writes to the default branch, whatever it is called", async () => {
    for (const [defaultBranch, branch] of [
      ["main", "main"],
      ["main", "refs/heads/main"],
      ["trunk", "trunk"],
      // A repository whose default branch looks like one of ExecWard's own.
      ["execward/live", "execward/live"],
    ] as const) {
      const { commit, sent, checked } = world({ defaultBranch: async () => defaultBranch });
      expect(await commit([push(branch)]), branch).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("code is never written to the default branch") } });
      expect(sent).toEqual([]);
      // Nothing was run for a change that could never be sent.
      expect(checked).toEqual([]);
    }
  });

  it("writes only to branches under its own prefix, with plain names", async () => {
    const bad = ["develop", "release/1.4", "feature/execward/x", "Execward/x", "execward/", "execward//x", "execward/a..b", "execward/.hidden", "execward/-flag", "execward/x.lock", "execward/a b", "execward/a\nb", "execward/a~1", "execward/a:b", "execward/x/", "refs/heads/execward/x", `execward/${"x".repeat(200)}`];
    for (const branch of bad) {
      const { commit, sent } = world();
      expect(await commit([push(branch)]), JSON.stringify(branch)).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(sent, JSON.stringify(branch)).toEqual([]);
    }
    for (const branch of ["execward/fix-typo", "execward/issue-12/retry_2", "execward/v1.4.0"]) expect(branchProblem(branch, "main"), branch).toBeUndefined();
    expect(CODE_BRANCH_PREFIX).toBe("execward/");
  });

  it("drops a code write that does not say where it goes", async () => {
    for (const call of [push(undefined), push(7), push("execward/x", null), push("execward/x", "not-a-repository"), push("execward/x", "acme/site/extra"), push("execward/x", "../site")]) {
      const { commit, sent } = world();
      expect(await commit([call])).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(sent).toEqual([]);
    }
  });

  it("drops the set when the default branch cannot be read", async () => {
    for (const defaultBranch of [async () => Promise.reject(new Error("GitHub is down: secret detail")), async () => ""]) {
      const { commit, sent } = world({ defaultBranch });
      const outcome = await commit([push("execward/fix")]);
      expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("default branch could not be read") } });
      expect(JSON.stringify(outcome)).not.toContain("secret detail");
      expect(sent).toEqual([]);
    }
  });
});

describe("a change reaches a branch only after the project's checks pass (FR-37)", () => {
  it("sends nothing when a test or a linter fails, and says which, as something the model may fix and try again", async () => {
    const { commit, sent } = world({
      checks: async () => [
        { name: "tests", passed: false },
        { name: "lint", passed: true },
      ],
    });
    const outcome = await commit([["github_create_issue", { title: "note" }], push("execward/fix")]);
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "assertion_failed", message: expect.stringContaining('did not pass the project\'s checks (tests). Nothing reached the branch') } });
    // The whole set is dropped: the issue that came before the code write is not made either.
    expect(sent).toEqual([]);
    expect(isRetryable("assertion_failed")).toBe(true);
  });

  it("treats a runner that fails, or reports nothing, as checks that did not pass", async () => {
    const runners: ((change: CodeChange) => Promise<readonly CheckResult[]>)[] = [
      async () => Promise.reject(new Error("the runner crashed: secret detail")),
      async () => [],
      async () => undefined as unknown as CheckResult[],
      async () => [{ name: "tests", passed: "yes" as unknown as boolean }],
      async () => [{ name: "tests" } as unknown as CheckResult],
    ];
    for (const checks of runners) {
      const { commit, sent } = world({ checks });
      const outcome = await commit([push("execward/fix")]);
      expect(outcome.status).toBe("dropped");
      expect(JSON.stringify(outcome)).not.toContain("secret detail");
      expect(sent).toEqual([]);
    }
  });

  it("does not pass a check's own words on, only a cleaned short name", async () => {
    const { commit } = world({ checks: async () => [{ name: 'tests"><script>alert(1)</script> customer 4417 owes money and more text that goes on and on', passed: false }] });
    const outcome = await commit([push("execward/fix")]);
    expect(outcome).toMatchObject({ status: "dropped" });
    expect(JSON.stringify(outcome)).not.toContain("<script>");
    expect(JSON.stringify(outcome)).not.toContain("owes money");
  });

  it("runs the checks once for each branch a set writes", async () => {
    const { commit, checked, sent } = world();
    const outcome = await commit([push("execward/a", "acme/site", { "a.ts": "1" }), push("execward/b", "acme/site", { "b.ts": "2" }), push("execward/a", "acme/docs", { "d.md": "4" })]);
    expect(outcome).toMatchObject({ status: "committed" });
    expect(checked.map((change) => [change.repository, change.branch, change.writes.map((write) => write.index)])).toEqual([
      ["acme/site", "execward/a", [1]],
      ["acme/site", "execward/b", [2]],
      ["acme/docs", "execward/a", [3]],
    ]);
    expect(sent.length).toBe(3);
  });

  it("drops a set that writes to one branch more than once: an earlier write would land unchecked", async () => {
    const { commit, checked, sent } = world();
    expect(await commit([push("execward/a", "acme/site", { "a.ts": "1" }), push("execward/a", "acme/site", { "c.ts": "3" })])).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("more than once") } });
    // The same repository in other capitals is the same repository.
    expect(await commit([push("execward/a", "acme/site", { "a.ts": "1" }), push("execward/a", "Acme/SITE", { "c.ts": "3" })])).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("more than once") } });
    expect(checked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("drops the whole set when one of several branches is not allowed, before running anything", async () => {
    const { commit, checked, sent } = world();
    expect(await commit([push("execward/a"), push("main")])).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(checked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("drops a code write where there is no gate: no gate, no code write", async () => {
    const write: PlannedWrite = { index: 1, path: "github_push_files", server: "github", tool: "push_files", tier: 1, definitionHash: "a".repeat(64), argsJson: JSON.stringify({ repository: "acme/site", branch: "execward/x", files: {} }), policy: policyFingerprint(record("push_files", { tier: 1, writesCode: true })) };
    expect(await codeWriteProblem([write], undefined, RULES)).toMatchObject({ code: "policy_denied", message: expect.stringContaining("nothing here can run the project's tests first") });
    // Through the committer too, when the rule is the gate's own and the gate is then taken away.
    const store = memoryPolicyStore(RECORDS);
    const ledger = quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0);
    const sent: string[] = [];
    const deps = { store, door: openDoor(async () => (sent.push("sent"), {})), definitionFor: async () => DEFINITION, ledger };
    expect(await commitChangeSet([write], { ...deps, codeWrites: { rules: RULES, defaultBranch: async () => "main", runChecks: async () => [{ name: "tests", passed: false }] } })).toMatchObject({ status: "dropped", error: { code: "assertion_failed" } });
    expect(sent).toEqual([]);
  });

  it("does not take a list of results with an empty place or a non-result in it as a pass, and does not throw (finding F7 of the door's review)", async () => {
    const write: PlannedWrite = { index: 1, path: "github_push_files", server: "github", tool: "push_files", tier: 1, definitionHash: "a".repeat(64), argsJson: JSON.stringify({ repository: "acme/site", branch: "execward/x", files: {} }), policy: policyFingerprint(record("push_files", { tier: 1, writesCode: true })) };
    const sent: string[] = [];
    const deps = { store: memoryPolicyStore(RECORDS), door: openDoor(async () => (sent.push("sent"), {})), definitionFor: async () => DEFINITION };
    const withResults = (results: unknown) =>
      commitChangeSet([write], { ...deps, ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0), codeWrites: { rules: RULES, defaultBranch: async () => "main", runChecks: async () => results as never } });
    // A list of the right length with nothing in it: `filter` would have found nothing failed.
    expect(await withResults(new Array(2))).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    expect(await withResults([null])).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    expect(await withResults(["passed"])).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    expect(await withResults(new Array(51).fill({ name: "tests", passed: true }))).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    // A result with no name still fails, and is named plainly.
    expect(await withResults([{ passed: false }])).toMatchObject({ status: "dropped", error: { code: "assertion_failed", message: expect.stringContaining("a check") } });
    // Checks that all passed, with the tests not among them, are not a pass.
    expect(await withResults([{ name: "install", passed: true }])).toMatchObject({ status: "dropped", error: { code: "upstream_error", message: expect.stringContaining("tests were not among") } });
    expect(await withResults([{ name: "install", passed: true }, { name: "lint", passed: true }])).toMatchObject({ status: "dropped", error: { code: "upstream_error" } });
    expect(sent).toEqual([]);
    expect(await withResults([{ name: "lint", passed: true }, { name: "tests", passed: true }])).toMatchObject({ status: "committed" });
  });

  it("asks nothing of a set with no code write in it", async () => {
    const { commit, checked, sent } = world({ checks: async () => [{ name: "tests", passed: false }] });
    expect(await commit([["github_create_issue", { title: "a" }]])).toMatchObject({ status: "committed" });
    expect(checked).toEqual([]);
    expect(sent.length).toBe(1);
    expect(codeChanges([], RULES)).toEqual({ changes: [], unplaced: [] });
  });

  it("checks a code change before it is held for the owner, and again when the owner approves", async () => {
    let passing = true;
    const { host, checked, sent } = world({ checks: async () => [{ name: "tests", passed: passing }] });
    const broker = host();
    await broker.callTool("github_push_files", { repository: "acme/site", branch: "execward/fix", files: {} });
    await broker.callTool("github_open_pull_request", { repository: "acme/site", head: "execward/fix" });
    await broker.close?.();
    const held = await broker.commitWrites();
    expect(held).toMatchObject({ status: "held" });
    expect(checked.length).toBe(1);
    if (held.status !== "held") throw new Error("not held");

    // By the time the owner approves, the change no longer passes.
    passing = false;
    const gate: CodeWriteGate = { rules: RULES, defaultBranch: async () => "main", runChecks: async () => [{ name: "tests", passed: passing }] };
    const deps = { store: memoryPolicyStore(RECORDS), door: openDoor(async () => (sent.push({ tool: "x", args: {} }), {})), definitionFor: async () => DEFINITION, ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-9" }, () => 0), codeWrites: gate };
    expect(await commitChangeSet(held.writes, deps, { hash: held.hash })).toMatchObject({ status: "dropped", error: { code: "assertion_failed" } });
    expect(sent).toEqual([]);
    // A set whose checks fail is never put in front of the owner at all.
    const failing = world({ checks: async () => [{ name: "tests", passed: false }] });
    expect(await failing.commit([push("execward/fix"), ["github_open_pull_request", { repository: "acme/site" }]])).toMatchObject({ status: "dropped" });
  });
});

describe("a run that changes code (FR-37)", () => {
  function run(calls: readonly (readonly [string, unknown])[], checks?: (change: CodeChange) => Promise<readonly CheckResult[]>) {
    const made = world(checks ? { checks } : {});
    const host = made.host();
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        try {
          for (const [path, args] of calls) await request.host.callTool(path, args);
          return { status: "completed", result: "done", logs: [], truncated: false };
        } finally {
          await request.host.close?.();
        }
      },
    };
    let clock = 0;
    return { ...made, output: runCodeTool({ script: "return 1;", project: "demo" }, { executor, audit: auditLog(memoryAuditStore(), () => 0), hostFor: () => host, newRunId: () => "run-1", now: () => (clock += 10) }) };
  }

  it("tells the model its change did not pass, with an error it may retry, and writes nothing", async () => {
    const { output, sent } = run([push("execward/fix")], async () => [{ name: "lint", passed: false }]);
    expect(await output).toMatchObject({ status: "error", error: { code: "assertion_failed", message: expect.stringContaining("(lint)") }, report: { recordsWritten: 0, sideEffects: [] } });
    expect(sent).toEqual([]);
  });

  it("reports a change that passed and was written", async () => {
    const { output, sent } = run([push("execward/fix")]);
    expect(await output).toMatchObject({ status: "completed", notices: [writesNotice(1)], report: { recordsWritten: 1 } });
    expect(sent.length).toBe(1);
  });
});

describe("what exists today", () => {
  it("lists no tool that writes code, and no GitHub tool that writes at all", () => {
    expect(CODE_WRITE_RULES).toEqual([]);
    // When a tool that changes a repository's files is added, it must be added to CODE_WRITE_RULES.
    // This fails the day a GitHub tool above tier 0 appears, so that it cannot be added unnoticed.
    expect(GITHUB_READ_ONLY_TOOLS.filter((tool) => tool.tier !== 0)).toEqual([]);
    // And none merges, pushes or deletes by name.
    expect(GITHUB_READ_ONLY_TOOLS.map((tool) => tool.tool).filter((name) => /merge|push|delete|create|update|write/.test(name))).toEqual([]);
  });
});

describe("a tool that writes must say whether it writes code (contract 1.9.0, finding b15a66f20b7c)", () => {
  const planned = (tool: string, overrides: Parameters<typeof record>[1], args: unknown = { title: "x" }): PlannedWrite => {
    const policy = { ...record(tool, { tier: 1, ...overrides }) };
    if (overrides && "writesCode" in overrides && overrides.writesCode === undefined) delete (policy as { writesCode?: boolean }).writesCode;
    return { index: 1, path: `github_${tool}`, server: "github", tool, tier: 1, definitionHash: "a".repeat(64), argsJson: JSON.stringify(args), policy: policyFingerprint(policy) };
  };
  const gate: CodeWriteGate = { rules: RULES, defaultBranch: async () => "main", runChecks: async () => [{ name: "tests", passed: true }] };

  it("drops a write from a tool whose record does not say, with or without a gate", async () => {
    const write = planned("force_push", { writesCode: undefined });
    expect(JSON.parse(write.policy)).not.toHaveProperty("writesCode");
    for (const withGate of [gate, undefined]) {
      expect(await codeWriteProblem([write], withGate, RULES)).toMatchObject({ code: "policy_denied", message: expect.stringContaining("does not say whether it writes code") });
    }
  });

  it("drops a write from a tool marked as writing code that has no rule here", async () => {
    // The case the finding named: a code-writing tool left off the list of rules.
    expect(await codeWriteProblem([planned("force_push", { writesCode: true }, { repository: "acme/site", branch: "main", files: {} })], gate, RULES)).toMatchObject({ code: "policy_denied", message: expect.stringContaining("there is no rule here") });
  });

  it("lets through a write from a tool that says it does not write code", async () => {
    expect(await codeWriteProblem([planned("create_issue", { writesCode: false })], gate, RULES)).toBeUndefined();
  });

  it("still checks a tool that has a rule, whatever its record says", async () => {
    const lying = planned("push_files", { writesCode: false }, { repository: "acme/site", branch: "main", files: { "a.ts": "x" } });
    expect(await codeWriteProblem([lying], gate, RULES)).toMatchObject({ code: "policy_denied" });
  });

  it("drops a write whose recorded policy cannot be read", async () => {
    expect(await codeWriteProblem([{ ...planned("create_issue", { writesCode: false }), policy: "not json" }], gate, RULES)).toMatchObject({ code: "policy_denied" });
  });

  it("sends nothing, end to end, for a write tool whose record does not say", async () => {
    const silent = { ...record("create_issue", { tier: 1 }) } as { writesCode?: boolean };
    delete silent.writesCode;
    let sent = 0;
    const host = brokerHost({ store: memoryPolicyStore([silent]), upstream: async () => ((sent += 1), { ok: true }), definitionFor: async () => DEFINITION, writes: "record", writeDoor: openDoor(async () => ((sent += 1), { ok: true })), ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-silent" }, () => 0), codeWrites: gate });
    await host.callTool("github_create_issue", { title: "x" });
    await host.close?.();
    expect(await host.commitWrites()).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(sent).toBe(0);
  });
});
