/**
 * Which projects' runs may write (task 3.1.3).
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
 */
export const OWNER_PROJECTS: readonly string[] = ["execward"];

/** True only for a project named in `OWNER_PROJECTS`, by its exact name. */
export function ownerProject(project: unknown, list: readonly string[] = OWNER_PROJECTS): boolean {
  return typeof project === "string" && list.includes(project);
}
