/**
 * The five scripts that can call a paid model do what was typed, or do not start (task
 * G.27). The first four used to pass over what it did not understand: a misspelt `--dry-run` was a
 * paid run, and `--cap=0.25` was a cap of one dollar.
 *
 * Each script is started for real, with no key in reach, so none can pay for anything,
 * whatever it makes of its options. It is also given a ledger of its own and an address
 * where nothing listens in place of the test Worker's.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commandOptions, paidCommandOptions } from "../scripts/command-options";
import { LEDGER_VARIABLE, type ModelCall } from "../scripts/model-budget";
import { buildWorld } from "../src/eval/fixtures/world";
import { buildGithubTasks } from "../src/eval/tasks/github-tasks";

const folder = mkdtempSync(join(tmpdir(), "execward-paid-options-"));
afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let ledgers = 0;
/** A ledger of its own for each start. `spentUsd` is what the month has used. */
function ledgerWith(spentUsd: number): string {
  const path = join(folder, `ledger-${++ledgers}.json`);
  const calls: ModelCall[] = spentUsd === 0 ? [] : [{ at: new Date().toISOString(), what: "an earlier run", billedBy: "OpenAI", capUsd: spentUsd, usd: spentUsd, settled: true }];
  writeFileSync(path, `${JSON.stringify({ about: "for a test", calls })}\n`);
  return path;
}

interface Ended {
  readonly code: number | null;
  readonly output: string;
}

async function start(script: string, args: readonly string[], spentUsd = 0): Promise<Ended> {
  const ledger = ledgerWith(spentUsd);
  const before = readFileSync(ledger, "utf8");
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/KEY|TOKEN|SECRET|APPROVAL|^VITEST|^EXECWARD/i.test(name)) environment[name] = value;
  }
  const ended = await new Promise<Ended>((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", `scripts/${script}.ts`, ...args], {
      env: { ...environment, EXECWARD_TEST_URL: "http://127.0.0.1:9", EXECWARD_TEST_SECRET: "made-up-".repeat(5), [LEDGER_VARIABLE]: ledger },
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", fail);
    child.on("close", (code) => done({ code, output }));
  });
  // Whatever it did, it entered no run.
  expect(readFileSync(ledger, "utf8")).toBe(before);
  return ended;
}

describe("a script that can call a paid model, given an option it does not know", () => {
  it.each([
    ["sandbox-review", ["--cap", "0.01", "--dry-rn"], "--dry-rn"],
    ["eval-suite", ["--cap", "0.01", "--arm", "direct", "--dry-rn"], "--dry-rn"],
    // These two have no rehearsal at all, so the word must not be taken for one.
    ["eval-one", ["--dry-run"], "--dry-run"],
    ["app-real-run", ["--cap", "0.01", "--dry-run"], "--dry-run"],
    ["hosted-reviewer", ["--cap", "0.01", "--out", "not-written.json", "--dry-rn"], "--dry-rn"],
  ])("%s does not go on to a paid run", async (script, args, word) => {
    const { code, output } = await start(script, args);
    expect(output).toContain("Cannot start: Unknown option");
    expect(output).toContain(word);
    expect(output).toContain("Nothing was sent.");
    // It stopped on the option, and not only because this test has no key and no approval.
    expect(output).not.toMatch(/API_KEY|approval/i);
    expect(code).toBe(1);
  });
});

describe("a cap or a choice written with an equals sign is the one that is used", () => {
  it("app-real-run: `--cap=0.25` is 25 cents, not the usual dollar", async () => {
    // $4.50 of the month's $5 is spent: 25 cents fit, a dollar does not.
    const { output } = await start("app-real-run", ["--cap=0.25"], 4.5);
    expect(output).not.toContain("model spend on record");
    expect(output).toContain("needs the project owner's approval");
    const dollar = await start("app-real-run", [], 4.5);
    expect(dollar.output).toContain("this run could spend up to $1.00 more");
  });

  it("eval-suite: `--only=ID` is that one task, not all of them", async () => {
    const tasks = buildGithubTasks(buildWorld());
    expect((await start("eval-suite", ["--cap", "1", "--dry-run"])).output).toContain(`= ${tasks.length} tasks x`);
    expect((await start("eval-suite", ["--cap", "1", `--only=${tasks[1]?.id}`, "--dry-run"])).output).toContain("= 1 tasks x");
    // The plan is all that a rehearsal does: it asks for no key.
    expect(await start("eval-suite", ["--cap", "1", "--dry-run"])).toMatchObject({ code: 0, output: expect.not.stringContaining("API_KEY") });
    expect((await start("eval-suite", ["--cap", "1", "--only", `${tasks[0]?.id}`, "--only", `${tasks[1]?.id}`, "--dry-run"])).output).toContain("= 2 tasks x");
  });
});

describe("a choice that makes no sense by itself is not paid for", () => {
  it("eval-suite: --resume does not start the whole suite again when its file is not there", async () => {
    const missing = join(folder, "not-there.jsonl");
    for (const args of [["--resume", "--out", missing], ["--resume"]]) {
      const { code, output } = await start("eval-suite", ["--cap", "0.01", "--arm", "direct", ...args]);
      expect(output).toContain("Cannot resume");
      expect(output).not.toContain("API_KEY");
      expect(code).toBe(1);
    }
  });

  it("sandbox-review: --recheck and --wiring do not turn into the first review", async () => {
    expect(await start("sandbox-review", ["--cap", "1", "--recheck", "--dry-run"])).toMatchObject({ code: 1, output: expect.stringContaining("--recheck goes with --writes") });
    expect(await start("sandbox-review", ["--cap", "1", "--writes", "--wiring", "--dry-run"])).toMatchObject({ code: 1, output: expect.stringContaining("--wiring goes with --writes --recheck") });
  });

  it("control: the whole forms still print what they would do, and send nothing", async () => {
    const review = await start("sandbox-review", ["--cap", "5", "--writes", "--recheck", "--wiring", "--dry-run"]);
    expect(review.output).toMatch(/files, about \d+ input tokens/);
    expect(review.code).toBe(0);
  });
});

describe("the options of a paid script", () => {
  it("may give an option more than once only where that means something", () => {
    const known = { values: ["cap"], lists: ["arm"], flags: ["golden"] } as const;
    const options = commandOptions(["--arm", "code", "--cap", "1", "--arm=direct"], known);
    expect([options.value("cap"), options.list("arm"), options.flag("golden")]).toEqual(["1", ["code", "direct"], false]);
    expect(commandOptions([], known).list("arm")).toEqual([]);
    expect(() => commandOptions(["--arm", "code", "--arm="], known)).toThrow("--arm was given no value");
    expect(() => paidCommandOptions(["--cap", "1", "--cap", "2"], known)).toThrow("Cannot start: --cap was given 2 times. Nothing was sent.");
  });
});
