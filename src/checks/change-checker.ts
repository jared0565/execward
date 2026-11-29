/**
 * Joins the code-write gate to a check runner (task 3.2.1, FR-37).
 *
 * The gate hands over one change: the files a script wants to write to one
 * branch. A runner wants a whole project. This puts the two together: it reads
 * the project as it stands, lays the change over it, and runs the checks on
 * the result.
 *
 * Both ends are handed in, so this file knows nothing about GitHub or
 * Cloudflare.
 */
import type { CheckResult, CodeChange } from "../broker/code-writes";
import { projectFilesOk } from "./project-checks";

export interface ChangeCheckerDeps {
  /**
   * The project's files where the change will land: on the branch if it
   * exists, otherwise on what the branch will start from. Path to text.
   */
  baseFiles(repository: string, branch: string): Promise<Readonly<Record<string, string>>>;
  /** Runs the project's checks on a whole project. */
  run(files: Readonly<Record<string, string>>): Promise<readonly CheckResult[]>;
}

/**
 * The gate's `runChecks`. A project that cannot be read, or a runner that
 * fails, is reported as a check that did not pass. It never throws.
 */
export function changeChecker(deps: ChangeCheckerDeps): (change: CodeChange) => Promise<readonly CheckResult[]> {
  return async (change) => {
    const failed: readonly CheckResult[] = [{ name: "setup", passed: false }];
    let base: unknown;
    try {
      base = await deps.baseFiles(change.repository, change.branch);
    } catch {
      return failed;
    }
    // An empty project is allowed here: the change may be its first files.
    if (typeof base !== "object" || base === null || Array.isArray(base)) return failed;
    if (Object.keys(base).length > 0 && !projectFilesOk(base)) return failed;
    // The change's files replace the project's. A change cannot take a file away:
    // the tools it comes from only say what to write.
    const project = { ...(base as Record<string, string>), ...change.files };
    if (!projectFilesOk(project)) return failed;
    try {
      const results = await deps.run(project);
      return Array.isArray(results) && results.length > 0 ? results : failed;
    } catch {
      return failed;
    }
  };
}
