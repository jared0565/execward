/**
 * The holes that aramid's scheduled review found in the monthly budget for model spend,
 * and the ones beside them (task G.24). The budget itself is tested in model-budget.test.ts.
 *
 * No test here can reach a model: every command is started with no key, and an address
 * where nothing listens.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { earlierRuns } from "../scripts/eval-resume";
import { capReached, checkModelBudget, LEDGER_VARIABLE, MODEL_KEYS, readLedger, reserve, startModelSpend, untilCap, type ModelCall, type ModelLedger } from "../scripts/model-budget";
import { REQUIRED_KEYS } from "../src/eval/targets";

const folder = mkdtempSync(join(tmpdir(), "execward-spending-guard-"));
let files = 0;
const newFile = (text: string, ending = "json"): string => {
  const path = join(folder, `file-${++files}.${ending}`);
  writeFileSync(path, text);
  return path;
};
const spent = (usd: number): ModelCall => ({ at: new Date().toISOString(), what: "an earlier run", billedBy: "OpenAI", capUsd: 5, usd, settled: true });
const ledgerFile = (...calls: ModelCall[]): string => newFile(`${JSON.stringify({ about: "for a test", calls }, null, 2)}\n`);
const results = (...rows: unknown[]): string => newFile(rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n"), "jsonl");
const row = (costUsd: unknown): Record<string, unknown> => ({ target: "Claude Haiku 5.5", run: 1, arm: "direct", taskId: "a", success: true, costUsd });

/** This process's environment without any key, token, secret or approval, and without the test runner's own settings. */
function bareEnvironment(ledgerPath: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/KEY|TOKEN|SECRET|APPROVAL|^VITEST|^EXECWARD/i.test(name)) environment[name] = value;
  }
  return { ...environment, EXECWARD_TEST_URL: "http://127.0.0.1:9", EXECWARD_TEST_SECRET: "made-up-".repeat(5), [LEDGER_VARIABLE]: ledgerPath };
}

interface Ended {
  readonly code: number | null;
  readonly output: string;
}
function start(args: readonly string[], ledgerPath: string): Promise<Ended> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], { env: bareEnvironment(ledgerPath) });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe("what an evaluation that is carried on has already spent", () => {
  it("adds up what each result cost", () => {
    const earlier = earlierRuns(results(row(0.25), row(0), row(0.5)));
    expect(earlier).toMatchObject({ spentUsd: 0.75, unreadable: 0 });
    expect(earlier.rows).toHaveLength(3);
  });

  it("passes over a line that an interruption cut off, and says how many", () => {
    expect(earlierRuns(results(row(0.25), '{"target":"Claude Ha'))).toMatchObject({ spentUsd: 0.25, unreadable: 1 });
  });

  it.each([
    ["no cost", { target: "x" }],
    ["a cost of null", row(null)],
    ["a cost in words", row("0.25")],
    ["a cost below nothing", row(-4)],
    ["a line that is not a result", 7],
    ["an empty line's worth of nothing", "null"],
  ])("refuses a file with %s: the total would not be a number, or would be too small", (_label, bad) => {
    const path = results(row(0.25), bad);
    expect(() => earlierRuns(path)).toThrow(`Cannot resume: line 2 of ${path} does not say what the run cost`);
  });
});

describe("the evaluation, started for real with --resume", { timeout: 120_000 }, () => {
  const ended: Record<string, Ended> = {};
  let nearlySpent = "";
  let empty = "";
  beforeAll(async () => {
    nearlySpent = ledgerFile(spent(4.5));
    empty = ledgerFile();
    const suite = (cap: string, out: string): string[] => ["scripts/eval-suite.ts", "--cap", cap, "--arm", "direct", "--resume", "--out", out];
    ended["a result with no cost"] = await start(suite("0.01", results(row(0.001), { target: "x" })), empty);
    // A cap of $1 with 20 cents spent leaves 80, and the month has 50.
    ended["more left to spend than the month has"] = await start(suite("1", results(row(0.2))), nearlySpent);
    // A cap of $1 with 60 cents spent leaves 40.
    ended["less left to spend than the month has"] = await start(suite("1", results(row(0.6))), nearlySpent);
  }, 120_000);

  it("does not start on results that do not say what they cost, and enters nothing", () => {
    // Before this, the total was not a number: the run was not entered in the ledger, and no cap stopped it.
    expect(ended["a result with no cost"]!.output).toContain("Cannot resume: line 2 of");
    expect(ended["a result with no cost"]!.code).toBe(1);
    expect(readLedger(empty).calls).toEqual([]);
  });

  it("looks at the month's budget before anything else, for what is left to spend", () => {
    expect(ended["more left to spend than the month has"]!.output).toContain("this run could spend up to $0.80 more. $0.50 is left. Nothing was sent.");
    expect(ended["more left to spend than the month has"]!.code).toBe(1);
  });

  it("goes on when what is left to spend fits: the control", () => {
    expect(ended["less left to spend than the month has"]!.output).not.toContain("model spend on record");
    expect(ended["less left to spend than the month has"]!.output).toContain("OPENROUTER_API_KEY");
    expect(ended["less left to spend than the month has"]!.code).toBe(1);
    expect(readLedger(nearlySpent).calls).toHaveLength(1);
  });
});

describe("the cap of one run", () => {
  it("is reached at the cap, past it, and when the total is not a number", () => {
    expect([0, 0.99].map((usd) => capReached(usd, 1))).toEqual([false, false]);
    expect([1, 1.01, Number.NaN, Number.POSITIVE_INFINITY].map((usd) => capReached(usd, 1))).toEqual([true, true, true, true]);
  });

  it("stops a trial from starting another part once it is reached", async () => {
    const started: string[] = [];
    const costs: Record<string, number> = { a: 0.02, b: 0.04, c: 0.01, d: 0.01 };
    const run = async (name: string): Promise<number> => {
      started.push(name);
      return costs[name]!;
    };
    const outcome = await untilCap(0.05, ["a", "b", "c", "d"], run);
    expect(started).toEqual(["a", "b"]);
    expect(outcome.spentUsd).toBeCloseTo(0.06, 9);
    expect(outcome.notStarted).toBe(2);
    expect(await untilCap(1, ["a", "b"], run)).toMatchObject({ notStarted: 0 });
  });

  it("stops a trial after a part whose cost is not a number", async () => {
    expect(await untilCap(1, [1, 2, 3], async () => Number.NaN)).toMatchObject({ notStarted: 2 });
  });
});

describe("which ledger a run is counted in", () => {
  const names = [...MODEL_KEYS, LEDGER_VARIABLE];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    for (const name of names) delete process.env[name];
  });
  afterEach(() => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });

  it("knows every key that a paid script can use", () => {
    expect(MODEL_KEYS).toEqual(expect.arrayContaining([...REQUIRED_KEYS]));
  });

  it.each([...MODEL_KEYS])("is the repository's when %s is set: a run that can pay is not counted somewhere else", (key) => {
    const path = ledgerFile();
    process.env[LEDGER_VARIABLE] = path;
    process.env[key] = "made-up";
    const words = `Cannot start: ${LEDGER_VARIABLE} names another ledger, and ${key} is set.`;
    expect(() => checkModelBudget(0.01)).toThrow(words);
    expect(() => startModelSpend({ what: "a trial", billedBy: "OpenAI", capUsd: 0.01 })).toThrow(words);
    expect(readLedger(path).calls).toEqual([]);
  });

  it("may be another when no key is set, or a key is set to nothing: the control", () => {
    process.env[LEDGER_VARIABLE] = ledgerFile();
    process.env[MODEL_KEYS[0]!] = "";
    expect(() => checkModelBudget(0.01)).not.toThrow();
  });

  it("holds a run that cannot report at its cap, and says what it spent", () => {
    const path = ledgerFile();
    process.env[LEDGER_VARIABLE] = path;
    const run = startModelSpend({ what: "a trial", billedBy: "OpenAI", capUsd: 0.5 }, 60);
    writeFileSync(`${path}.lock`, "another run");
    expect(() => run.settle(0.0312)).toThrow(/This run spent \$0\.0312, and that could not be entered\. Its entry in .* stays at its cap of \$0\.50 until a person enters it\..*is being written by another run/s);
    expect(readLedger(path).calls[0]).toMatchObject({ usd: 0.5, settled: false });
    rmSync(`${path}.lock`);
  });
});

describe("two runs that write the ledger at once", { timeout: 60_000 }, () => {
  const entry = { what: "a trial", billedBy: "OpenAI", capUsd: 0.01 };

  it("are kept apart: one that finds the ledger being written waits, and then refuses, naming the lock", () => {
    const path = ledgerFile();
    writeFileSync(`${path}.lock`, "another run");
    const began = Date.now();
    expect(() => reserve(path, entry, new Date(), 200)).toThrow(`${path} is being written by another run`);
    expect(Date.now() - began).toBeGreaterThanOrEqual(190);
    expect(readLedger(path).calls).toEqual([]);
    // The lock is somebody else's: it is still there.
    expect(readFileSync(`${path}.lock`, "utf8")).toBe("another run");
    // The control: with the lock gone, the same run is entered.
    rmSync(`${path}.lock`);
    expect(reserve(path, entry, new Date(), 200)).toMatchObject({ settled: false });
  });

  it("leave nothing beside the ledger, also when a run is refused", () => {
    const path = ledgerFile(spent(5));
    expect(() => reserve(path, entry, new Date())).toThrow("Cannot start: model spend on record");
    const roomy = ledgerFile();
    reserve(roomy, entry, new Date());
    for (const one of [path, roomy]) expect(readdirSync(folder).filter((name) => join(folder, name).startsWith(`${one}.`))).toEqual([]);
  });

  it("lose no entry", async () => {
    const path = ledgerFile();
    const each = 25;
    const gate = join(folder, "go");
    const code = `
      import { existsSync } from "node:fs";
      import { reserve } from "./scripts/model-budget.ts";
      while (!existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 5));
      for (let n = 0; n < ${each}; n += 1) reserve(${JSON.stringify(path)}, ${JSON.stringify(entry)}, new Date());`;
    const both = [1, 2].map(() => start(["--input-type=module", "--eval", code], path));
    // Both are started and loaded before either writes.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    writeFileSync(gate, "");
    for (const { code: ended, output } of await Promise.all(both)) expect({ ended, output }).toEqual({ ended: 0, output: "" });
    expect((JSON.parse(readFileSync(path, "utf8")) as ModelLedger).calls).toHaveLength(2 * each);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});
