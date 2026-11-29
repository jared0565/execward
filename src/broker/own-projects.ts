/**
 * Which projects' runs may write (task 3.1.3), and what each may write to.
 *
 * The project owner's decision of 2026-11-29 (docs/decisions/G.10-own-review.md):
 * writes may be turned on for the owner's own projects only, on the strength of
 * the project's own review. A project holding a client's data waits for the paid
 * review (task G.10), whoever runs it.
 *
 * So this is a short list in the source, and not a setting: adding a project to
 * it is a change someone makes on purpose, in a pull request, and can be seen.
 * A project that is not named here records no writes: a script that calls a
 * tool that writes is refused, as it always was.
 *
 * Each project also names what its writes may change (condition 1 of
 * docs/reviews/3.1.3-wiring-review.md). Being on the list says whose runs may
 * write; the grant says where. A repository is named by GitHub's own number for
 * it, which stays the same when the repository is renamed or moved, and never by
 * `owner/name`, which does not.
 */
import type { WriteGrant } from "./write-door";

export const OWNER_GRANTS: Readonly<Record<string, WriteGrant>> = {
  // The ExecWard repository itself.
  execward: { targets: ["github:repository:1467671311"] },
};

export const OWNER_PROJECTS: readonly string[] = Object.keys(OWNER_GRANTS);

/** True only for a project named in `OWNER_PROJECTS`, by its exact name. */
export function ownerProject(project: unknown, list: readonly string[] = OWNER_PROJECTS): boolean {
  return typeof project === "string" && list.includes(project);
}

/** What a project's runs may write to, or `undefined` for a project that is not named. */
export function ownerGrant(project: unknown, grants: Readonly<Record<string, WriteGrant>> = OWNER_GRANTS): WriteGrant | undefined {
  return typeof project === "string" && Object.hasOwn(grants, project) ? grants[project] : undefined;
}
