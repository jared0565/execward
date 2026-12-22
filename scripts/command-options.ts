/**
 * Reads the options of a command that changes production's database, that decides
 * whether something may go ahead, or that can call a paid model, and accepts nothing it
 * does not understand (tasks G.25, G.26 and G.27).
 *
 * The first kind work on production when no database is named. They used to look each
 * option up by its word and pass over the rest, so `--database=test`, `--databse test` and
 * a `--database` with nothing after it all meant production. `--reason --yes` took
 * `--yes` as the reason and as the go-ahead. In the second kind a misspelt option meant
 * that the check it asks for was not made, and the command passed. In the third a misspelt
 * `--dry-run` was a paid run, and `--cap=0.25` was not a cap of 25 cents.
 *
 * The emergency stop does not use this. It must not be refused for a misspelt word, and
 * stopping production by mistake is the safe mistake.
 */
import { parseArgs } from "node:util";

/** The command was not understood, so nothing was started. */
export class BadCommand extends Error {
  override readonly name = "BadCommand";
}

export interface CommandOptions<Value extends string, Flag extends string, List extends string = never> {
  value(name: Value): string | undefined;
  /** Every value of an option that may be given more than once, in order. */
  list(name: List): readonly string[];
  flag(name: Flag): boolean;
}

export interface KnownOptions<Value extends string, Flag extends string, List extends string = never> {
  /** Options that take a value, and are given once. Every name here is without its dashes. */
  readonly values: readonly Value[];
  /** Options that take a value, and may be given more than once. */
  readonly lists?: readonly List[];
  /** Options that take no value. */
  readonly flags: readonly Flag[];
}

export function commandOptions<Value extends string, Flag extends string, List extends string = never>(args: readonly string[], known: KnownOptions<Value, Flag, List>): CommandOptions<Value, Flag, List> {
  const lists: readonly string[] = known.lists ?? [];
  const options = Object.fromEntries([
    ...[...known.values, ...lists].map((name) => [name, { type: "string" as const, multiple: true as const }]),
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
    if (all.length > 1 && !lists.includes(name)) throw new BadCommand(`--${name} was given ${all.length} times`);
    if (all.includes("")) throw new BadCommand(`--${name} was given no value`);
  }
  return {
    value: (name) => given.get(name)?.[0] as string | undefined,
    list: (name) => (given.get(name) ?? []) as readonly string[],
    flag: (name) => given.get(name)?.[0] === true,
  };
}

/** The same, for a script that can call a paid model: what is not understood stops it before anything is sent. */
export function paidCommandOptions<Value extends string, Flag extends string, List extends string = never>(args: readonly string[], known: KnownOptions<Value, Flag, List>): CommandOptions<Value, Flag, List> {
  try {
    return commandOptions(args, known);
  } catch (error) {
    if (!(error instanceof BadCommand)) throw error;
    throw new Error(`Cannot start: ${error.message}. Nothing was sent.`, { cause: error });
  }
}

/** The database a command works on: production's, unless another is named. */
export function databaseNamed(name: string | undefined): string {
  if (name === undefined) return "execward";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new BadCommand("the database name is not valid");
  return name;
}
