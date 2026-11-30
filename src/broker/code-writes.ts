/**
 * The gate on writes that change code (tasks 3.2.1 and 3.2.2, FR-37).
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
 * Dependencies (task 3.2.2): a script never installs a package, a change may
 * add only a dependency that is on the project's list, and a change that adds
 * or changes one is held for the owner whatever its tools' tiers are. Files
 * that decide what gets installed, other than `package.json`, are not written
 * at all.
 *
 * Running a project's tests needs somewhere to run them, which a Worker is
 * not. So the runner is handed in. This file decides what must be true; it
 * does not know how tests are run.
 */
import type { ExecWardError } from "../contracts/errors";
import { canonicalJson } from "../registry/definition";
import type { PlannedWrite } from "./change-set";
import { MAX_NPM_NAME_CHARS, NPM_NAME } from "./dependency-list";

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
  /**
   * Every file the call writes, as path to the file's whole new text, or `undefined`
   * when the arguments do not say. A tool whose writes cannot be read this way cannot
   * be a code-write tool: what it does to the dependencies could not be checked.
   */
  files(args: unknown): Readonly<Record<string, string>> | undefined;
}

/**
 * The tools that write code. Empty: no such tool exists yet. A tool that
 * changes a repository's files MUST be listed here when it is added, or its
 * writes are sent without this gate. Nothing can check that for an unknown
 * tool, so the list is kept beside the rule it feeds.
 */
export const CODE_WRITE_RULES: readonly CodeWriteRule[] = [];

/**
 * Tools that install packages. Empty: no such tool exists, and none should. A set
 * with a call to one is dropped (FR-37: scripts never install packages).
 */
export const PACKAGE_INSTALL_PATHS: readonly string[] = [];

/** One code change to one branch of one repository: the writes of a set that go there, in order. */
export interface CodeChange {
  readonly repository: string;
  readonly branch: string;
  readonly writes: readonly PlannedWrite[];
  /** Each file the change writes, as it will stand after the last write to it. */
  readonly files: Readonly<Record<string, string>>;
}

export interface CheckResult {
  /** A short fixed name: `tests`, `lint`. Never output. */
  readonly name: string;
  readonly passed: boolean;
}

export interface CodeWriteGate {
  /** Defaults to `CODE_WRITE_RULES`. Only tests pass their own. */
  readonly rules?: readonly CodeWriteRule[];
  /** Defaults to `PACKAGE_INSTALL_PATHS`. Only tests pass their own. */
  readonly installPaths?: readonly string[];
  /** The repository's default branch, read now. Failing, the set is dropped. */
  defaultBranch(repository: string): Promise<string>;
  /**
   * Applies the change to a copy of the repository and runs the project's
   * tests and linters on it. It must report at least one check, and must
   * report a check that could not be run as not passed.
   */
  runChecks(change: CodeChange): Promise<readonly CheckResult[]>;
  /**
   * A file's text where the change will land: on the branch if it exists, otherwise
   * on what the branch will start from. `undefined` when there is no such file.
   * Without this, a change to `package.json` is dropped.
   */
  currentFile?(repository: string, branch: string, path: string): Promise<string | undefined>;
  /**
   * The dependencies the project may add, as `npm:name`. Empty, or left out, allows
   * none (FR-37).
   */
  dependencyAllowlist?(repository: string): Promise<readonly string[]>;
}

function refused(code: ExecWardError["code"], why: string): ExecWardError {
  return { code, message: `the change set was dropped and nothing was written: ${why}` };
}

/**
 * The check that must be among those that passed. A list where only an install or a
 * linter passed says nothing about the tests (review of the door for writes, finding F7).
 */
export const REQUIRED_CHECK = "tests";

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

/**
 * What one part of a file path may hold: letters, digits, dot, dash, underscore,
 * `@`, `+`, space, and round and square brackets. The brackets were added on
 * 2026-11-29 (the project owner's choice): web projects name route files
 * `[id]` and `(group)`, and without them no such project could be checked.
 * Nothing else is let in: no backslash, quote, `$`, `*`, `~` or anything
 * unprintable. A path is never put on a command line; it is still kept narrow.
 */
const PATH_PART = "[A-Za-z0-9._@+()\\[\\] -]+";
const PLAIN_PATH = new RegExp(`^${PATH_PART}(/${PATH_PART})*$`);

/**
 * True for a file path a script may write and a check may be handed: relative,
 * made of plain parts, with no part that is only dots (so no `.` or `..`) and
 * none that starts or ends with a space. The one rule for the gate and for the
 * runner (../checks/project-checks.ts).
 */
export function plainPath(path: unknown): path is string {
  // `__proto__` is refused as a part: set as a key on an ordinary object it names no file, so a
  // file of that name could be written without being among the files checked (review finding F4).
  return typeof path === "string" && path.length <= 400 && PLAIN_PATH.test(path) && !path.split("/").some((part) => /^\.+$/.test(part) || part.trim() !== part || part === "__proto__");
}

/** Path to text, every path plain: no `..`, no leading slash, no backslash, nothing unprintable. */
function filesNamed(files: unknown): files is Readonly<Record<string, string>> {
  if (typeof files !== "object" || files === null || Array.isArray(files)) return false;
  return Object.entries(files).every(([path, text]) => typeof text === "string" && plainPath(path));
}

/**
 * Files that decide what gets installed or what CI runs, and that are not read
 * here closely enough to be let through. Lock files are among them: one can
 * point an allowed name at any download. A change to any of these is refused.
 */
const NOT_WRITTEN = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmfile.cjs",
  "requirements.txt",
  "constraints.txt",
  "pyproject.toml",
  "pipfile",
  "pipfile.lock",
  "poetry.lock",
  "uv.lock",
  "setup.py",
  "setup.cfg",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "gemfile",
  "gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "packages.config",
  "dockerfile",
  "bunfig.toml",
  "deno.json",
  "deno.jsonc",
  "deno.lock",
  // Git settings that pull in other code or run it.
  ".gitmodules",
  ".gitattributes",
  // CI that is not GitHub's.
  ".gitlab-ci.yml",
  "jenkinsfile",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  ".travis.yml",
  "appveyor.yml",
  ".drone.yml",
]);
/** Folders a script may not write into: CI of several kinds, Git hooks, and package managers' own programs. */
const NOT_WRITTEN_FOLDERS = [".github", ".circleci", ".buildkite", ".gitlab", ".husky", ".yarn", ".devcontainer", ".git"];
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** Fields that send a dependency somewhere other than where its name says. */
const REDIRECTING_FIELDS = ["overrides", "resolutions", "pnpm", "bundleDependencies", "bundledDependencies", "workspaces", "packageManager", "publishConfig"] as const;
/** A version number with an optional `^` or `~`. Not a tag, a range of several parts, an address, a path or another package's name. */
const PLAIN_VERSION = /^[\^~]?\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

function notWritten(path: string): boolean {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);
  return NOT_WRITTEN.has(name) || /^requirements.*\.txt$/.test(name) || /\.(csproj|fsproj|vbproj)$/.test(name) || /^dockerfile\./.test(name) || lower.split("/").slice(0, -1).some((folder) => NOT_WRITTEN_FOLDERS.includes(folder));
}

/** A `package.json` as an object. A missing file is an empty one. `undefined` when the text is not one. */
function manifest(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function dependencyTable(value: unknown): Map<string, string> | undefined {
  if (value === undefined) return new Map();
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const table = new Map<string, string>();
  for (const [name, version] of Object.entries(value)) {
    if (typeof version !== "string") return undefined;
    table.set(name, version);
  }
  return table;
}

/**
 * What one change does to the project's dependencies. A string is why the
 * change is refused. Otherwise, the dependencies it adds or changes, as
 * `npm:name`: any at all and the set is held for the owner.
 */
async function dependencyChanges(change: CodeChange, gate: CodeWriteGate): Promise<string | readonly string[]> {
  const touched = new Set<string>();
  let allowed: ReadonlySet<string> | undefined;
  for (const [path, text] of Object.entries(change.files)) {
    if (notWritten(path)) return `"${path}" decides what is installed or what CI runs, and a script may not write it`;
    if (path.toLowerCase().slice(path.lastIndexOf("/") + 1) !== "package.json") continue;
    const next = manifest(text);
    if (next === undefined) return `the new "${path}" cannot be read`;
    if (!gate.currentFile) return "nothing here can tell which dependencies are new";
    let before: Record<string, unknown> | undefined;
    try {
      before = manifest(await gate.currentFile(change.repository, change.branch, path));
    } catch {
      before = undefined;
    }
    if (before === undefined) return `"${path}" as it stands cannot be read, so new dependencies cannot be told from old`;
    for (const field of REDIRECTING_FIELDS) {
      if (canonicalJson(next[field] ?? null) !== canonicalJson(before[field] ?? null)) return `"${field}" in "${path}" may not be changed by a script`;
    }
    // A name counts as already there only in the table it is in now.
    for (const field of DEPENDENCY_FIELDS) {
      const now = dependencyTable(next[field]);
      const was = dependencyTable(before[field]);
      if (now === undefined || was === undefined) return `"${field}" in "${path}" cannot be read`;
      for (const [name, version] of now) {
        if (was.get(name) === version) continue;
        if (!NPM_NAME.test(name) || name.length > MAX_NPM_NAME_CHARS) return `a dependency in "${path}" has a name that is not a plain package name`;
        if (!PLAIN_VERSION.test(version)) return `the dependency "${name}" must name a plain version number, not a tag, a range, an address or another package`;
        if (!was.has(name)) {
          if (allowed === undefined) {
            try {
              allowed = new Set((await gate.dependencyAllowlist?.(change.repository)) ?? []);
            } catch {
              return "the list of dependencies this project may add could not be read";
            }
          }
          if (!allowed.has(`npm:${name}`)) return `the dependency "${name}" is not on the list this project may add. Use what the project already has, or ask the owner to add it to the list`;
        }
        touched.add(`npm:${name}`);
      }
    }
  }
  return [...touched].sort();
}

/** The set's code writes, grouped by repository and branch, in the order the script made them. */
export function codeChanges(writes: readonly PlannedWrite[], rules: readonly CodeWriteRule[]): { readonly changes: CodeChange[]; readonly unplaced: PlannedWrite[] } {
  const byPath = new Map(rules.map((rule) => [rule.path, rule]));
  const changes = new Map<string, { repository: string; branch: string; writes: PlannedWrite[]; files: Record<string, string> }>();
  const unplaced: PlannedWrite[] = [];
  for (const write of writes) {
    const rule = byPath.get(write.path);
    if (rule === undefined) continue;
    let repository: string | undefined;
    let branch: string | undefined;
    let files: Readonly<Record<string, string>> | undefined;
    try {
      const args = JSON.parse(write.argsJson) as unknown;
      repository = rule.repository(args);
      branch = rule.branch(args);
      files = rule.files(args);
    } catch {
      repository = undefined;
    }
    if (!repositoryNamed(repository) || typeof branch !== "string" || !filesNamed(files)) {
      unplaced.push(write);
      continue;
    }
    // GitHub takes a repository's name in any mix of capitals, so one key for all of them.
    const key = `${repository.toLowerCase()}\n${branch}`;
    // No prototype: every path is an entry of its own, whatever it is called.
    const change = changes.get(key) ?? { repository, branch, writes: [], files: Object.create(null) as Record<string, string> };
    change.writes.push(write);
    // A later write to the same file replaces an earlier one.
    for (const [path, text] of Object.entries(files)) change.files[path] = text;
    changes.set(key, change);
  }
  return { changes: [...changes.values()], unplaced };
}

/**
 * What the tool's policy record said about writing code when the call was checked:
 * true, false, or `undefined` when it did not say or cannot be read.
 */
function writesCodeMark(write: PlannedWrite): boolean | undefined {
  try {
    const mark = (JSON.parse(write.policy) as { writesCode?: unknown } | null)?.writesCode;
    return typeof mark === "boolean" ? mark : undefined;
  } catch {
    return undefined;
  }
}

export interface CodeWriteVerdict {
  /** Why the set is dropped. */
  readonly problem?: ExecWardError;
  /** The dependencies the set adds or changes, as `npm:name`. Any at all and the set needs the owner's approval. */
  readonly newDependencies: readonly string[];
  /** True when the project's checks were run for this set, which can take minutes. */
  readonly checked?: true;
}

/**
 * Asks the gate about one change set. A set with no code write and no install
 * in it is not asked anything. With a code write and no gate, the set is
 * dropped: no gate, no code write. It never throws.
 */
export async function checkCodeWrites(writes: readonly PlannedWrite[], gate: CodeWriteGate | undefined, rules: readonly CodeWriteRule[] = gate?.rules ?? CODE_WRITE_RULES): Promise<CodeWriteVerdict> {
  const stop = (code: ExecWardError["code"], why: string): CodeWriteVerdict => ({ problem: refused(code, why), newDependencies: [] });
  // FR-37: scripts never install packages.
  const installs = new Set(gate?.installPaths ?? PACKAGE_INSTALL_PATHS);
  const install = writes.find((write) => installs.has(write.path));
  if (install) return stop("policy_denied", `write ${install.index}, to "${install.path}", installs packages, and a script never installs a package`);

  // Every write must come from a tool whose policy record says whether it writes code
  // (contract 1.9.0). A record that does not say is refused, so a tool nobody thought
  // about cannot slip past this gate by being left off the list of rules.
  const ruled = new Set(rules.map((rule) => rule.path));
  for (const write of writes) {
    const mark = writesCodeMark(write);
    if (mark === undefined) return stop("policy_denied", `write ${write.index}, to "${write.path}": the tool's policy record does not say whether it writes code, so it cannot be sent`);
    if (mark && !ruled.has(write.path)) return stop("policy_denied", `write ${write.index}, to "${write.path}": the tool writes code, and there is no rule here for checking what it writes`);
  }

  const { changes, unplaced } = codeChanges(writes, rules);
  if (changes.length === 0 && unplaced.length === 0) return { newDependencies: [] };
  const first = unplaced[0];
  if (first) return stop("policy_denied", `write ${first.index}, to "${first.path}", changes code but does not say plainly which repository, branch and files`);
  if (gate === undefined) return stop("policy_denied", "it changes code, and nothing here can run the project's tests first");
  // Each write is sent as it is, in order, so an earlier one would reach the branch before a
  // later one put it right. Only the last state is checked, so only one state is allowed.
  const several = changes.find((change) => change.writes.length > 1);
  if (several) return stop("policy_denied", `it writes to branch "${several.branch}" more than once. Put every file for one branch in one write, so that what is checked is what is written`);

  for (const change of changes) {
    let defaultBranch: string;
    try {
      defaultBranch = await gate.defaultBranch(change.repository);
    } catch {
      return stop("policy_denied", "the repository's default branch could not be read, so no branch can be told from it");
    }
    if (typeof defaultBranch !== "string" || defaultBranch === "") return stop("policy_denied", "the repository's default branch could not be read, so no branch can be told from it");
    const problem = branchProblem(change.branch, defaultBranch);
    if (problem) return stop("policy_denied", problem);
  }
  // Dependencies next: cheap, and a set that could never be sent runs nothing.
  const newDependencies = new Set<string>();
  for (const change of changes) {
    let found: string | readonly string[];
    try {
      found = await dependencyChanges(change, gate);
    } catch {
      found = "its dependencies could not be checked";
    }
    if (typeof found === "string") return stop("policy_denied", found);
    for (const name of found) newDependencies.add(name);
  }
  for (const change of changes) {
    let results: readonly CheckResult[];
    try {
      results = await gate.runChecks(change);
    } catch {
      // The runner's own words are not passed on.
      return stop("upstream_error", "the project's tests and linters could not be run");
    }
    if (!Array.isArray(results) || results.length === 0 || results.length > 50) return stop("upstream_error", "the project's tests and linters could not be run");
    // Each place in the list is looked at by its number: `filter` passes over a place with
    // nothing in it, and a result that is not an object would throw (review of the door for
    // writes, finding F7, 2026-11-29).
    const failed: string[] = [];
    let testsPassed = false;
    for (let at = 0; at < results.length; at += 1) {
      const result: unknown = Object.hasOwn(results, at) ? results[at] : undefined;
      if (typeof result !== "object" || result === null) return stop("upstream_error", "the project's tests and linters could not be run");
      const { name, passed } = result as { name?: unknown; passed?: unknown };
      if (passed !== true) failed.push((typeof name === "string" ? name : "a check").replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 40));
      else if (name === REQUIRED_CHECK) testsPassed = true;
    }
    if (failed.length > 0) {
      // Retryable: the model can change the code and ask again.
      return stop("assertion_failed", `the change to branch "${change.branch}" did not pass the project's checks (${failed.slice(0, 5).join(", ")}). Nothing reached the branch`);
    }
    // Everything that ran passed, but the tests were not among it.
    if (!testsPassed) return stop("upstream_error", "the project's tests were not among the checks that ran");
  }
  // The checks can take minutes. A name taken off the project's list in that time must not be
  // let through on the strength of the list as it was, so a set that adds a dependency has its
  // dependencies asked about again (review finding F1 of the second pass, 2026-11-29).
  if (newDependencies.size > 0) {
    for (const change of changes) {
      let found: string | readonly string[];
      try {
        found = await dependencyChanges(change, gate);
      } catch {
        found = "its dependencies could not be checked";
      }
      if (typeof found === "string") return stop("policy_denied", found);
    }
  }
  return { newDependencies: [...newDependencies].sort(), checked: true };
}

/** Only the reason a set is dropped, for callers that need no more. */
export async function codeWriteProblem(writes: readonly PlannedWrite[], gate: CodeWriteGate | undefined, rules?: readonly CodeWriteRule[]): Promise<ExecWardError | undefined> {
  return (await checkCodeWrites(writes, gate, rules)).problem;
}
