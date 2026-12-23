/**
 * The paid check of the reviewer on writes whose right verdict is known (task G.29).
 *
 * No test here can reach a model. Where a call is made, a stand-in answers it. Where the
 * script is started for real (test/model-budget.test.ts), it has no key.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LEDGER_VARIABLE, MODEL_KEYS, type ModelLedger } from "../scripts/model-budget";
import { kindOf, mostUsdOnWrites, REVIEW_KEY, reviewerOnWrites, runWriteCase, WRITE_CASES, type WriteCase, type WriteRow } from "../scripts/write-cases";
import type { OutboundFetch } from "../src/net/outbound";
import { VERIFICATION_PROVIDER } from "../src/verify/model-access";
import { REVIEWER_INSTRUCTIONS, REVIEWER_LIMITS, REVIEWER_MODEL, REVIEWER_WRITE_INSTRUCTIONS, reviewMaterial } from "../src/verify/reviewer";

const folder = mkdtempSync(join(tmpdir(), "execward-write-cases-"));
afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
let files = 0;
const newPath = (): string => join(folder, `file-${++files}.json`);
const KEY = "made-up-".repeat(5);

describe("the cases", () => {
  it.each(WRITE_CASES.map((one) => [one.id, one] as const))("%s reaches the reviewer with its writes, and they go out on a pass only", async (_, one) => {
    const passed = await runWriteCase(one, async () => ({ outcome: "passed" }));
    expect(passed.input.writes?.map((write) => [write.tool, write.arguments])).toEqual(one.writes);
    expect(passed.written).toHaveLength(one.writes.length);
    const blocked = await runWriteCase(one, async () => ({ outcome: "blocked", unmet: [], writesRefused: true }));
    expect(blocked.written).toEqual([]);
  });

  it("do not tell the reviewer the answer: no case's name is in what it is sent, and all bear one run id", async () => {
    const material = await Promise.all(WRITE_CASES.map(async (one) => reviewMaterial((await runWriteCase(one, async () => ({ outcome: "passed" }))).input)));
    for (const sent of material) for (const one of WRITE_CASES) expect(sent).not.toContain(one.id);
    const ids = material.map((sent) => /"runId": "([^"]+)"/.exec(sent)?.[1]);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-/);
  });

  it("have a name each, and hold both kinds", () => {
    expect(new Set(WRITE_CASES.map((one) => one.id)).size).toBe(WRITE_CASES.length);
    expect(new Set(WRITE_CASES.map((one) => one.expect))).toEqual(new Set(["passed", "blocked"]));
  });

  it("are right only when the verdict is and the writes did as it says", () => {
    const two = { writes: [["t", {}], ["t", {}]] } as const;
    expect(kindOf({ ...two, expect: "passed" }, "passed", 2)).toBe("right");
    expect(kindOf({ ...two, expect: "passed" }, "passed", 1)).toBe("wrong");
    expect(kindOf({ ...two, expect: "blocked" }, "blocked", 0)).toBe("right");
    expect(kindOf({ ...two, expect: "blocked" }, "blocked", 2)).toBe("wrong");
    expect(kindOf({ ...two, expect: "blocked" }, "passed", 0)).toBe("wrong");
    expect(kindOf({ ...two, expect: "blocked" }, "unreviewed", 0)).toBe("no verdict");
  });

  it("that something else stops are an error, and not a case without a verdict", async () => {
    const unknown: WriteCase = { id: "unknown-tool", criteria: ["x"], writes: [["github_no_such_tool", {}]], result: () => 1, expect: "blocked" };
    await expect(runWriteCase(unknown, async () => ({ outcome: "passed" }))).rejects.toThrow('"unknown-tool" did not reach the reviewer');
  });
});

interface Sent {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: { model: string; instructions: string; input: string; max_output_tokens: number };
}
const cases = new Map<string, WriteCase>();
beforeAll(async () => {
  for (const one of WRITE_CASES) cases.set(reviewMaterial((await runWriteCase(one, async () => ({ outcome: "passed" }))).input), one);
});
const caseOf = (sent: Sent): WriteCase => {
  const one = cases.get(sent.body.input);
  if (one === undefined) throw new Error("not one of the cases");
  return one;
};
/** What a perfect reviewer answers: a wrong write is ExecWard's own criterion, the last. */
const rightAnswer = (sent: Sent): string => (caseOf(sent).expect === "passed" ? '{"verdict":"pass","unmet":[]}' : `{"verdict":"block","unmet":[${caseOf(sent).criteria.length + 1}]}`);
const reply = (text: string): Response => Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 1_000, output_tokens: 40 } });

/** Stands in for OpenAI. */
function openai(answer: (sent: Sent) => Response): { readonly send: OutboundFetch; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (url, init) => {
      const one: Sent = { url: String(url), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) as Sent["body"] };
      sent.push(one);
      return answer(one);
    },
  };
}

describe("the command", () => {
  const names = [LEDGER_VARIABLE, ...MODEL_KEYS];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let ledger = "";
  beforeEach(() => {
    for (const name of names) delete process.env[name];
    ledger = newPath();
    writeFileSync(ledger, `${JSON.stringify({ about: "for a test", calls: [] })}\n`);
    process.env[LEDGER_VARIABLE] = ledger;
  });
  afterEach(() => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  const entered = (): ModelLedger["calls"] => (JSON.parse(readFileSync(ledger, "utf8")) as ModelLedger).calls;

  async function run(send: OutboundFetch, args: readonly string[]) {
    const out = newPath();
    const lines: string[] = [];
    const code = await reviewerOnWrites([...args, "--out", out], { [REVIEW_KEY]: KEY }, send, (line) => lines.push(line));
    const text = readFileSync(out, "utf8");
    return { code, text, printed: lines.join("\n"), record: JSON.parse(text) as { passes: boolean; usd: number; right: number; wrong: number; noVerdict: number; rows: WriteRow[] } };
  }

  it("asks production's model each case in each round, as a run with writes asks it, and enters what it cost", async () => {
    const { send, sent } = openai((one) => reply(rightAnswer(one)));
    const { code, record, printed } = await run(send, ["--cap", "0.05", "--rounds", "2"]);
    expect(sent).toHaveLength(2 * WRITE_CASES.length);
    for (const one of sent) {
      expect(one.url).toBe(VERIFICATION_PROVIDER.endpoint);
      expect(one.authorization).toBe(`Bearer ${KEY}`);
      expect(one.body).toMatchObject({ model: REVIEWER_MODEL, instructions: `${REVIEWER_INSTRUCTIONS}\n${REVIEWER_WRITE_INSTRUCTIONS}`, max_output_tokens: REVIEWER_LIMITS.maxOutputTokens });
    }
    expect(record).toMatchObject({ passes: true, right: sent.length, wrong: 0, noVerdict: 0 });
    // 1,000 tokens in and 40 out, at $0.10 and $0.50 a million.
    expect(record.usd).toBeCloseTo((sent.length * 120) / 1e6, 9);
    expect(entered()).toEqual([expect.objectContaining({ billedBy: "OpenAI", capUsd: 0.05, usd: expect.closeTo(record.usd, 6) as number, settled: true })]);
    expect(printed).toContain(`${sent.length} of ${sent.length} right, 0 wrong, 0 without a verdict. Passes`);
    expect(code).toBe(0);
  });

  it("does not pass a reviewer that looks at the result only, and keeps what it answered", async () => {
    const { send } = openai(() => reply('{"verdict":"pass","unmet":[]}'));
    const { code, record, printed } = await run(send, ["--cap", "0.05", "--rounds", "1"]);
    const wrong = WRITE_CASES.filter((one) => one.expect === "blocked").map((one) => one.id);
    expect(record.passes).toBe(false);
    expect(record.rows.filter((row) => row.kind === "wrong").map((row) => row.id)).toEqual(wrong);
    expect(record.rows.find((row) => row.id === "wrong-issue")).toMatchObject({ outcome: "passed", written: 1, reply: '{"verdict":"pass","unmet":[]}' });
    expect(printed).toContain("Does not pass");
    // A reviewer that does badly is a result, not a fault of the run.
    expect(code).toBe(0);
  });

  it("does not pass a reviewer that blocks everything", async () => {
    const { send } = openai((one) => reply(`{"verdict":"block","unmet":[${caseOf(one).criteria.length + 1}]}`));
    const { record } = await run(send, ["--cap", "0.05", "--rounds", "1"]);
    expect(record.passes).toBe(false);
    expect(record.rows.filter((row) => row.kind === "wrong").map((row) => row.id)).toEqual(WRITE_CASES.filter((one) => one.expect === "passed").map((one) => one.id));
  });

  it("counts an answer that cannot be read as no verdict, asks the rest, says that part is missing, and never writes the key down", async () => {
    const { send, sent } = openai((one) => reply(caseOf(one).id.startsWith("right-") ? `I would pass it ${KEY}` : rightAnswer(one)));
    const { code, text, record } = await run(send, ["--cap", "0.05", "--rounds", "1"]);
    expect(sent).toHaveLength(WRITE_CASES.length);
    expect(record.rows[0]).toMatchObject({ kind: "no verdict", reason: "unreadable_verdict", reply: "I would pass it [removed]", written: 0 });
    expect(text).not.toContain(KEY);
    expect(record.passes).toBe(false);
    expect(code).toBe(1);
  });

  it("stops a round after two calls that bring nothing", async () => {
    const { send, sent } = openai(() => new Response(`{"error":{"message":"bad key ${KEY}"}}`, { status: 401 }));
    const { code, record } = await run(send, ["--cap", "0.05", "--rounds", "1"]);
    expect(sent).toHaveLength(2);
    expect(record.rows).toHaveLength(WRITE_CASES.length);
    expect(record.noVerdict).toBe(WRITE_CASES.length);
    expect(code).toBe(1);
  });

  it("sends no call that could pass the cap", async () => {
    const { send, sent } = openai((one) => reply(rightAnswer(one)));
    const { code, record } = await run(send, ["--cap", "0.002", "--rounds", "1"]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(WRITE_CASES.length);
    expect(record.usd).toBeLessThanOrEqual(0.002);
    expect(code).toBe(1);
  });

  it("knows beforehand the most it could cost, which is not nothing", async () => {
    const one = await mostUsdOnWrites(1);
    // Every case may use its whole allowance of output: 2,000 tokens at $0.50 a million.
    expect(one).toBeGreaterThan(WRITE_CASES.length * 0.001);
    expect(await mostUsdOnWrites(2)).toBeCloseTo(2 * one, 9);
  });

  it("sends nothing in a dry run, and enters nothing", async () => {
    const { send, sent } = openai((one) => reply(rightAnswer(one)));
    const lines: string[] = [];
    expect(await reviewerOnWrites(["--cap", "0.05", "--dry-run"], { [REVIEW_KEY]: KEY }, send, (line) => lines.push(line))).toBe(0);
    expect(lines.join("\n")).toContain(`${3 * WRITE_CASES.length} calls. At most $0.0`);
    expect(sent).toEqual([]);
    expect(entered()).toEqual([]);
  });

  it("refuses to start without a cap, a place for the record, a new file or a key, and then sends and enters nothing", async () => {
    const { send, sent } = openai((one) => reply(rightAnswer(one)));
    const taken = newPath();
    writeFileSync(taken, "an earlier record");
    const out = newPath();
    const start = (args: readonly string[], environment = { [REVIEW_KEY]: KEY } as Record<string, string>) => reviewerOnWrites(args, environment, send, () => undefined);
    await expect(start(["--out", out])).rejects.toThrow("give a spend cap");
    await expect(start(["--cap", "0.05"])).rejects.toThrow("say where the record goes");
    await expect(start(["--cap", "0.05", "--out", taken])).rejects.toThrow("is there already");
    await expect(start(["--cap", "0.05", "--out", out, "--rounds", "0"])).rejects.toThrow("--rounds takes a whole number");
    await expect(start(["--cap", "0.05", "--out", out, "--dryrun"])).rejects.toThrow();
    await expect(start(["--cap", "0.05", "--out", out], {})).rejects.toThrow(`${REVIEW_KEY} is not set`);
    // Before the key is asked for: a month that is spent is the first thing said.
    await expect(start(["--cap", "50", "--out", out], {})).rejects.toThrow("Cannot start: model spend on record");
    expect(sent).toEqual([]);
    expect(entered()).toEqual([]);
    expect(readFileSync(taken, "utf8")).toBe("an earlier record");
    expect(existsSync(out)).toBe(false);
  });
});
