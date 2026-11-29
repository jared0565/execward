/**
 * The code-write gate joined to the real check runner, for the test Worker only
 * (task 3.2.1, FR-37).
 *
 * One request is one made-up run: a script "writes" some files to a branch of a
 * made-up repository, with a made-up tool. Everything else is the product's own
 * code: the broker records the write, the committer checks the set, the gate
 * settles the branch and the dependencies, and the checks run in a real
 * container. The answer says what became of the set and whether anything was
 * sent. Nothing is sent anywhere real: the "upstream" only counts.
 */
import { brokerHost } from "../../src/broker/broker";
import type { CodeWriteGate, CodeWriteRule } from "../../src/broker/code-writes";
import { memoryPolicyStore } from "../../src/broker/policy-store";
import { memoryQuotaStore } from "../../src/broker/quotas";
import { quotaWriteLedger } from "../../src/broker/write-ledger";
import { changeChecker } from "../../src/checks/change-checker";
import type { CheckRunner } from "./check-runner";
import { record } from "../fixtures/policy";

const DEFINITION = { description: "test tool", inputSchema: { type: "object", additionalProperties: true } };
const field = (args: unknown, key: string): unknown => (typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined);
const text = (args: unknown, key: string): string | undefined => (typeof field(args, key) === "string" ? (field(args, key) as string) : undefined);
/** A made-up tool that writes files to a branch. No such tool exists in ExecWard. */
const PUSH: CodeWriteRule = { path: "github_push_files", repository: (args) => text(args, "repository"), branch: (args) => text(args, "branch"), files: (args) => field(args, "files") as Record<string, string> | undefined };

export interface CodeGateRequest {
  /** The made-up repository's files as they stand. */
  readonly base?: unknown;
  /** The files the script writes. */
  readonly files?: unknown;
  readonly branch?: unknown;
  /** The dependencies this made-up project may add, as `npm:name`. */
  readonly allow?: unknown;
}

export async function codeGateRun(body: CodeGateRequest, runner: Pick<CheckRunner, "run">): Promise<{ readonly status: string; readonly code?: string; readonly sent: number; readonly newDependencies?: readonly string[] }> {
  const base = (typeof body.base === "object" && body.base !== null ? body.base : {}) as Record<string, string>;
  const allow = Array.isArray(body.allow) ? body.allow.filter((name): name is string => typeof name === "string") : [];
  let sent = 0;
  const gate: CodeWriteGate = {
    rules: [PUSH],
    defaultBranch: async () => "main",
    currentFile: async (_repository, _branch, path) => base[path],
    dependencyAllowlist: async () => allow,
    runChecks: changeChecker({ baseFiles: async () => base, run: (files) => runner.run(files) }),
  };
  const host = brokerHost({
    store: memoryPolicyStore([record("push_files", { tier: 1, writesCode: true })]),
    upstream: async () => {
      sent += 1;
      return { ok: true };
    },
    definitionFor: async () => DEFINITION,
    writes: "record",
    // A door that lets every write through: this route tests the gate on code, not the grant.
    writeDoor: {
      send: async () => {
        sent += 1;
        return { ok: true };
      },
      check: async () => ({ targets: [] }),
    },
    ledger: quotaWriteLedger(memoryQuotaStore(), { project: "code-gate-test", runId: crypto.randomUUID() }, () => Date.now()),
    codeWrites: gate,
  });
  await host.callTool("github_push_files", { repository: "acme/site", branch: body.branch, files: body.files });
  await host.close?.();
  const outcome = await host.commitWrites();
  return {
    status: outcome.status,
    ...(outcome.status === "dropped" || outcome.status === "stopped" ? { code: outcome.error.code } : {}),
    ...(outcome.status === "held" && outcome.newDependencies ? { newDependencies: outcome.newDependencies } : {}),
    sent,
  };
}
