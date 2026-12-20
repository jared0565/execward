/**
 * Every command that reaches the test Worker on Cloudflare refuses to start without
 * the project owner's approval (task G.17).
 *
 * Each command is started here for real. It is given no approval, no model key, and
 * an address where nothing listens in place of the test Worker's, so a command that
 * lost its guard still cannot reach Cloudflare, or a model, from this test.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { LEDGER_VARIABLE } from "../scripts/model-budget";
import { APPROVAL_VARIABLE } from "../scripts/paid-run";

// Three of these commands can also call a paid model, and look at the month's budget for
// model spend before anything else (task G.22). They are given an empty ledger of their
// own, so that what this test shows does not turn on how much the repository's holds.
const EMPTY_LEDGER = join(mkdtempSync(join(tmpdir(), "execward-paid-run-ledger-")), "ledger.json");
writeFileSync(EMPTY_LEDGER, `${JSON.stringify({ about: "for a test", calls: [] })}\n`);

/** This process's environment without any key, token, secret or approval, and without the test runner's own settings. */
function bareEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|APPROVAL|^VITEST|^EXECWARD/i.test(name)) continue;
    environment[name] = value;
  }
  // Nothing listens here, and the secret is made up.
  return { ...environment, EXECWARD_TEST_URL: "http://127.0.0.1:9", EXECWARD_TEST_SECRET: "made-up-".repeat(5), [LEDGER_VARIABLE]: EMPTY_LEDGER, ...extra };
}

interface Ended {
  readonly code: number | null;
  readonly output: string;
}

function start(command: string, extra: Record<string, string> = {}): Promise<Ended> {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, env: bareEnvironment(extra) });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code, output }));
  });
}

const TODAY = new Date().toISOString().slice(0, 10);

const REACH_CLOUDFLARE = {
  "the deployed tests": "npx vitest run --config vitest.deployed.config.ts",
  "the latency measurement": "npx tsx scripts/measure-latency.ts 5",
  "the adversarial suite on Cloudflare": "npx tsx scripts/adversarial-real.ts",
  "the test app with real models": "npx tsx scripts/app-real-run.ts --cap 0.01",
  "the eval suite, when its scripts run on Cloudflare": "npx tsx scripts/eval-suite.ts --cap 0.01 --arm code",
  "the eval suite, with the code tool beside the wrapped tools": "npx tsx scripts/eval-suite.ts --cap 0.01 --arm both",
} as const;

const ended: Record<string, Ended> = {};

beforeAll(async () => {
  const commands: Record<string, [string, Record<string, string>?]> = {
    ...Object.fromEntries(Object.entries(REACH_CLOUDFLARE).map(([name, command]) => [name, [command]])),
    "eval: direct arm, plan only": ["npx tsx scripts/eval-suite.ts --cap 0.01 --arm direct --dry-run"],
    "eval: code arm, plan only": ["npx tsx scripts/eval-suite.ts --cap 0.01 --arm code --dry-run"],
    "the sandbox part": ["npm run test:deployed:sandbox"],
    "the whole suite": ["npm run test:deployed"],
    "latency: usual size, approved": ["npx tsx scripts/measure-latency.ts", { [APPROVAL_VARIABLE]: `${TODAY} a made-up approval for this test` }],
    "latency: small, approved": ["npx tsx scripts/measure-latency.ts 5", { [APPROVAL_VARIABLE]: `${TODAY} a made-up approval for this test` }],
  };
  await Promise.all(
    Object.entries(commands).map(async ([name, [command, extra]]) => {
      ended[name] = await start(command, extra);
    }),
  );
}, 240_000);

describe("a command that reaches the test Worker on Cloudflare", () => {
  it.each(Object.keys(REACH_CLOUDFLARE))("%s: does not start without the approval, and says how to get it", (name) => {
    const { code, output } = ended[name]!;
    expect(output).toContain("Not started.");
    expect(output).toContain("needs the project owner's approval, for this run, in their words");
    expect(output).toContain(`${APPROVAL_VARIABLE}="${TODAY} Run (Recommended)"`);
    expect(code).toBe(1);
  });

  it.each(Object.keys(REACH_CLOUDFLARE))("%s: refuses before it reaches anything", (name) => {
    // Had it gone on, it would have met the address where nothing listens, or the missing model key.
    expect(ended[name]!.output).not.toMatch(/fetch failed|ECONNREFUSED|is not set|Missing|answered \d/i);
  });
});

describe("the two sizes of a run of the deployed tests", () => {
  it("the sandbox part says it is the smaller one, and refuses without the approval like the rest", () => {
    const { code, output } = ended["the sandbox part"]!;
    expect(output).toContain("Not started. The sandbox part of the deployed tests would make about 65 sandboxes on Cloudflare.");
    expect(code).toBe(1);
  });

  it("the whole suite says it is the larger one", () => {
    const { code, output } = ended["the whole suite"]!;
    expect(output).toContain("Not started. The deployed tests would make about 100 sandboxes on Cloudflare.");
    expect(code).toBe(1);
  });
});

describe("what needs no approval", () => {
  it("the eval suite's plan, and its arm that runs nothing on Cloudflare", () => {
    expect(ended["eval: direct arm, plan only"]).toMatchObject({ code: 0 });
    expect(ended["eval: code arm, plan only"]).toMatchObject({ code: 0 });
    expect(ended["eval: code arm, plan only"]!.output).toContain("plan:");
    expect(ended["eval: code arm, plan only"]!.output).not.toContain("Not started.");
  });
});

describe("the latency measurement, once approved", () => {
  it("refuses a size that the test Worker's cap for a day cannot hold, before it reaches anything", () => {
    const { code, output } = ended["latency: usual size, approved"]!;
    expect(output).toContain("Not started. 40 samples of each case would make 462 sandboxes, and the test Worker makes at most 300 a day. Give 25 samples or fewer: npm run measure:latency -- 25");
    expect(output).not.toMatch(/fetch failed|ECONNREFUSED/i);
    expect(code).toBe(1);
  });

  it("refuses a test Worker that gives no count of its sandboxes", () => {
    // The address where nothing listens stands in for a test Worker that is older than its cap.
    const { code, output } = ended["latency: small, approved"]!;
    expect(output).toContain("Not started. The test Worker on Cloudflare did not give its count of sandboxes");
    expect(code).toBe(1);
  });
});
