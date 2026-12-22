/**
 * Reads the options of a command that changes production's database, or that decides
 * whether something may go ahead, and accepts nothing it does not understand (tasks G.25
 * and G.26).
 *
 * The first kind work on production when no database is named. They used to look each
 * option up by its word and pass over the rest, so `--database=test`, `--databse test` and
 * a `--database` with nothing after it all meant production. `--reason --yes` took
 * `--yes` as the reason and as the go-ahead. In the second kind a misspelt option meant
 * that the check it asks for was not made, and the command passed.
 *
 * The emergency stop does not use this. It must not be refused for a misspelt word, and
 * stopping production by mistake is the safe mistake.
 */
import { parseArgs } from "node:util";

/** The command was not understood, so nothing was started. */
export class BadCommand extends Error {
  override readonly name = "BadCommand";
}

export interface CommandOptions<Value extends string, Flag extends string> {
  value(name: Value): string | undefined;
  flag(name: Flag): boolean;
}

/** `values` are the options that take a value, `flags` those that take none; both without their dashes. */
export function commandOptions<Value extends string, Flag extends string>(args: readonly string[], known: { readonly values: readonly Value[]; readonly flags: readonly Flag[] }): CommandOptions<Value, Flag> {
  const options = Object.fromEntries([
    ...known.values.map((name) => [name, { type: "string" as const, multiple: true as const }]),
    ...known.flags.map((name) => [name, { type: "boolean" as const, multiple: true as const }]),
  ]);
  const given = new Map<string, readonly (string | boolean | undefined)[]>();
  try {
    // Strict: an unknown option, a word that belongs to no option, and an option whose
    // value is missing or looks like another option are all refused.
    const { values } = parseArgs({ args: [...args], options, strict: true, allowPositionals: false });
    for (const [name, all] of Object.entries(values)) given.set(name, Array.isArray(all) ? all : [all]);
  } catch (error) {
    throw new BadCommand((error instanceof Error ? error.message : String(error)).split("\n")[0]);
  }
  for (const [name, all] of given) {
    if (all.length > 1) throw new BadCommand(`--${name} was given ${all.length} times`);
    if (all[0] === "") throw new BadCommand(`--${name} was given no value`);
  }
  return {
    value: (name) => given.get(name)?.[0] as string | undefined,
    flag: (name) => given.get(name)?.[0] === true,
  };
}

/** The database a command works on: production's, unless another is named. */
export function databaseNamed(name: string | undefined): string {
  if (name === undefined) return "execward";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new BadCommand("the database name is not valid");
  return name;
}
