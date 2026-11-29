/**
 * The dependencies a project may add (task 3.2.2, FR-37).
 *
 * A change to code may add a dependency only if its name is on the project's
 * list (./code-writes.ts). This file says what a list is: names written
 * `npm:name`, plain package names only. The list is of names, not versions.
 *
 * A list that is empty, missing or cannot be read allows nothing.
 */

/** A package name as npm writes it, with an optional scope. */
export const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
/** npm's own limit on a name's length. */
export const MAX_NPM_NAME_CHARS = 214;
/** The most names one project's list may hold. */
export const MAX_LISTED_DEPENDENCIES = 200;
const PREFIX = "npm:";

export class DependencyListError extends Error {
  override readonly name = "DependencyListError";
}

/** `npm:name` for a plain package name, written with or without the `npm:` in front. `undefined` for anything else. */
export function listedName(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const name = text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text;
  return NPM_NAME.test(name) && name.length <= MAX_NPM_NAME_CHARS ? `${PREFIX}${name}` : undefined;
}

/**
 * A list as it is kept: every name as `npm:name`, each once, in order. Throws
 * `DependencyListError` for anything that is not a list of plain package
 * names. Call it wherever a list is written.
 */
export function dependencyList(names: unknown): readonly string[] {
  if (!Array.isArray(names)) throw new DependencyListError("the list of dependencies must be a list of package names");
  const kept = new Set<string>();
  for (const entry of names) {
    const name = listedName(entry);
    // The entry is not repeated: it is whatever was typed, and may not be a name at all.
    if (name === undefined) throw new DependencyListError("the list holds something that is not a plain package name. Write names like zod or @scope/name");
    kept.add(name);
  }
  if (kept.size > MAX_LISTED_DEPENDENCIES) throw new DependencyListError(`the list may hold at most ${MAX_LISTED_DEPENDENCIES} names`);
  return [...kept].sort();
}

/** A list as typed by a person: names separated by spaces, commas or new lines. */
export function typedDependencyList(text: string): readonly string[] {
  return dependencyList(text.split(/[\s,]+/).filter((part) => part !== ""));
}

/**
 * A list read back from storage. Stored text that is missing, or is not a
 * list this file would have written, is an empty list: it allows nothing.
 */
export function storedDependencyList(text: unknown): readonly string[] {
  if (typeof text !== "string" || text === "") return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = dependencyList(parsed);
    // Exactly what would have been written: nothing rewritten on the way in.
    return Array.isArray(parsed) && parsed.length === list.length && parsed.every((entry, index) => entry === list[index]) ? list : [];
  } catch {
    return [];
  }
}
