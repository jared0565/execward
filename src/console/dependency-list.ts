/**
 * Keeping the list of dependencies a project may add, from the owner's console
 * (task 3.2.2, FR-37).
 *
 * The code-write gate lets a change add a dependency only if its name is on the
 * project's list (src/broker/code-writes.ts). This file writes that list down,
 * for the signed-in owner, with a reason, and puts the change in the audit log.
 * It also hands the gate a project's list.
 */
import type { AuditLog } from "../audit/log";
import { dependencyList, DependencyListError } from "../broker/dependency-list";
import type { ProjectRecord } from "../broker/exposure";
import { ConsoleChangeError, requireOwner, type Principal } from "./console";

export interface DependencyListStore {
  get(project: string): Promise<ProjectRecord | undefined>;
  /**
   * Writes the whole list in place of `expected`; an empty one clears it. `false`, with nothing
   * changed, when the project has no record or its list is no longer `expected`.
   */
  setDependencyAllowlist(project: string, names: readonly string[], expected: readonly string[]): Promise<boolean>;
}

export interface DependencyListDeps {
  readonly store: DependencyListStore;
  readonly audit: AuditLog;
  readonly now: () => number;
  readonly twoFactorMaxAgeMs?: number;
}

export interface DependencyLists {
  /** Replaces a project's list with `names`. An empty list allows nothing. */
  set(principal: Principal, project: string, names: readonly string[], reason: string): Promise<ProjectRecord>;
}

// The write is made only if the list is still the one the change was worked out from. Otherwise a
// request built on an older list could put back a name that was taken off in between, with the
// log showing nothing added (review finding F12, 2026-11-29).
const GONE = "nothing was changed: the project has no record here, or its list was changed by another request while this one was being made. Reload the page and try again";

export function dependencyLists(deps: DependencyListDeps): DependencyLists {
  return {
    async set(principal, project, names, reason) {
      requireOwner(principal, deps.now(), deps.twoFactorMaxAgeMs);
      const why = reason.trim().slice(0, 500);
      if (why === "") throw new ConsoleChangeError("a reason is required: say why these packages may be added");
      let list: readonly string[];
      try {
        list = dependencyList(names);
      } catch (error) {
        throw new ConsoleChangeError(error instanceof DependencyListError ? error.message : "that is not a list of package names");
      }
      const before = await deps.store.get(project);
      // The name is the owner's own typing. It is not repeated, in case it was typed into the wrong field.
      if (before === undefined) throw new ConsoleChangeError("that project has no record here, so nothing was changed. Use the project's exact name");
      const was = before.dependencyAllowlist ?? [];
      const added = list.filter((name) => !was.includes(name));
      const removed = was.filter((name) => !list.includes(name));
      // Nothing to change: no write, no log entry.
      if (added.length === 0 && removed.length === 0) return before;
      const after: ProjectRecord = {
        project: before.project,
        dataClass: before.dataClass,
        ...(before.clientChoice === undefined ? {} : { clientChoice: before.clientChoice }),
        ...(list.length === 0 ? {} : { dependencyAllowlist: list }),
      };
      const record = (): Promise<unknown> =>
        deps.audit.record({
          kind: "console_change",
          runId: "none",
          project,
          body: { action: "set_dependency_list", by: principal.id, reason: why, added, removed },
        });
      if (added.length > 0) {
        // Allowing more: on record first, and not done at all if it cannot be recorded.
        // Otherwise a package could become addable with nothing to show who allowed it.
        try {
          await record();
        } catch {
          throw new ConsoleChangeError("nothing was changed: the audit log could not be written, and a package is not allowed without a record");
        }
        if (!(await deps.store.setDependencyAllowlist(project, list, was))) throw new ConsoleChangeError(GONE);
        return after;
      }
      if (!(await deps.store.setDependencyAllowlist(project, list, was))) throw new ConsoleChangeError(GONE);
      try {
        await record();
      } catch {
        // A shorter list stands: taking a package off must take effect even when the log does not. It is reported.
        throw new ConsoleChangeError("the list was shortened but the change could not be written to the audit log");
      }
      return after;
    },
  };
}

/**
 * The gate's `dependencyAllowlist` for one project's run. The repository named in a
 * write is not asked about: the list belongs to the project the run is for. A project
 * with no record, or no list, may add nothing. A store that fails is passed on as a
 * failure, which the gate reports as a list that could not be read.
 */
export function projectDependencyAllowlist(store: Pick<DependencyListStore, "get">, project: string): () => Promise<readonly string[]> {
  return async () => (await store.get(project))?.dependencyAllowlist ?? [];
}
