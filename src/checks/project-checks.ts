/**
 * Running a project's own tests and linter on a change (task 3.2.1, FR-37).
 *
 * This is the part of the code-write gate that a Worker cannot do itself: it
 * needs somewhere with a file system and a process. That place is handed in as
 * a `CheckContainer`. This file decides what is run there and what counts as a
 * pass; it knows nothing about Cloudflare.
 *
 * First slice, on purpose narrow:
 *  - The container has no Internet access, so nothing can be installed. A
 *    project that declares any dependency is reported as not passed.
 *  - Only a Node project is understood: a `package.json` with a `test` script.
 *  - Nothing a check prints is passed on. Only its name and pass or fail.
 */
import type { CheckResult } from "../broker/code-writes";

export interface ExecResult {
  readonly exitCode: number;
}

/** Somewhere a command can be run. A non-zero exit is an answer, not an error. */
export interface CheckContainer {
  exec(argv: readonly string[], options?: { readonly cwd?: string; readonly stdin?: string; readonly env?: Readonly<Record<string, string>> }): Promise<ExecResult>;
}

/** Where the project is put inside the container. */
export const WORKSPACE = "/workspace";
export const MAX_PROJECT_FILES = 2000;
export const MAX_PROJECT_BYTES = 5 * 1024 * 1024;
/** How long one check may run. `timeout` kills it after this. */
export const DEFAULT_STEP_SECONDS = 120;
const MAX_STEP_SECONDS = 600;

const PLAIN_PATH = /^[A-Za-z0-9._@+ -]+(\/[A-Za-z0-9._@+ -]+)*$/;

/** True when every path is plain and the whole is within the size limits. */
export function projectFilesOk(files: unknown): files is Readonly<Record<string, string>> {
  if (typeof files !== "object" || files === null || Array.isArray(files)) return false;
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_PROJECT_FILES) return false;
  let bytes = 0;
  for (const [path, text] of entries) {
    if (typeof text !== "string" || path.length > 400 || !PLAIN_PATH.test(path)) return false;
    if (path.split("/").some((part) => /^\.+$/.test(part) || part.trim() !== part)) return false;
    bytes += text.length;
    if (bytes > MAX_PROJECT_BYTES) return false;
  }
  return true;
}

/**
 * Run inside the container with the files as JSON on standard input. It checks
 * each path again where the files are written: this file's check is not the
 * only one between a path and the disk.
 */
export const WRITE_FILES_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const root = path.resolve(process.argv[1]);",
  'let text = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { text += chunk; });',
  'process.stdin.on("end", () => {',
  "  const files = JSON.parse(text);",
  "  for (const [name, body] of Object.entries(files)) {",
  "    const target = path.resolve(root, name);",
  '    if (!target.startsWith(root + path.sep) || typeof body !== "string") process.exit(3);',
  "    fs.mkdirSync(path.dirname(target), { recursive: true });",
  "    fs.writeFileSync(target, body);",
  "  }",
  "});",
].join("\n");

function scripts(manifest: unknown): Record<string, unknown> {
  const value = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>).scripts : undefined;
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function declaresDependencies(manifest: Record<string, unknown>): boolean {
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"].some((field) => {
    const value = manifest[field];
    if (value === undefined || value === null) return false;
    return typeof value !== "object" || Object.keys(value).length > 0;
  });
}

/**
 * Puts `files` (the whole project as it would stand after the change) in the
 * container and runs its `test` script, and its `lint` script if it has one.
 * It always reports at least one check, reports a check that could not be run
 * as not passed, stops at the first check that does not pass, and never throws.
 */
export async function runProjectChecks(container: CheckContainer, files: unknown, options: { readonly stepSeconds?: number } = {}): Promise<readonly CheckResult[]> {
  const failed = (name: string): readonly CheckResult[] => [{ name, passed: false }];
  if (!projectFilesOk(files)) return failed("setup");
  let manifest: unknown;
  try {
    manifest = JSON.parse(files["package.json"] ?? "");
  } catch {
    return failed("setup");
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return failed("setup");
  // Nothing can be installed here, so a project that needs anything installed cannot be checked.
  if (declaresDependencies(manifest as Record<string, unknown>)) return failed("install");
  const declared = scripts(manifest);
  if (typeof declared.test !== "string" || declared.test.trim() === "") return failed("tests");

  const seconds = String(Math.min(MAX_STEP_SECONDS, Math.max(1, Math.floor(options.stepSeconds ?? DEFAULT_STEP_SECONDS))));
  const env = { CI: "true", HOME: "/tmp", NO_COLOR: "1", npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false", npm_config_offline: "true" };
  const exit = async (argv: readonly string[], more: { readonly cwd?: string; readonly stdin?: string } = {}): Promise<number> => {
    try {
      const result = await container.exec(argv, { ...more, env });
      return typeof result.exitCode === "number" ? result.exitCode : 1;
    } catch {
      return 1;
    }
  };

  if ((await exit(["node", "-e", WRITE_FILES_SCRIPT, WORKSPACE], { stdin: JSON.stringify(files) })) !== 0) return failed("setup");

  const results: CheckResult[] = [];
  // The linter first: it is the quicker of the two.
  const steps: (readonly [name: string, script: string])[] = [...(typeof declared.lint === "string" && declared.lint.trim() !== "" ? ([["lint", "lint"]] as const) : []), ["tests", "test"]];
  for (const [name, script] of steps) {
    // `timeout` ends a check that hangs; it then exits with 124, which is not a pass.
    const passed = (await exit(["timeout", "--kill-after=5", seconds, "npm", "run", "--silent", script], { cwd: WORKSPACE })) === 0;
    results.push({ name, passed });
    if (!passed) break;
  }
  return results;
}
