/**
 * The monthly budget for model spend during development, and the ledger it is counted
 * in (task G.22). The project owner set it on 2026-12-20: $5 a month.
 *
 * The five scripts that can make a paid model call are started here for real, as
 * test/paid-run-commands.test.ts does: with no key, no approval and an address where
 * nothing listens, so a script that lost its guard still cannot reach a model.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  LEDGER_FILE,
  LEDGER_VARIABLE,
  MODEL_BUDGET_USD_A_MONTH,
  MODEL_KEYS,
  checkModelBudget,
  ledgerProblems,
  readLedger,
  reserve,
  roomFor,
  settle,
  spentInMonth,
  startModelSpend,
  type ModelCall,
  type ModelLedger,
} from "../scripts/model-budget";

const DECEMBER = new Date("2026-12-20T12:00:00Z");
const call = (over: Partial<ModelCall> = {}): ModelCall => ({ at: "2026-12-05T10:00:00Z", what: "a review", billedBy: "OpenAI", capUsd: 2, usd: 1.25, settled: true, ...over });
const ledger = (...calls: ModelCall[]): ModelLedger => ({ about: "for a test", calls });

/** A ledger file outside the repository, so that no test writes into the working tree. */
const folder = mkdtempSync(join(tmpdir(), "execward-model-ledger-"));
let files = 0;
function ledgerFile(...calls: ModelCall[]): string {
  const path = join(folder, `ledger-${++files}.json`);
  writeFileSync(path, `${JSON.stringify(ledger(...calls), null, 2)}\n`);
  return path;
}

describe("the budget", () => {
  it("is $5 a month", () => {
    expect(MODEL_BUDGET_USD_A_MONTH).toBe(5);
  });

  it("counts what was spent in the month, by UTC, and nothing from another month", () => {
    const all = ledger(
      call({ at: "2026-11-30T23:59:59Z", usd: 1.34 }),
      call({ at: "2026-12-01T00:00:00Z", usd: 0.5 }),
      call({ at: "2026-12-20T02:57:00Z", usd: 0.0178 }),
      call({ at: "2027-01-01T00:00:00Z", usd: 3 }),
    );
    expect(spentInMonth(all, DECEMBER)).toBeCloseTo(0.5178, 6);
    expect(spentInMonth(all, new Date("2026-11-15T00:00:00Z"))).toBeCloseTo(1.34, 6);
    expect(spentInMonth(ledger(), DECEMBER)).toBe(0);
  });

  it("counts a run that has not reported at its whole cap", () => {
    expect(spentInMonth(ledger(call({ capUsd: 2, usd: 2, settled: false })), DECEMBER)).toBe(2);
  });

  it("has room for a run whose cap fits, and says what is left", () => {
    expect(roomFor(ledger(call({ usd: 1.25 })), DECEMBER, 2)).toEqual({ ok: true, spentUsd: 1.25, leftUsd: 3.75 });
  });

  it("has room for a run that takes the month exactly to the budget", () => {
    expect(roomFor(ledger(call({ usd: 3 })), DECEMBER, 2)).toMatchObject({ ok: true });
  });

  it("refuses a run whose cap could take the month past the budget, in words that say why", () => {
    expect(roomFor(ledger(call({ usd: 3.5 })), DECEMBER, 2)).toEqual({
      ok: false,
      message:
        "Cannot start: model spend on record for 2026-12 is $3.50 of the $5.00 a month the project owner set, and this run could spend up to $2.00 more. $1.50 is left. Nothing was sent. The ledger is docs/governance/model-spend.json; the budget is the owner's to change.",
    });
  });

  it("does not lose a tenth of a cent to arithmetic", () => {
    const many = ledger(...Array.from({ length: 49 }, () => call({ usd: 0.1 })));
    expect(roomFor(many, DECEMBER, 0.1)).toMatchObject({ ok: true });
    expect(roomFor(many, DECEMBER, 0.1001)).toMatchObject({ ok: false });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("refuses a cap of %s", (capUsd) => {
    expect(roomFor(ledger(), DECEMBER, capUsd)).toEqual({ ok: false, message: "Cannot start: a run needs a cap in US dollars above 0." });
  });
});

describe("the ledger", () => {
  it("is refused when it is not a list of calls, or a call is not whole", () => {
    expect(ledgerProblems(null)).toEqual(["the ledger is not an object"]);
    expect(ledgerProblems({ about: "x" })).toEqual(["the ledger has no list of calls"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), at: "yesterday" }] })).toEqual(["call 1: `at` is not a date and time in UTC"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), usd: -1 }] })).toEqual(["call 1: `usd` is not an amount of 0 or more"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), capUsd: 0 }] })).toEqual(["call 1: `capUsd` is not an amount above 0"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), what: "" }] })).toEqual(["call 1: `what` is empty"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), billedBy: 3 }] })).toEqual(["call 1: `billedBy` is empty"]);
    expect(ledgerProblems({ about: "x", calls: [{ ...call(), settled: "yes" }] })).toEqual(["call 1: `settled` is not true or false"]);
    expect(ledgerProblems(ledger(call(), call({ settled: false })))).toEqual([]);
  });

  it("is not read when it has a problem: a broken ledger must not pass for an empty one", () => {
    const path = join(folder, "broken.json");
    writeFileSync(path, JSON.stringify({ about: "x", calls: [{ ...call(), usd: -1 }] }));
    expect(() => readLedger(path)).toThrow("call 1: `usd` is not an amount of 0 or more");
    expect(() => readLedger(join(folder, "not-there.json"))).toThrow();
  });

  it("takes a run in before it sends anything, at its whole cap", () => {
    const path = ledgerFile(call({ usd: 1 }));
    const reserved = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1.5 }, DECEMBER);
    expect(reserved).toEqual({ at: "2026-12-20T12:00:00.000Z", what: "the eval suite", billedBy: "OpenRouter", capUsd: 1.5, usd: 1.5, settled: false });
    expect(readLedger(path).calls).toEqual([call({ usd: 1 }), reserved]);
    expect(spentInMonth(readLedger(path), DECEMBER)).toBe(2.5);
  });

  it("does not take a run in when there is no room, and leaves the file as it was", () => {
    const path = ledgerFile(call({ usd: 4 }));
    const before = readFileSync(path, "utf8");
    expect(() => reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1.5 }, DECEMBER)).toThrow("Cannot start: model spend on record for 2026-12 is $4.00");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("puts what the run spent in place of its cap when the run reports", () => {
    const path = ledgerFile(call({ usd: 1 }));
    const reserved = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1.5 }, DECEMBER);
    settle(path, reserved, 0.4321, "eval-results/a.jsonl");
    expect(readLedger(path).calls[1]).toEqual({ ...reserved, usd: 0.4321, settled: true, evidence: "eval-results/a.jsonl" });
    expect(spentInMonth(readLedger(path), DECEMBER)).toBeCloseTo(1.4321, 6);
  });

  it("records a run that spent more than its cap as it was", () => {
    const path = ledgerFile();
    const reserved = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1 }, DECEMBER);
    settle(path, reserved, 1.02);
    expect(readLedger(path).calls[0]).toMatchObject({ usd: 1.02, settled: true });
  });

  it("does not report twice, or for a run it never took in", () => {
    const path = ledgerFile();
    const reserved = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1 }, DECEMBER);
    settle(path, reserved, 0.5);
    expect(() => settle(path, reserved, 0.5)).toThrow("the ledger holds no run waiting to report as the eval suite, entered 2026-12-20T12:00:00.000Z");
    expect(() => settle(path, call({ settled: false }), -1)).toThrow("what a run spent is an amount of 0 or more");
  });

  it("keeps two runs entered in the same instant apart", () => {
    const path = ledgerFile();
    const first = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1 }, DECEMBER);
    const second = reserve(path, { what: "the eval suite", billedBy: "OpenRouter", capUsd: 1 }, DECEMBER);
    expect(second.at).not.toBe(first.at);
    settle(path, second, 0.25);
    expect(readLedger(path).calls.map((entry) => entry.settled)).toEqual([false, true]);
  });
});

describe("what a command calls", () => {
  // The five scripts enter a run and report it through these two. No test takes the first
  // four that far, because that takes a paid call: so the two are tried here, as a script uses them.
  // With a model key set they take no ledger but the repository's (test/spending-guard.test.ts),
  // and the machine that runs this may have one set.
  const names = [LEDGER_VARIABLE, ...MODEL_KEYS];
  const named = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    for (const name of names) delete process.env[name];
  });
  afterEach(() => {
    for (const name of names) {
      if (named[name] === undefined) delete process.env[name];
      else process.env[name] = named[name];
    }
  });

  it("enters a run in the ledger the variable names, and then what it spent", () => {
    const path = ledgerFile(call({ at: new Date().toISOString(), usd: 1 }));
    process.env[LEDGER_VARIABLE] = path;
    const run = startModelSpend({ what: "a trial", billedBy: "OpenRouter", capUsd: 0.5 });
    expect(readLedger(path).calls[1]).toMatchObject({ what: "a trial", billedBy: "OpenRouter", capUsd: 0.5, usd: 0.5, settled: false });
    run.settle(0.0312, "a file");
    expect(readLedger(path).calls[1]).toMatchObject({ what: "a trial", capUsd: 0.5, usd: 0.0312, settled: true, evidence: "a file" });
    expect(readLedger(path).calls).toHaveLength(2);
  });

  it("refuses, and enters nothing, when the month has no room", () => {
    const path = ledgerFile(call({ at: new Date().toISOString(), usd: 4.8 }));
    process.env[LEDGER_VARIABLE] = path;
    expect(() => checkModelBudget(0.5)).toThrow("Cannot start: model spend on record for");
    expect(() => startModelSpend({ what: "a trial", billedBy: "OpenRouter", capUsd: 0.5 })).toThrow("Cannot start: model spend on record for");
    expect(readLedger(path).calls).toHaveLength(1);
    // The control: the same ledger has room for a smaller run.
    expect(() => checkModelBudget(0.1)).not.toThrow();
  });
});

describe("the repository's own ledger", () => {
  it("is whole, and holds December's first paid run", () => {
    const own = readLedger(LEDGER_FILE);
    expect(ledgerProblems(own)).toEqual([]);
    // The measurement for task 4.2.9, approved by the owner: two calls, $0.006947 and $0.010853.
    expect(own.calls.filter((entry) => entry.at.startsWith("2026-12-20T02:5"))).toHaveLength(1);
    expect(own.calls.find((entry) => entry.at.startsWith("2026-12-20T02:5"))).toMatchObject({ billedBy: "OpenAI", usd: 0.0178, settled: true });
  });

  it("is named, with the budget, where the rule on spending is written", () => {
    const log = readFileSync("docs/governance/spend-log.md", "utf8").replace(/\s+/g, " ");
    expect(log).toContain(`$${MODEL_BUDGET_USD_A_MONTH} a month`);
    expect(log).toContain(LEDGER_FILE);
  });
});

describe("the scripts that can make a paid model call", { timeout: 120_000 }, () => {
  /** This process's environment without any key, token, secret or approval, and without the test runner's own settings. */
  function bareEnvironment(ledgerPath: string): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (/KEY|TOKEN|SECRET|APPROVAL|^VITEST|^EXECWARD/i.test(name)) continue;
      environment[name] = value;
    }
    // Nothing listens here, and the secret is made up.
    return { ...environment, EXECWARD_TEST_URL: "http://127.0.0.1:9", EXECWARD_TEST_SECRET: "made-up-".repeat(5), [LEDGER_VARIABLE]: ledgerPath };
  }
  interface Ended {
    readonly code: number | null;
    readonly output: string;
    readonly ledgerAfter: string;
  }
  function start(command: string, ledgerPath: string): Promise<Ended> {
    return new Promise((resolve) => {
      const child = spawn(command, { shell: true, env: bareEnvironment(ledgerPath) });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ code, output, ledgerAfter: readFileSync(ledgerPath, "utf8") }));
    });
  }

  const SCRIPTS = {
    "the review of our own code by another model": "npx tsx scripts/sandbox-review.ts --cap 0.01",
    "the eval suite": "npx tsx scripts/eval-suite.ts --cap 0.01 --arm direct",
    "the one-task trial of the eval": "npx tsx scripts/eval-one.ts",
    "the test app with real models": "npx tsx scripts/app-real-run.ts --cap 0.01",
    "the hosted models as the reviewer": "npx tsx scripts/hosted-reviewer.ts --cap 0.01 --out not-written.json",
    "the reviewer on known-answer writes": "npx tsx scripts/reviewer-writes.ts --cap 0.01 --out not-written.json",
  } as const;
  const names = Object.keys(SCRIPTS) as (keyof typeof SCRIPTS)[];

  // The month's budget is already spent, whenever the test runs: now, and ten minutes on,
  // so that a run started in the last minutes of a month meets a spent month either way.
  const spent = (minutesOn: number): ModelCall =>
    call({ at: new Date(Date.now() + minutesOn * 60_000).toISOString(), capUsd: MODEL_BUDGET_USD_A_MONTH, usd: MODEL_BUDGET_USD_A_MONTH });
  let full = "";
  let empty = "";
  const withNoRoom: Record<string, Ended> = {};
  const withRoom: Record<string, Ended> = {};
  let plan: Ended | undefined;

  beforeAll(async () => {
    full = ledgerFile(spent(0), spent(10));
    empty = ledgerFile();
    // One command at a time. The nine there were then, all at once, added 31 processes at their peak, one at a time
    // added 8 (measured on 2026-12-22), and they start in the suite's first seconds, when its
    // local runtimes start too and every processor is already busy. It takes longer this way:
    // 26 seconds for this file alone, where it took 6.
    for (const name of names) withNoRoom[name] = await start(SCRIPTS[name], full);
    for (const name of names) withRoom[name] = await start(SCRIPTS[name], empty);
    plan = await start("npx tsx scripts/eval-suite.ts --cap 0.01 --arm direct --dry-run", full);
    // Thirteen commands, beside whatever else the machine is doing: the usual limit for a step like this is too short.
  }, 240_000);

  it.each(names)("%s: refuses to start when the month's budget is spent, and enters nothing", (name) => {
    const ended = withNoRoom[name]!;
    expect(ended.output).toContain("Cannot start: model spend on record for");
    expect(ended.output).toContain("Nothing was sent.");
    expect(ended.code).not.toBe(0);
    expect((JSON.parse(ended.ledgerAfter) as ModelLedger).calls).toHaveLength(2);
  });

  it.each(names)("%s: with room in the budget it goes on to its other checks, and still enters nothing without a key", (name) => {
    // The control. The same command, the same bare environment, an empty ledger: it stops for
    // another reason (no key, or no approval), so the refusal above is the budget's and not theirs.
    const ended = withRoom[name]!;
    expect(ended.output).not.toContain("model spend on record");
    expect(ended.code).not.toBe(0);
    expect(JSON.parse(ended.ledgerAfter)).toEqual(ledger());
  });

  it("says when the ledger it reads is not the repository's", () => {
    expect(withNoRoom[names[0]!]!.output).toContain(`MODEL LEDGER: ${full} (not the repository's, by ${LEDGER_VARIABLE})`);
  });

  it("lets a dry run through whatever the budget: it sends nothing", () => {
    expect(plan?.output).toContain("plan: ");
    expect(plan?.output).not.toContain("model spend on record");
    expect(plan?.code).toBe(0);
  });
});
