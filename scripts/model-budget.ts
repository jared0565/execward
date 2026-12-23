/**
 * The monthly budget for model spend during development, and the ledger it is counted
 * in (task G.22).
 *
 * The project owner set the budget on 2026-12-20: $5 a month, for reviews of our own
 * code by another model, evaluations and measurements. The reviewer on production is
 * not counted here: it keeps its own caps in code (`VERIFICATION_BUDGET` in
 * src/limits.ts).
 *
 * Until this file, each paid script capped one run and the owner was asked before each
 * run, but nothing added the runs up over a month.
 *
 * A script that can make a paid model call does three things:
 *   1. `checkModelBudget(cap)` before anything else. It refuses a run whose cap could
 *      take the month past the budget, and writes nothing;
 *   2. `startModelSpend(run)` just before the first paid call. The run is entered in the
 *      ledger at its whole cap, so a run that is cut short is still counted;
 *   3. `.settle(spent)` when the run has reported. What it spent takes the cap's place.
 *
 * A run that ends before step 3 stays in the ledger at its whole cap, which is the most
 * it was allowed to spend. A person corrects it from the run's own output.
 *
 * This does not replace asking the owner before each paid run
 * (docs/governance/spend-log.md). It is the sum that the asking did not have.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** US dollars a month. The project owner's figure, 2026-12-20. It is the owner's to change. */
export const MODEL_BUDGET_USD_A_MONTH = 5;

/** The ledger, from the repository's root. */
export const LEDGER_FILE = "docs/governance/model-spend.json";

/**
 * Names another ledger to read and write. The tests use it, so that they never write the
 * repository's. It is refused when a model key is set: see `ledgerHere`.
 */
export const LEDGER_VARIABLE = "EXECWARD_MODEL_LEDGER";

/** The keys the paid scripts use. With none of them set, no script can make a paid call. */
export const MODEL_KEYS: readonly string[] = ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "EXECWARD_WORKERS_AI_TOKEN"];

export interface ModelCall {
  /** When the run was entered, in UTC. */
  readonly at: string;
  /** What was run, and with which options. */
  readonly what: string;
  /** The service that sends the bill. */
  readonly billedBy: string;
  /** The most the run was allowed to spend, in US dollars. */
  readonly capUsd: number;
  /** What the run spent, once `settled`. Until then, its cap. */
  readonly usd: number;
  /** False for a run that was entered and has not reported what it spent. */
  readonly settled: boolean;
  /** Where the run's result is: a file, a pull request, a row of the spend log. */
  readonly evidence?: string;
}

export interface ModelLedger {
  readonly about: string;
  readonly calls: readonly ModelCall[];
}

export type Room = { readonly ok: true; readonly spentUsd: number; readonly leftUsd: number } | { readonly ok: false; readonly message: string };

// Money is added up in millionths of a dollar, so that forty-nine runs of ten cents come to $4.90 and not a hair under.
const micros = (usd: number): number => Math.round(usd * 1_000_000);
const dollars = (millionths: number): string => `$${(millionths / 1_000_000).toFixed(millionths % 10_000 === 0 ? 2 : 4)}`;
const monthOf = (now: Date): string => now.toISOString().slice(0, 7);

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** What is wrong with a ledger, in words. Nothing, when it is whole. */
export function ledgerProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return ["the ledger is not an object"];
  const calls = (value as { calls?: unknown }).calls;
  if (!Array.isArray(calls)) return ["the ledger has no list of calls"];
  const problems: string[] = [];
  calls.forEach((entry: unknown, index) => {
    const name = `call ${index + 1}`;
    if (typeof entry !== "object" || entry === null) {
      problems.push(`${name}: is not an object`);
      return;
    }
    const call = entry as Record<string, unknown>;
    if (typeof call.at !== "string" || !UTC_TIME.test(call.at) || Number.isNaN(Date.parse(call.at))) problems.push(`${name}: \`at\` is not a date and time in UTC`);
    if (typeof call.what !== "string" || call.what.trim() === "") problems.push(`${name}: \`what\` is empty`);
    if (typeof call.billedBy !== "string" || call.billedBy.trim() === "") problems.push(`${name}: \`billedBy\` is empty`);
    if (typeof call.capUsd !== "number" || !Number.isFinite(call.capUsd) || call.capUsd <= 0) problems.push(`${name}: \`capUsd\` is not an amount above 0`);
    if (typeof call.usd !== "number" || !Number.isFinite(call.usd) || call.usd < 0) problems.push(`${name}: \`usd\` is not an amount of 0 or more`);
    if (typeof call.settled !== "boolean") problems.push(`${name}: \`settled\` is not true or false`);
    if (call.evidence !== undefined && typeof call.evidence !== "string") problems.push(`${name}: \`evidence\` is not text`);
  });
  return problems;
}

/** Reads a ledger, or throws. A ledger that is missing or not whole is never read as an empty one. */
export function readLedger(path: string): ModelLedger {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`The model ledger ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const problems = ledgerProblems(value);
  if (problems.length > 0) throw new Error(`The model ledger ${path} is not whole: ${problems.join("; ")}`);
  return value as ModelLedger;
}

/** How long a run waits for another that is writing the ledger. A write takes a few milliseconds. */
const LOCK_WAIT_MS = 10_000;

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code);
/** Windows answers these for a moment while another process has the file open, or is removing it. */
const BUSY = ["EPERM", "EBUSY", "EACCES"];

/** Tries `work` until it succeeds, fails for a reason not in `reasons`, or `waitMs` is over. Waits without giving up the thread. */
function patiently<T>(work: () => T, reasons: readonly string[], waitMs: number): T {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      return work();
    } catch (error) {
      if (!reasons.includes(codeOf(error)) || Date.now() >= until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/**
 * Does one reading and writing of the ledger with no other run doing the same: two runs
 * that both read it before either wrote would lose one of the two entries.
 *
 * The lock is a file beside the ledger that only one process can make. It is held for the
 * write alone, never for the run. A run that finds it waits, and then refuses. It never
 * removes a lock it did not make: a lock left by a run that was cut off is for a person.
 */
function alone<T>(path: string, waitMs: number, work: () => T): T {
  const lock = `${path}.lock`;
  try {
    patiently(() => writeFileSync(lock, `process ${process.pid}, ${new Date().toISOString()}\n`, { flag: "wx" }), ["EEXIST", ...BUSY], waitMs);
  } catch (error) {
    if (codeOf(error) !== "EEXIST" && !BUSY.includes(codeOf(error))) throw error;
    throw new Error(`The model ledger ${path} is being written by another run, and stayed so for ${waitMs / 1000} s. If no other run is going, remove ${lock} and try again.`, { cause: error });
  }
  try {
    return work();
  } finally {
    patiently(() => rmSync(lock, { force: true }), BUSY, LOCK_WAIT_MS);
  }
}

// Written beside the ledger and then moved over it, so that a run cut off while writing does not leave half a ledger.
// The name cannot be guessed and must be new, so nothing that was put there first is written to.
function writeLedger(path: string, ledger: ModelLedger): void {
  const beside = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(beside, `${JSON.stringify(ledger, null, 2)}\n`, { flag: "wx" });
    patiently(() => renameSync(beside, path), BUSY, LOCK_WAIT_MS);
  } finally {
    rmSync(beside, { force: true });
  }
}

function spentMillionths(ledger: ModelLedger, now: Date): number {
  const month = monthOf(now);
  return ledger.calls
    .filter((call) => call.at.startsWith(month))
    .reduce((total, call) => total + micros(call.settled ? call.usd : Math.max(call.usd, call.capUsd)), 0);
}

/** US dollars on record for the month `now` is in, by UTC. A run that has not reported counts at its whole cap. */
export function spentInMonth(ledger: ModelLedger, now: Date): number {
  return spentMillionths(ledger, now) / 1_000_000;
}

/** Whether a run with this cap fits in what the month has left. */
export function roomFor(ledger: ModelLedger, now: Date, capUsd: number): Room {
  if (!Number.isFinite(capUsd) || capUsd <= 0) return { ok: false, message: "Cannot start: a run needs a cap in US dollars above 0." };
  const budget = micros(MODEL_BUDGET_USD_A_MONTH);
  const spent = spentMillionths(ledger, now);
  const cap = micros(capUsd);
  if (spent + cap > budget) {
    return {
      ok: false,
      message:
        `Cannot start: model spend on record for ${monthOf(now)} is ${dollars(spent)} of the ${dollars(budget)} a month the project owner set, ` +
        `and this run could spend up to ${dollars(cap)} more. ${dollars(Math.max(budget - spent, 0))} is left. Nothing was sent. ` +
        `The ledger is ${LEDGER_FILE}; the budget is the owner's to change.`,
    };
  }
  return { ok: true, spentUsd: spent / 1_000_000, leftUsd: (budget - spent) / 1_000_000 };
}

/** Enters a run in the ledger at its whole cap, or throws when the month has no room for it. */
export function reserve(path: string, run: Pick<ModelCall, "what" | "billedBy" | "capUsd">, now: Date, waitMs = LOCK_WAIT_MS): ModelCall {
  return alone(path, waitMs, () => {
    const ledger = readLedger(path);
    const room = roomFor(ledger, now, run.capUsd);
    if (!room.ok) throw new Error(room.message);
    // A run is found again by its time, so two entered in the same instant are set one millisecond apart.
    let at = now.getTime();
    while (ledger.calls.some((call) => Date.parse(call.at) === at)) at += 1;
    const entry: ModelCall = { at: new Date(at).toISOString(), what: run.what, billedBy: run.billedBy, capUsd: run.capUsd, usd: run.capUsd, settled: false };
    writeLedger(path, { ...ledger, calls: [...ledger.calls, entry] });
    return entry;
  });
}

/** Puts what a run spent in place of its cap. The amount is entered as it was, also when it is more than the cap. */
export function settle(path: string, reserved: ModelCall, usd: number, evidence?: string, waitMs = LOCK_WAIT_MS): void {
  if (!Number.isFinite(usd) || usd < 0) throw new Error("what a run spent is an amount of 0 or more");
  alone(path, waitMs, () => {
    const ledger = readLedger(path);
    const index = ledger.calls.findIndex((call) => call.at === reserved.at && call.what === reserved.what && !call.settled);
    const entered = ledger.calls[index];
    if (entered === undefined) throw new Error(`the ledger holds no run waiting to report as ${reserved.what}, entered ${reserved.at}`);
    const calls = [...ledger.calls];
    calls[index] = { ...entered, usd: Number(usd.toFixed(6)), settled: true, ...(evidence === undefined ? {} : { evidence }) };
    writeLedger(path, { ...ledger, calls });
  });
}

/** Whether a run has spent its cap. A total that is not a number counts as spent: it must not let a run go on for ever. */
export function capReached(spentUsd: number, capUsd: number): boolean {
  return !(spentUsd < capUsd);
}

/**
 * Runs the parts of a trial one after another, and starts none once the cap is reached.
 * `run` gives what its part cost. The cap is looked at between parts, so the last one
 * started can take the total past it.
 */
export async function untilCap<T>(capUsd: number, parts: readonly T[], run: (part: T) => Promise<number>): Promise<{ readonly spentUsd: number; readonly notStarted: number }> {
  let spentUsd = 0;
  let started = 0;
  for (const part of parts) {
    if (capReached(spentUsd, capUsd)) break;
    started += 1;
    spentUsd += await run(part);
  }
  return { spentUsd, notStarted: parts.length - started };
}

let saidWhichLedger = false;

/**
 * The ledger this process uses: the repository's, unless EXECWARD_MODEL_LEDGER names
 * another. It says so when it is another. A process that has a model key can pay, and a
 * run that can pay is counted in the repository's ledger or not started.
 */
function ledgerHere(): string {
  const other = (process.env[LEDGER_VARIABLE] ?? "").trim();
  if (other === "") return LEDGER_FILE;
  const key = MODEL_KEYS.find((name) => (process.env[name] ?? "") !== "");
  if (key !== undefined) {
    throw new Error(
      `Cannot start: ${LEDGER_VARIABLE} names another ledger, and ${key} is set. A run that can pay is counted in the repository's own ledger, ${LEDGER_FILE}. Nothing was sent. Take ${LEDGER_VARIABLE} out of the environment.`,
    );
  }
  if (!saidWhichLedger) console.log(`MODEL LEDGER: ${other} (not the repository's, by ${LEDGER_VARIABLE})`);
  saidWhichLedger = true;
  return other;
}

/** Step 1, for a command: throws when the month has no room for a run with this cap. Writes nothing. */
export function checkModelBudget(capUsd: number): void {
  const room = roomFor(readLedger(ledgerHere()), new Date(), capUsd);
  if (!room.ok) throw new Error(room.message);
}

/** Step 1, for a command with nothing to catch what it throws: says why not, and ends the process with 1. */
export function checkModelBudgetOrExit(capUsd: number): void {
  try {
    checkModelBudget(capUsd);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

/**
 * Steps 2 and 3, for a command: enters the run at its whole cap, and gives back the way to
 * report what it spent. When that cannot be entered, it throws with the amount, so that it
 * is not lost, and the entry stays at its cap.
 */
export function startModelSpend(run: Pick<ModelCall, "what" | "billedBy" | "capUsd">, waitMs = LOCK_WAIT_MS): { settle(usd: number, evidence?: string): void } {
  const path = ledgerHere();
  const entry = reserve(path, run, new Date(), waitMs);
  console.log(`model budget: this run is entered in ${path} at its cap of ${dollars(micros(run.capUsd))}, until it reports what it spent.`);
  return {
    settle(usd, evidence) {
      try {
        settle(path, entry, usd, evidence, waitMs);
      } catch (error) {
        const amount = Number.isFinite(usd) ? dollars(micros(usd)) : "an amount that is not a number";
        throw new Error(
          `This run spent ${amount}, and that could not be entered. Its entry in ${path} stays at its cap of ${dollars(micros(run.capUsd))} until a person enters it. ` +
            (error instanceof Error ? error.message : String(error)),
          { cause: error },
        );
      }
      const now = new Date();
      console.log(
        `model budget: ${dollars(micros(usd))} entered for this run. On record for ${monthOf(now)}: ${dollars(spentMillionths(readLedger(path), now))} of ${dollars(micros(MODEL_BUDGET_USD_A_MONTH))}. ` +
          `Enter the run in docs/governance/spend-log.md too, and commit ${path} with it.`,
      );
    },
  };
}
