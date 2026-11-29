/**
 * The gate on writes that change code (task 3.2.1, FR-37).
 *
 * A change to a repository's code lands only on a branch, never on the default
 * branch, and only after the project's own tests and linters have passed on
 * that change. ExecWard never merges (the project owner's decision of
 * 2026-11-28, docs/decisions/3.1.9-merge-protection.md): on a private
 * repository with no branch protection, this file is what stands between a
 * script and the default branch.
 *
 * The gate is asked once per change set, after the set's other checks and
 * before anything is sent or held. One failing check drops the whole set.
 *
 * Running a project's tests needs somewhere to run them, which a Worker is
 * not. So the runner is handed in. This file decides what must be true; it
 * does not know how tests are run.
 */
import type { ExecWardError } from "../contracts/errors";
import type { PlannedWrite } from "./change-set";

/** Every branch ExecWard writes starts with this, so its branches can be told from a person's at a glance. */
export const CODE_BRANCH_PREFIX = "execward/";
const MAX_BRANCH_CHARS = 200;

/** One tool that writes code, and where in its arguments the repository and branch are named. */
export interface CodeWriteRule {
  /** The tool's path, for example `github_push_files`. */
  readonly path: string;
  /** The repository the call writes to, as `owner/name`, or `undefined` when the arguments do not say. */
  repository(args: unknown): string | undefined;
  /** The branch the call writes to, or `undefined` when the arguments do not say. */
  branch(args: unknown): string | undefined;
}

/**
 * The tools that write code. Empty: no such tool exists yet. A tool that
 * changes a repository's files MUST be listed here when it is added, or its
 * writes are sent without this gate. Nothing can check that for an unknown
 * tool, so the list is kept beside the rule it feeds.
 */
export const CODE_WRITE_RULES: readonly CodeWriteRule[] = [];

/** One code change to one branch of one repository: the writes of a set that go there, in order. */
export interface CodeChange {
  readonly repository: string;
  readonly branch: string;
  readonly writes: readonly PlannedWrite[];
}

export interface CheckResult {
  /** A short fixed name: `tests`, `lint`. Never output. */
  readonly name: string;
  readonly passed: boolean;
}

export interface CodeWriteGate {
  /** Defaults to `CODE_WRITE_RULES`. Only tests pass their own. */
  readonly rules?: readonly CodeWriteRule[];
  /** The repository's default branch, read now. Failing, the set is dropped. */
  defaultBranch(repository: string): Promise<string>;
  /**
   * Applies the change to a copy of the repository and runs the project's
   * tests and linters on it. It must report at least one check, and must
   * report a check that could not be run as not passed.
   */
  runChecks(change: CodeChange): Promise<readonly CheckResult[]>;
}

function refused(code: ExecWardError["code"], why: string): ExecWardError {
  return { code, message: `the change set was dropped and nothing was written: ${why}` };
}

/**
 * Why a branch name is not one ExecWard may write, or `undefined` when it is.
 * Stricter than Git: a name Git would accept can still be refused here.
 */
export function branchProblem(branch: string | undefined, defaultBranch: string): string | undefined {
  if (typeof branch !== "string" || branch === "") return "a code write names no branch";
  if (branch.length > MAX_BRANCH_CHARS) return "a branch name is too long";
  // Asked before the prefix, so that the reason given is the one that matters most.
  if (branch === defaultBranch || branch === `refs/heads/${defaultBranch}`) return "code is never written to the default branch";
  if (!branch.startsWith(CODE_BRANCH_PREFIX)) return `code is written only to a branch whose name starts with "${CODE_BRANCH_PREFIX}"`;
  const rest = branch.slice(CODE_BRANCH_PREFIX.length);
  // Plain names only: letters, digits, dot, dash, underscore and single slashes between parts.
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(rest)) return "a branch name may hold only letters, digits, dots, dashes, underscores and single slashes";
  if (rest.includes("..") || rest.split("/").some((part) => part.startsWith(".") || part.startsWith("-") || part.endsWith(".") || part.endsWith(".lock"))) {
    return "a branch name has a part Git would refuse or read as something else";
  }
  return undefined;
}

/** `owner/name`, each part plain and neither `.` nor `..`. */
function repositoryNamed(repository: unknown): repository is string {
  if (typeof repository !== "string" || repository.length > 200) return false;
  const parts = repository.split("/");
  return parts.length === 2 && parts.every((part) => /^[A-Za-z0-9._-]+$/.test(part) && !/^\.+$/.test(part));
}

/** The set's code writes, grouped by repository and branch, in the order the script made them. */
export function codeChanges(writes: readonly PlannedWrite[], rules: readonly CodeWriteRule[]): { readonly changes: CodeChange[]; readonly unplaced: PlannedWrite[] } {
  const byPath = new Map(rules.map((rule) => [rule.path, rule]));
  const changes = new Map<string, { repository: string; branch: string; writes: PlannedWrite[] }>();
  const unplaced: PlannedWrite[] = [];
  for (const write of writes) {
    const rule = byPath.get(write.path);
    if (rule === undefined) continue;
    let repository: string | undefined;
    let branch: string | undefined;
    try {
      const args = JSON.parse(write.argsJson) as unknown;
      repository = rule.repository(args);
      branch = rule.branch(args);
    } catch {
      repository = undefined;
    }
    if (!repositoryNamed(repository) || typeof branch !== "string") {
      unplaced.push(write);
      continue;
    }
    const key = `${repository}\n${branch}`;
    const change = changes.get(key) ?? { repository, branch, writes: [] };
    change.writes.push(write);
    changes.set(key, change);
  }
  return { changes: [...changes.values()], unplaced };
}

/**
 * Asks the gate about one change set. `undefined` means the set may go on;
 * an error means it is dropped. A set with no code write in it is not asked
 * anything. With a code write and no gate, the set is dropped: no gate, no
 * code write. It never throws.
 */
export async function codeWriteProblem(writes: readonly PlannedWrite[], gate: CodeWriteGate | undefined, rules: readonly CodeWriteRule[] = gate?.rules ?? CODE_WRITE_RULES): Promise<ExecWardError | undefined> {
  const { changes, unplaced } = codeChanges(writes, rules);
  if (changes.length === 0 && unplaced.length === 0) return undefined;
  const first = unplaced[0];
  if (first) return refused("policy_denied", `write ${first.index}, to "${first.path}", changes code but does not say which repository and branch`);
  if (gate === undefined) return refused("policy_denied", "it changes code, and nothing here can run the project's tests first");

  for (const change of changes) {
    let defaultBranch: string;
    try {
      defaultBranch = await gate.defaultBranch(change.repository);
    } catch {
      return refused("policy_denied", "the repository's default branch could not be read, so no branch can be told from it");
    }
    if (typeof defaultBranch !== "string" || defaultBranch === "") return refused("policy_denied", "the repository's default branch could not be read, so no branch can be told from it");
    const problem = branchProblem(change.branch, defaultBranch);
    if (problem) return refused("policy_denied", problem);
  }
  // Every branch is settled before any check is run: a set that could never be sent runs nothing.
  for (const change of changes) {
    let results: readonly CheckResult[];
    try {
      results = await gate.runChecks(change);
    } catch {
      // The runner's own words are not passed on.
      return refused("upstream_error", "the project's tests and linters could not be run");
    }
    if (!Array.isArray(results) || results.length === 0) return refused("upstream_error", "the project's tests and linters could not be run");
    const failed = results.filter((result) => result.passed !== true).map((result) => String(result.name).replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 40));
    if (failed.length > 0) {
      // Retryable: the model can change the code and ask again.
      return refused("assertion_failed", `the change to branch "${change.branch}" did not pass the project's checks (${failed.slice(0, 5).join(", ")}). Nothing reached the branch`);
    }
  }
  return undefined;
}
