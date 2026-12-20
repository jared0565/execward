/**
 * The approval a command must be given before it reaches the test Worker on
 * Cloudflare (task G.17). Each sandbox made there can be billed, so no such command
 * starts on a session's or a script's own say-so.
 */
import { describe, expect, it } from "vitest";
import { APPROVAL_VARIABLE, paidRunApproval, readSandboxCount, roomFor, startPaidRun, type CountReading } from "../scripts/paid-run";

const NOW = new Date("2026-12-20T09:30:00Z");
const RUN = { what: "The deployed tests", planned: 100 } as const;

const reading = (today: number, cycle: number): CountReading => ({ today, cycle, perDay: 300, perCycle: 500 });

/** A test Worker that answers its count route with these replies, in turn. */
function worker(...replies: (Response | Error)[]) {
  const asked: { url: string; authorization: string | null }[] = [];
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    const reply = replies.shift() ?? new Error("no more replies");
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  }) as typeof fetch;
  return { fetcher, asked };
}

const countReply = (today: number, cycle: number): Response => Response.json({ count: { day: "2026-12-20", today, cycleStart: "2026-12-19", cycle }, cap: { perDay: 300, perCycle: 500 } });

describe("the approval for a paid run", () => {
  it("is carried in one variable", () => {
    expect(APPROVAL_VARIABLE).toBe("EXECWARD_PAID_RUN_APPROVAL");
  });

  it("accepts today's date, in UTC, followed by the owner's answer", () => {
    expect(paidRunApproval("2026-12-20 Run (Recommended)", NOW, RUN)).toEqual({ ok: true, words: "2026-12-20 Run (Recommended)" });
    expect(paidRunApproval("  2026-12-20: yes, run it once \n", NOW, RUN)).toEqual({ ok: true, words: "2026-12-20: yes, run it once" });
  });

  it.each([
    ["nothing", undefined],
    ["an empty value", ""],
    ["blanks", "   "],
    ["an answer with no date", "Run (Recommended)"],
    ["a date with no answer", "2026-12-20"],
    ["a date with an answer too short to be one", "2026-12-20 ok"],
    ["yesterday's approval", "2026-12-19 Run (Recommended)"],
    ["tomorrow's date", "2026-12-21 Run (Recommended)"],
    ["a date that is not at the start", "Run (Recommended) 2026-12-20"],
  ])("refuses %s", (_name, value) => {
    const result = paidRunApproval(value, NOW, RUN);
    expect(result.ok).toBe(false);
  });

  it("says, when it refuses, who bills, what to ask, and exactly what to set", () => {
    const result = paidRunApproval(undefined, NOW, RUN);
    expect(result).toEqual({
      ok: false,
      message: [
        "Not started. The deployed tests would make about 100 sandboxes on Cloudflare.",
        "Cloudflare bills each sandbox beyond the 1,000 a billing cycle that the plan includes ($0.002 each).",
        "A run on Cloudflare needs the project owner's approval, for this run, in their words:",
        "  1. Ask the owner, naming Cloudflare, with Bypass as one of the options.",
        "  2. Set EXECWARD_PAID_RUN_APPROVAL to today's date in UTC and their answer, for example",
        '       EXECWARD_PAID_RUN_APPROVAL="2026-12-20 Run (Recommended)"',
        "  3. Enter the run in docs/governance/spend-log.md.",
        "No answer from the owner means no run.",
      ].join("\n"),
    });
  });

  it("says what was wrong with a value it was given", () => {
    const stale = paidRunApproval("2026-12-19 Run (Recommended)", NOW, RUN);
    expect(stale.ok === false && stale.message).toContain("EXECWARD_PAID_RUN_APPROVAL is set, but it does not start with today's date in UTC, 2026-12-20, followed by the owner's answer.");
  });

  it("goes by the day in UTC", () => {
    // Half past midnight on the 21st in Helsinki is still the 20th in UTC.
    expect(paidRunApproval("2026-12-20 Run (Recommended)", new Date("2026-12-21T00:30:00+02:00"), RUN).ok).toBe(true);
  });
});

describe("reading the test Worker's count of sandboxes", () => {
  it("asks the count route with the test secret, and gives the counts and the caps", async () => {
    const { fetcher, asked } = worker(countReply(12, 40));
    expect(await readSandboxCount("https://test-worker.invalid", "the-secret", fetcher)).toEqual(reading(12, 40));
    expect(asked).toEqual([{ url: "https://test-worker.invalid/sandbox-count", authorization: "Bearer the-secret" }]);
  });

  it.each([
    ["answers that it has no such route", new Response("not found", { status: 404 })],
    ["fails on the request, as a test Worker older than its cap does", new Response("error", { status: 500 })],
    ["answers something that is not a count", Response.json({ outcome: {} })],
    ["answers something that is not JSON", new Response("fine")],
    ["cannot be reached", new Error("fetch failed")],
  ])("gives nothing when the test Worker %s", async (_name, reply) => {
    expect(await readSandboxCount("https://test-worker.invalid", "the-secret", worker(reply).fetcher)).toBeUndefined();
  });
});

describe("room under the cap for a run", () => {
  it("is there when the run fits in what is left of the day and of the cycle", () => {
    expect(roomFor(RUN, reading(200, 400))).toEqual({ ok: true });
    expect(roomFor(RUN, reading(0, 0))).toEqual({ ok: true });
  });

  it("is not there when the day has too little left", () => {
    expect(roomFor(RUN, reading(201, 201))).toEqual({
      ok: false,
      message:
        "Not started. The deployed tests would make about 100 sandboxes, and the test Worker's cap leaves room for 99: " +
        "201 of 300 made today, 201 of 500 in this billing cycle. A run cut short by the cap spends sandboxes and proves nothing.",
    });
  });

  it("is not there when the cycle has too little left", () => {
    const result = roomFor(RUN, reading(0, 450));
    expect(result.ok === false && result.message).toContain("leaves room for 50: 0 of 300 made today, 450 of 500 in this billing cycle.");
  });

  it("is never less than nothing", () => {
    const result = roomFor(RUN, reading(300, 520));
    expect(result.ok === false && result.message).toContain("leaves room for 0:");
  });
});

describe("starting a paid run", () => {
  const SET = { [APPROVAL_VARIABLE]: "2026-12-20 Run (Recommended)" };
  const start = (environment: Record<string, string | undefined>, fetcher: typeof fetch, lines: string[] = []) =>
    startPaidRun(RUN, { environment, now: () => NOW, urlBase: "https://test-worker.invalid", secret: "the-secret", fetcher, print: (line) => void lines.push(line) });

  it("refuses without the approval, before the test Worker is reached at all", async () => {
    const { fetcher, asked } = worker(countReply(0, 0));
    await expect(start({}, fetcher)).rejects.toThrow("Not started. The deployed tests would make about 100 sandboxes on Cloudflare.");
    expect(asked).toEqual([]);
  });

  it("refuses a test Worker that has no count: it is older than its cap, and so has none", async () => {
    const { fetcher } = worker(new Response("error", { status: 500 }));
    await expect(start(SET, fetcher)).rejects.toThrow(
      "Not started. The test Worker on Cloudflare did not give its count of sandboxes, so it is older than its cap (task G.16) or cannot be reached. " +
        "Deploy it first: npm run deploy:test-worker",
    );
  });

  it("refuses a run that does not fit under the cap", async () => {
    await expect(start(SET, worker(countReply(250, 250)).fetcher)).rejects.toThrow("leaves room for 50:");
  });

  it("prints the record's first lines, and after the run how many sandboxes it made", async () => {
    const lines: string[] = [];
    const { fetcher } = worker(countReply(12, 40), countReply(99, 127));
    const run = await start(SET, fetcher, lines);
    expect(lines).toEqual([
      "Paid run on Cloudflare: The deployed tests. About 100 sandboxes.",
      "Approval, as given: 2026-12-20 Run (Recommended)",
      "Sandboxes before: 12 of 300 today, 40 of 500 in this billing cycle.",
      "To be entered in docs/governance/spend-log.md.",
    ]);
    lines.length = 0;
    await run.finish();
    expect(lines).toEqual(["Sandboxes this run made: 87. Now 99 of 300 today, 127 of 500 in this billing cycle. Enter it in docs/governance/spend-log.md."]);
  });

  it("says so when a new billing cycle started during the run", async () => {
    const lines: string[] = [];
    const run = await start(SET, worker(countReply(12, 40), countReply(3, 3)).fetcher, lines);
    lines.length = 0;
    await run.finish();
    expect(lines).toEqual(["A new billing cycle started during the run, so what it made cannot be told from the counts. Now 3 of 300 today, 3 of 500 in this billing cycle."]);
  });

  it("says so when the count cannot be read after the run", async () => {
    const lines: string[] = [];
    const run = await start(SET, worker(countReply(12, 40), new Error("fetch failed")).fetcher, lines);
    lines.length = 0;
    await run.finish();
    expect(lines).toEqual(["The count of sandboxes could not be read after the run. Read it at /sandbox-count before entering the run in docs/governance/spend-log.md."]);
  });
});
