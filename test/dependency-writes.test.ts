import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { PACKAGE_INSTALL_PATHS, type CodeChange, type CodeWriteGate, type CodeWriteRule } from "../src/broker/code-writes";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { runCodeTool, writesHeldNotice } from "../src/code-tool/run";
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue, memoryEscalationStore } from "../src/console/escalations";
import { queueItemView } from "../src/console/http";
import { consolePage } from "../src/console/page";
import type { Executor } from "../src/executor";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
// Every tool here is tier 1: nothing but the dependency rule can hold a set.
const RECORDS = [record("push_files", { tier: 1, writesCode: true }), record("create_issue", { tier: 1 }), record("run_command", { tier: 1 })];

const field = (args: unknown, key: string): unknown => (typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined);
const text = (args: unknown, key: string): string | undefined => (typeof field(args, key) === "string" ? (field(args, key) as string) : undefined);
/** A made-up tool that writes files to a branch. No such tool exists in ExecWard. */
const PUSH: CodeWriteRule = { path: "github_push_files", repository: (args) => text(args, "repository"), branch: (args) => text(args, "branch"), files: (args) => field(args, "files") as Record<string, string> | undefined };

const BEFORE = { name: "site", dependencies: { zod: "^3.23.8", hono: "^4.6.0" }, devDependencies: { vitest: "^2.1.0" } };
const manifest = (changes: Record<string, unknown>) => JSON.stringify({ ...BEFORE, ...changes });
const push = (files: Record<string, string>, branch = "execward/add-dep") => ["github_push_files", { repository: "acme/site", branch, files }] as const;

function world(options: { readonly allow?: readonly string[] | (() => Promise<readonly string[]>); readonly current?: CodeWriteGate["currentFile"] | "none"; readonly passing?: boolean } = {}) {
  const sent: string[] = [];
  const upstream: Upstream = async ({ record: called }) => {
    sent.push(called.tool);
    return { ok: true };
  };
  const checked: CodeChange[] = [];
  const allow = options.allow ?? ["npm:date-fns", "npm:@acme/ui"];
  const gate: CodeWriteGate = {
    rules: [PUSH],
    installPaths: ["github_run_command"],
    defaultBranch: async () => "main",
    runChecks: async (change) => {
      checked.push(change);
      return [{ name: "tests", passed: options.passing !== false }];
    },
    ...(options.current === "none" ? {} : { currentFile: options.current ?? (async (_repository, _branch, path) => (path === "package.json" ? JSON.stringify(BEFORE) : undefined)) }),
    dependencyAllowlist: typeof allow === "function" ? allow : async () => allow,
  };
  const quota = memoryQuotaStore();
  const store = memoryPolicyStore(RECORDS);
  let runs = 0;
  const ledger = () => quotaWriteLedger(quota, { project: "demo", runId: `run-${++runs}` }, () => 0);
  const host = () => brokerHost({ store, upstream, definitionFor: async () => DEFINITION, writes: "record", writeDoor: openDoor(upstream), ledger: ledger(), codeWrites: gate });
  const commit = async (calls: readonly (readonly [string, unknown])[]) => {
    const broker = host();
    for (const [path, args] of calls) await broker.callTool(path, args);
    await broker.close?.();
    return broker.commitWrites();
  };
  const approve = (held: { readonly hash: string; readonly writes: Parameters<typeof commitChangeSet>[0] }) => commitChangeSet(held.writes, { store, door: openDoor(upstream), definitionFor: async () => DEFINITION, ledger: ledger(), codeWrites: gate }, { hash: held.hash });
  return { sent, checked, gate, commit, host, approve };
}

describe("scripts never install packages (FR-37, task 3.2.2)", () => {
  it("refuses a set with a call to a tool that installs, and writes none of it", async () => {
    const { commit, sent, checked } = world();
    const outcome = await commit([["github_create_issue", { title: "note" }], ["github_run_command", { command: "npm install left-pad" }]]);
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("a script never installs a package") } });
    expect(sent).toEqual([]);
    expect(checked).toEqual([]);
  });

  it("lists no tool that installs, because none exists and none should", () => {
    expect(PACKAGE_INSTALL_PATHS).toEqual([]);
  });

  it("refuses a change to any file that decides what is installed or what CI runs, other than package.json", async () => {
    for (const path of ["package-lock.json", "web/yarn.lock", "pnpm-lock.yaml", ".npmrc", "api/.npmrc", "requirements.txt", "requirements-dev.txt", "pyproject.toml", "Cargo.toml", "go.mod", "Gemfile", "Dockerfile", "docker/Dockerfile.prod", ".github/workflows/ci.yml", "sub/.github/workflows/x.yml", "app/App.csproj", "PACKAGE-LOCK.JSON", ".gitmodules", ".gitattributes", ".gitlab-ci.yml", "Jenkinsfile", "azure-pipelines.yml", ".circleci/config.yml", ".husky/pre-commit", ".yarn/releases/yarn-4.0.0.cjs", ".devcontainer/devcontainer.json", "bunfig.toml", "deno.json", ".git/hooks/pre-commit"]) {
      const { commit, sent, checked } = world();
      expect(await commit([push({ [path]: "anything" })]), path).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("a script may not write it") } });
      expect(sent, path).toEqual([]);
      expect(checked, path).toEqual([]);
    }
  });

  it("refuses a file path that is not plain", async () => {
    for (const path of ["../package.json", "/etc/passwd", "src\\a.ts", "src//a.ts", "src/./a.ts", "a\nb.ts", "", " a.ts", "[id]/../../a.ts", "$(id).ts", "a{b}.ts", "a*b.ts", "a`b`.ts", "a;b.ts"]) {
      const { commit, sent } = world();
      expect(await commit([push({ [path]: "x" })]), JSON.stringify(path)).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(sent).toEqual([]);
    }
  });

  it("lets a change write a file whose name has the brackets web projects use, and checks it", async () => {
    const { commit, sent, checked } = world();
    const files = { "app/[id]/page.js": "x", "app/(shop)/[[...slug]]/page.js": "y" };
    expect(await commit([push(files)])).toMatchObject({ status: "committed" });
    expect(sent).toEqual(["push_files"]);
    expect(checked.map((change) => change.files)).toEqual([files]);
  });

  it("still refuses a protected file or folder when brackets are in the path", async () => {
    for (const path of ["app/[id]/package-lock.json", "(shop)/.github/workflows/ci.yml", "[x]/.npmrc", ".husky/[id]/pre-commit"]) {
      const { commit, sent, checked } = world();
      expect(await commit([push({ [path]: "anything" })]), path).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("a script may not write it") } });
      expect(sent, path).toEqual([]);
      expect(checked, path).toEqual([]);
    }
  });
});

describe("a new dependency comes only from the project's list, and is the owner's to approve (FR-37)", () => {
  it("drops a change that adds a dependency that is not on the list", async () => {
    const { commit, sent, checked } = world();
    const outcome = await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "left-pad": "^1.3.0" } }) })]);
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining('the dependency "left-pad" is not on the list this project may add') } });
    expect(sent).toEqual([]);
    // The tests are not run for a change that could never be sent.
    expect(checked).toEqual([]);
  });

  it("allows nothing when the list is empty, missing or cannot be read", async () => {
    const add = [push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" } }) })];
    for (const allow of [[], async () => Promise.reject(new Error("the list is down")), async () => undefined as unknown as string[]] as const) {
      const { commit, sent } = world({ allow });
      expect(await commit(add)).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(sent).toEqual([]);
    }
  });

  it("holds a change that adds a listed dependency for the owner, though every tool in it is tier 1", async () => {
    const { commit, sent, checked, approve } = world();
    const outcome = await commit([push({ "src/a.ts": "export {};", "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" }, devDependencies: { ...BEFORE.devDependencies, "@acme/ui": "~1.2.3" } }) })]);
    expect(outcome).toMatchObject({ status: "held", newDependencies: ["npm:@acme/ui", "npm:date-fns"] });
    expect(sent).toEqual([]);
    // The tests ran before the owner was asked.
    expect(checked.length).toBe(1);
    if (outcome.status !== "held") throw new Error("not held");
    // Approved, it is checked again and then written.
    expect(await approve(outcome)).toMatchObject({ status: "committed" });
    expect(sent).toEqual(["push_files"]);
  });

  it("holds a change to the version of a dependency the project already has, without asking the list", async () => {
    const { commit, sent } = world({ allow: [] });
    expect(await commit([push({ "package.json": manifest({ dependencies: { zod: "^3.24.0", hono: "^4.6.0" } }) })])).toMatchObject({ status: "held", newDependencies: ["npm:zod"] });
    expect(sent).toEqual([]);
  });

  it("writes a package.json change that touches no dependency without asking the owner", async () => {
    const { commit, sent } = world({ allow: [] });
    // A dependency removed, a script added, the name changed.
    expect(await commit([push({ "package.json": JSON.stringify({ name: "site-2", scripts: { build: "tsc" }, dependencies: { zod: "^3.23.8" }, devDependencies: BEFORE.devDependencies }) })])).toMatchObject({ status: "committed" });
    expect(sent).toEqual(["push_files"]);
  });

  it("counts a name as already there only in the table it is in now", async () => {
    const { commit } = world({ allow: [] });
    // vitest moves from devDependencies to dependencies: new to that table, and not on the list.
    expect(await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, vitest: "^2.1.0" }, devDependencies: {} }) })])).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
  });

  it("refuses a listed name that points somewhere other than a plain version", async () => {
    const versions = ["latest", "*", "", ">=1.0.0 <3.0.0", "1.x", "https://evil.example/date-fns.tgz", "git+https://github.com/evil/date-fns.git", "github:evil/date-fns", "file:../evil", "npm:evil-package@1.0.0", "workspace:*", "evil/date-fns", "4.1.0 || https://evil.example/x.tgz"];
    for (const version of versions) {
      const { commit, sent } = world();
      expect(await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": version } }) })]), version).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("must name a plain version number") } });
      expect(sent, version).toEqual([]);
    }
    // The same for a dependency the project already has.
    const { commit } = world();
    expect(await commit([push({ "package.json": manifest({ dependencies: { zod: "github:evil/zod", hono: "^4.6.0" } }) })])).toMatchObject({ status: "dropped" });
  });

  it("refuses a name that is not a plain package name, even one that looks like a listed one", async () => {
    for (const name of ["Date-Fns", "date-fns ", "date-fns@4", "../date-fns", "@acme/ui/extra", "dаte-fns"]) {
      const { commit } = world({ allow: [`npm:${name}`, "npm:date-fns"] });
      expect(await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, [name]: "^1.0.0" } }) })]), name).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    }
  });

  it("refuses a change to the fields that send a dependency somewhere else", async () => {
    for (const change of [{ overrides: { zod: "npm:evil@1.0.0" } }, { resolutions: { zod: "1.0.0" } }, { pnpm: { overrides: {} } }, { bundleDependencies: ["zod"] }, { workspaces: ["packages/*"] }, { packageManager: "yarn@4.0.0" }, { publishConfig: { registry: "https://evil.example" } }]) {
      const { commit, sent } = world();
      expect(await commit([push({ "package.json": manifest(change) })]), JSON.stringify(change)).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("may not be changed by a script") } });
      expect(sent).toEqual([]);
    }
  });

  it("drops the change when the old or new package.json cannot be read, or nothing can read the old one", async () => {
    const add = push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" } }) });
    for (const current of ["none", async () => Promise.reject(new Error("GitHub is down: secret detail")), async () => "not json", async () => "[1]"] as const) {
      const { commit, sent } = world({ current });
      const outcome = await commit([add]);
      expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(JSON.stringify(outcome)).not.toContain("secret detail");
      expect(sent).toEqual([]);
    }
    for (const next of ["not json", "[]", JSON.stringify({ dependencies: ["zod"] }), JSON.stringify({ dependencies: { zod: 3 } })]) {
      const { commit } = world();
      expect(await commit([push({ "package.json": next })]), next).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    }
  });

  it("treats a package.json that is new as adding every dependency in it, in any folder", async () => {
    const { commit } = world();
    expect(await commit([push({ "tools/package.json": JSON.stringify({ dependencies: { "date-fns": "^4.1.0" } }) })])).toMatchObject({ status: "held", newDependencies: ["npm:date-fns"] });
    const other = world();
    expect(await other.commit([push({ "tools/package.json": JSON.stringify({ dependencies: { "left-pad": "^1.3.0" } }) })])).toMatchObject({ status: "dropped" });
  });

  it("does not let an unlisted dependency reach the branch in an earlier write that a later one undoes", async () => {
    // Every write is sent, so the first would be on the branch before the second took the dependency out.
    for (const calls of [
      [push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "left-pad": "^1.3.0" } }) }), push({ "package.json": manifest({}) })],
      [push({ "package.json": manifest({}) }), push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "left-pad": "^1.3.0" } }) })],
    ]) {
      const { commit, sent } = world();
      expect(await commit(calls)).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
      expect(sent).toEqual([]);
    }
  });

  it("checks the list again when the owner approves", async () => {
    let allow: readonly string[] = ["npm:date-fns"];
    const { commit, approve, sent } = world({ allow: async () => allow });
    const held = await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" } }) })]);
    if (held.status !== "held") throw new Error("not held");
    // The owner took the name off the list while the set waited.
    allow = [];
    expect(await approve(held)).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(sent).toEqual([]);
  });

  it("never asks the owner about a change whose tests fail", async () => {
    const { commit } = world({ passing: false });
    expect(await commit([push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" } }) })])).toMatchObject({ status: "dropped", error: { code: "assertion_failed" } });
  });
});

describe("the owner is shown the dependencies they are asked to approve", () => {
  it("pauses the run, puts the names in the queue item and on the card", async () => {
    const { host } = world();
    const broker = host();
    const store = memoryEscalationStore();
    const audit = auditLog(memoryAuditStore(), () => 0);
    const queue = escalationQueue({ store, control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }), audit, now: () => 0, newId: () => "held1aBcDeFgHiJkLmNoPqRsT" });
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        try {
          await request.host.callTool(...push({ "package.json": manifest({ dependencies: { ...BEFORE.dependencies, "date-fns": "^4.1.0" } }) }));
          return { status: "completed", result: "done", logs: [], truncated: false };
        } finally {
          await request.host.close?.();
        }
      },
    };
    let clock = 0;
    const output = await runCodeTool(
      { script: "return 1;", project: "demo" },
      {
        executor,
        audit,
        hostFor: () => broker,
        newRunId: () => "run-1",
        now: () => (clock += 10),
        onWritesHeld: async (held) => (await queue.raise({ trigger: "tier2_action", project: held.project, runId: held.runId, report: held.report, changeSet: { hash: held.hash, writes: held.writes, ...(held.newDependencies ? { newDependencies: held.newDependencies } : {}) }, context: { everyCheckPassed: true } })).id,
      },
    );
    expect(output).toMatchObject({ status: "paused", escalation_id: "held1aBcDeFgHiJkLmNoPqRsT", notices: [writesHeldNotice(1)] });
    const [item] = await store.all();
    expect(item?.changeSet?.newDependencies).toEqual(["npm:date-fns"]);
    if (!item) throw new Error("no item");
    expect(queueItemView(item).changeSet?.newDependencies).toEqual(["npm:date-fns"]);
    // Only plain names reach the page.
    expect(queueItemView({ ...item, changeSet: { hash: item.changeSet?.hash ?? "", writes: [], newDependencies: ["npm:ok", "<script>", "npm:Bad Name"] } }).changeSet?.newDependencies).toEqual(["npm:ok"]);
    expect(consolePage("nonce")).toContain("It adds or changes ");
  });
});
