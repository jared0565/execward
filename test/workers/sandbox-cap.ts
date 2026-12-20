/**
 * A cap on how many sandboxes the test Worker on Cloudflare will make (task G.16).
 *
 * Why: Cloudflare bills every sandbox beyond the 1,000 a billing cycle that the plan
 * includes, and the whole account shares those 1,000. In November 2026 the test
 * Worker made about 21,000 and nothing in it could have stopped that. Production
 * has its own limits (src/limits.ts); the test Worker had none. Cloudflare offers no
 * control that stops this charge, so the stop has to be here.
 *
 * How: the test Worker hands the executor this loader in place of the real one. Before
 * a sandbox is made, one statement on the test database counts it, and the statement
 * counts nothing once the day's or the billing cycle's cap is reached. A sandbox that
 * was not counted is not made. If the database cannot be reached, none is made.
 *
 * When: a run's time limit starts the moment the executor asks for its sandbox, so a
 * call to the database at that moment would be taken out of the run's own time. The
 * first sandbox of a request is therefore counted before the request is served, and
 * the place is given back if the request made none. Any further sandbox of the same
 * request is counted when it is asked for.
 *
 * The count is kept in a table of its own, which no test drops. A refusal is not
 * counted. Days and cycles are taken in UTC; where Cloudflare draws the line between
 * two cycles is not stated on its invoice.
 *
 * It holds no time or number that a request can change. Raising the cap is a change to
 * this file, and the project owner's decision.
 * See docs/decisions/G.16-test-worker-sandbox-cap.md.
 */
import type { WorkerLoader } from "../../src/executor/dynamic-worker";

/** The project owner's choice of 2026-12-20. One full run of the deployed tests makes about 75 to 100. */
export const SANDBOX_CAP = { perDay: 300, perCycle: 500 } as const;

/** The day of the month the account's billing cycle starts, by Cloudflare's invoice of 2026-12-19. */
export const CYCLE_STARTS_ON_DAY = 19;

export interface CapNumbers {
  readonly perDay: number;
  readonly perCycle: number;
}

/** The part of the database the cap uses. */
export interface CapDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { first<T>(): Promise<T | null>; run(): Promise<unknown> } };
}

export interface CapWindows {
  /** The day, in UTC, as 2026-12-20. */
  readonly day: string;
  /** The first day of the billing cycle the day is in. */
  readonly cycleStart: string;
  readonly nextDay: string;
  /** The first day of the next billing cycle. */
  readonly nextCycle: string;
}

export interface SandboxCount {
  readonly day: string;
  readonly today: number;
  readonly cycleStart: string;
  readonly cycle: number;
}

const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

export function capWindows(now: Date): CapWindows {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const dayOfMonth = now.getUTCDate();
  const startMonth = dayOfMonth >= CYCLE_STARTS_ON_DAY ? month : month - 1;
  return {
    day: isoDay(now),
    cycleStart: isoDay(new Date(Date.UTC(year, startMonth, CYCLE_STARTS_ON_DAY))),
    nextDay: isoDay(new Date(Date.UTC(year, month, dayOfMonth + 1))),
    nextCycle: isoDay(new Date(Date.UTC(year, startMonth + 1, CYCLE_STARTS_ON_DAY))),
  };
}

const CREATE_TABLE = "CREATE TABLE IF NOT EXISTS test_sandbox_count (day TEXT PRIMARY KEY, total INTEGER NOT NULL)";

// One statement, so two requests at once cannot both take the last place. It adds one to
// the day's count only while the cycle's total (?2 is its first day, ?3 its cap) and the
// day's total (?4 is its cap) are both under their caps, and returns a row only if it did.
const TAKE_ONE =
  "INSERT INTO test_sandbox_count (day, total) " +
  "SELECT ?1, 1 WHERE (SELECT COALESCE(SUM(total), 0) FROM test_sandbox_count WHERE day >= ?2) < ?3 " +
  "ON CONFLICT(day) DO UPDATE SET total = total + 1 WHERE total < ?4 " +
  "RETURNING total";

const GIVE_BACK = "UPDATE test_sandbox_count SET total = total - 1 WHERE day = ?1 AND total > 0";

const READ_COUNT =
  "SELECT COALESCE(SUM(CASE WHEN day = ?1 THEN total ELSE 0 END), 0) AS today, COALESCE(SUM(total), 0) AS cycle " +
  "FROM test_sandbox_count WHERE day >= ?2";

const REFUSED = "the test Worker's cap on sandboxes was reached, or its count could not be kept";

const UNCOUNTED = {
  error: "sandbox_count_failed",
  message: "The test Worker made no sandbox: it could not keep its count of them, and it makes none it cannot count.",
} as const;

/** The cap for one request. `clock` gives the time; the test Worker passes the real one. */
export function sandboxCap(db: CapDatabase, clock: () => Date, cap: CapNumbers = SANDBOX_CAP) {
  let refused: "cap" | "uncounted" | undefined;
  /** A place counted ahead of need: the day it was counted on. */
  let held: string | undefined;

  /** Sends a statement that returns a row, making the table first if this database has never had it. */
  async function first<T>(sql: string, ...values: unknown[]): Promise<T | null> {
    try {
      return await db.prepare(sql).bind(...values).first<T>();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("no such table")) throw error;
      await db.prepare(CREATE_TABLE).bind().run();
      return db.prepare(sql).bind(...values).first<T>();
    }
  }

  /** Counts one sandbox. Gives the day it was counted on, or nothing if a cap is reached. Fails if the database does. */
  async function place(): Promise<string | undefined> {
    const { day, cycleStart } = capWindows(clock());
    const row = await first<{ total: number }>(TAKE_ONE, day, cycleStart, cap.perCycle, cap.perDay);
    return row === null ? undefined : day;
  }

  /** True if a sandbox may be made: it has been counted. Uses the place counted ahead, if there is one. */
  async function take(): Promise<boolean> {
    if (held !== undefined) {
      held = undefined;
      return true;
    }
    try {
      if ((await place()) !== undefined) return true;
      refused ??= "cap";
    } catch {
      refused = "uncounted";
    }
    return false;
  }

  async function count(): Promise<SandboxCount> {
    const { day, cycleStart } = capWindows(clock());
    const row = await first<{ today: number; cycle: number }>(READ_COUNT, day, cycleStart);
    return { day, today: row?.today ?? 0, cycleStart, cycle: row?.cycle ?? 0 };
  }

  /** The loader to hand the executor. It reaches the real one only for a sandbox that was counted. */
  function loader(real: WorkerLoader): WorkerLoader {
    return {
      load: (code) => ({
        getEntrypoint: (name) => ({
          async run(host, budget) {
            if (!(await take())) throw new Error(REFUSED);
            return real.load(code).getEntrypoint(name).run(host, budget);
          },
        }),
      }),
    };
  }

  /** The answer to give in place of the request's own, if a sandbox was refused while it was served. */
  async function refusal(): Promise<Response | undefined> {
    if (refused === undefined) return undefined;
    if (refused === "uncounted") return Response.json(UNCOUNTED, { status: 503 });
    let now: SandboxCount;
    try {
      now = await count();
    } catch {
      return Response.json(UNCOUNTED, { status: 503 });
    }
    const windows = capWindows(clock());
    const cycleSpent = now.cycle >= cap.perCycle;
    const opensAgain = `${cycleSpent ? windows.nextCycle : windows.nextDay}T00:00Z`;
    const message =
      `The test Worker made no sandbox: its cap for the ${cycleSpent ? "billing cycle" : "day"} is reached. ` +
      `Today, ${now.day}: ${now.today} of ${cap.perDay}. The billing cycle from ${now.cycleStart}: ${now.cycle} of ${cap.perCycle}. ` +
      `It makes more from ${opensAgain}. ` +
      "The cap is in test/workers/sandbox-cap.ts, and raising it is the project owner's decision.";
    return Response.json({ error: "sandbox_cap_reached", message, count: now, cap: { perDay: cap.perDay, perCycle: cap.perCycle }, opensAgain }, { status: 429 });
  }

  return {
    count,
    loader,
    refusal,

    /**
     * Serves one request with the capped loader. `handle` is the request's own handling;
     * its answer is returned unless a sandbox was refused on the way.
     */
    async serve(real: WorkerLoader, handle: (capped: WorkerLoader) => Promise<Response>): Promise<Response> {
      try {
        held = await place();
      } catch {
        // A request that needs no sandbox is still served. One that asks for one is refused then.
      }
      let response: Response;
      try {
        response = await handle(loader(real));
      } finally {
        if (held !== undefined) {
          const day = held;
          held = undefined;
          // If this fails the place stays counted: one too many, never one too few.
          await db
            .prepare(GIVE_BACK)
            .bind(day)
            .run()
            .catch(() => undefined);
        }
      }
      return (await refusal()) ?? response;
    },

    /** How many have been made today and in this billing cycle, with the caps. */
    async countResponse(): Promise<Response> {
      return Response.json({ count: await count(), cap: { perDay: cap.perDay, perCycle: cap.perCycle } });
    },
  };
}
