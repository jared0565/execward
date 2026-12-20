/**
 * The approval a command needs before it reaches the test Worker on Cloudflare (task G.17).
 *
 * Every sandbox made there counts towards Cloudflare's bill. The project owner's rule
 * is that nothing that can bill starts without their approval for that run. Until this
 * file, only the people and sessions who remembered the rule kept it: the commands
 * themselves started for anyone.
 *
 * A command that calls `paidRunOrExit` first:
 *   1. does not start unless EXECWARD_PAID_RUN_APPROVAL holds today's date, in UTC, and
 *      the owner's answer. The date is there so that a value left set in a shell does
 *      not approve tomorrow's run;
 *   2. does not start against a test Worker that has no cap on sandboxes (task G.16),
 *      or when the run would not fit under what the cap has left;
 *   3. prints what the spend log needs: the approval as given, and how many sandboxes
 *      the run made.
 *
 * It cannot tell whether the words are the owner's. It makes a run a deliberate act
 * with a record. The stop that does not depend on anyone's care is the cap, in the
 * test Worker itself (test/workers/sandbox-cap.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const APPROVAL_VARIABLE = "EXECWARD_PAID_RUN_APPROVAL";

/** An answer shorter than this is not one. */
const MIN_ANSWER_CHARS = 3;

export interface PaidRun {
  /** What is about to run, as the start of a sentence: "The deployed tests". */
  readonly what: string;
  /** About how many sandboxes it makes on Cloudflare. */
  readonly planned: number;
}

export type Approval = { readonly ok: true; readonly words: string } | { readonly ok: false; readonly message: string };

export interface CountReading {
  readonly today: number;
  readonly cycle: number;
  readonly perDay: number;
  readonly perCycle: number;
}

const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

export function paidRunApproval(value: string | undefined, now: Date, run: PaidRun): Approval {
  const today = utcDay(now);
  const words = (value ?? "").trim();
  const dated = /^(\d{4}-\d{2}-\d{2})\W*(.*)$/s.exec(words);
  if (dated?.[1] === today && (dated[2] ?? "").trim().length >= MIN_ANSWER_CHARS) return { ok: true, words };
  return {
    ok: false,
    message: [
      `Not started. ${run.what} would make about ${run.planned} sandboxes on Cloudflare.`,
      ...(words === "" ? [] : [`${APPROVAL_VARIABLE} is set, but it does not start with today's date in UTC, ${today}, followed by the owner's answer.`]),
      "Cloudflare bills each sandbox beyond the 1,000 a billing cycle that the plan includes ($0.002 each).",
      "A run on Cloudflare needs the project owner's approval, for this run, in their words:",
      "  1. Ask the owner, naming Cloudflare, with Bypass as one of the options.",
      `  2. Set ${APPROVAL_VARIABLE} to today's date in UTC and their answer, for example`,
      `       ${APPROVAL_VARIABLE}="${today} Run (Recommended)"`,
      "  3. Enter the run in docs/governance/spend-log.md.",
      "No answer from the owner means no run.",
    ].join("\n"),
  };
}

/** Asks the test Worker how many sandboxes it has made. Nothing, if it has no count to give. */
export async function readSandboxCount(urlBase: string, secret: string, fetcher: typeof fetch = fetch): Promise<CountReading | undefined> {
  try {
    const response = await fetcher(`${urlBase}/sandbox-count`, { headers: { authorization: `Bearer ${secret}` } });
    if (response.status !== 200) return undefined;
    const body = (await response.json()) as { count?: { today?: unknown; cycle?: unknown }; cap?: { perDay?: unknown; perCycle?: unknown } };
    const reading = { today: body.count?.today, cycle: body.count?.cycle, perDay: body.cap?.perDay, perCycle: body.cap?.perCycle };
    if (Object.values(reading).some((value) => typeof value !== "number")) return undefined;
    return reading as CountReading;
  } catch {
    return undefined;
  }
}

/** Whether the run fits under what the test Worker's cap has left. */
export function roomFor(run: PaidRun, reading: CountReading): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const room = Math.max(0, Math.min(reading.perDay - reading.today, reading.perCycle - reading.cycle));
  if (run.planned <= room) return { ok: true };
  return {
    ok: false,
    message:
      `Not started. ${run.what} would make about ${run.planned} sandboxes, and the test Worker's cap leaves room for ${room}: ` +
      `${reading.today} of ${reading.perDay} made today, ${reading.cycle} of ${reading.perCycle} in this billing cycle. ` +
      "A run cut short by the cap spends sandboxes and proves nothing.",
  };
}

const counts = (reading: CountReading): string => `${reading.today} of ${reading.perDay} today, ${reading.cycle} of ${reading.perCycle} in this billing cycle`;

export interface PaidRunSetting {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
  readonly urlBase: string;
  readonly secret: string;
  readonly fetcher?: typeof fetch;
  readonly print: (line: string) => void;
}

/**
 * Checks the approval, the cap and the room, in that order, and prints the record's first
 * lines. Fails with the reason if the run may not start. `finish` prints how many
 * sandboxes the run made.
 */
export async function startPaidRun(run: PaidRun, setting: PaidRunSetting): Promise<{ finish(): Promise<void> }> {
  const approval = paidRunApproval(setting.environment[APPROVAL_VARIABLE], setting.now(), run);
  if (!approval.ok) throw new Error(approval.message);

  const before = await readSandboxCount(setting.urlBase, setting.secret, setting.fetcher);
  if (before === undefined) {
    throw new Error(
      "Not started. The test Worker on Cloudflare did not give its count of sandboxes, so it is older than its cap (task G.16) or cannot be reached. " +
        "Deploy it first: npm run deploy:test-worker",
    );
  }
  const room = roomFor(run, before);
  if (!room.ok) throw new Error(room.message);

  setting.print(`Paid run on Cloudflare: ${run.what}. About ${run.planned} sandboxes.`);
  setting.print(`Approval, as given: ${approval.words}`);
  setting.print(`Sandboxes before: ${counts(before)}.`);
  setting.print("To be entered in docs/governance/spend-log.md.");

  return {
    async finish(): Promise<void> {
      const after = await readSandboxCount(setting.urlBase, setting.secret, setting.fetcher);
      if (after === undefined) {
        setting.print("The count of sandboxes could not be read after the run. Read it at /sandbox-count before entering the run in docs/governance/spend-log.md.");
      } else if (after.cycle < before.cycle) {
        setting.print(`A new billing cycle started during the run, so what it made cannot be told from the counts. Now ${counts(after)}.`);
      } else {
        setting.print(`Sandboxes this run made: ${after.cycle - before.cycle}. Now ${counts(after)}. Enter it in docs/governance/spend-log.md.`);
      }
    },
  };
}

/** The test Worker's address or secret: from the environment, or from the folder .execward in the home folder. */
export function testWorkerSetting(name: "EXECWARD_TEST_URL" | "EXECWARD_TEST_SECRET"): string {
  const fromEnvironment = process.env[name];
  if (fromEnvironment) return fromEnvironment.trim();
  const path = join(homedir(), ".execward", name === "EXECWARD_TEST_URL" ? "test-worker-url" : "test-worker-secret");
  if (!existsSync(path)) throw new Error(`set ${name}, or create ${path}`);
  return readFileSync(path, "utf8").trim();
}

/** For this machine: the real environment, clock and test Worker. The approval is checked before any setting is read. */
export async function startPaidRunHere(run: PaidRun): Promise<{ finish(): Promise<void> }> {
  const approval = paidRunApproval(process.env[APPROVAL_VARIABLE], new Date(), run);
  if (!approval.ok) throw new Error(approval.message);
  return startPaidRun(run, {
    environment: process.env,
    now: () => new Date(),
    urlBase: testWorkerSetting("EXECWARD_TEST_URL"),
    secret: testWorkerSetting("EXECWARD_TEST_SECRET"),
    print: (line) => console.log(line),
  });
}

/** For a command: starts the paid run, or says why not and ends the process with 1. */
export async function paidRunOrExit(run: PaidRun): Promise<{ finish(): Promise<void> }> {
  try {
    return await startPaidRunHere(run);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
