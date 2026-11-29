/**
 * The check runner in a real Cloudflare container (task 3.2.1, FR-37): a
 * made-up project's tests are run, and a failing test is reported as failing.
 * Against the deployed test Worker only; see sandbox.deployed.ts for where the
 * address and the secret come from.
 *
 * Each case starts one small container for a few seconds. The project owner
 * approved this on 2026-11-29 under a cap of $2 a month.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function setting(name: string, file: string): string {
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv.trim();
  const path = join(homedir(), ".execward", file);
  if (!existsSync(path)) throw new Error(`set ${name}, or create ${path}`);
  return readFileSync(path, "utf8").trim();
}

const URL_BASE = setting("EXECWARD_TEST_URL", "test-worker-url");
const SECRET = setting("EXECWARD_TEST_SECRET", "test-worker-secret");

async function checks(files: unknown, stepSeconds?: number): Promise<readonly { name: string; passed: boolean }[]> {
  const response = await fetch(`${URL_BASE}/checks`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ files, ...(stepSeconds === undefined ? {} : { stepSeconds }) }) });
  if (!response.ok) throw new Error(`the test Worker answered ${response.status}`);
  return ((await response.json()) as { results: { name: string; passed: boolean }[] }).results;
}

const manifest = (scripts: Record<string, string>) => JSON.stringify({ name: "fixture", private: true, scripts });
const test = (expected: number) => `const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../src/add.js");\ntest("adds", () => { assert.strictEqual(add(2, 2), ${expected}); });\n`;
const SOURCE = "exports.add = (a, b) => a + b;\n";

// Starting a container takes a while the first time.
const SLOW = { timeout: 240_000 };

describe("a project's checks in a real container (FR-37)", () => {
  it("passes a change whose tests pass", SLOW, async () => {
    expect(await checks({ "package.json": manifest({ test: "node --test" }), "src/add.js": SOURCE, "test/add.test.js": test(4) })).toEqual([{ name: "tests", passed: true }]);
  });

  it("reports a change with a failing test as not passed", SLOW, async () => {
    expect(await checks({ "package.json": manifest({ test: "node --test" }), "src/add.js": SOURCE, "test/add.test.js": test(5) })).toEqual([{ name: "tests", passed: false }]);
  });

  it("runs the linter too, and stops when it fails", SLOW, async () => {
    const files = { "src/add.js": SOURCE, "test/add.test.js": test(4), "lint.js": 'process.exit(require("node:fs").readFileSync("src/add.js", "utf8").includes("var ") ? 1 : 0);\n' };
    expect(await checks({ ...files, "package.json": manifest({ test: "node --test", lint: "node lint.js" }) })).toEqual([
      { name: "lint", passed: true },
      { name: "tests", passed: true },
    ]);
    expect(await checks({ ...files, "src/add.js": "var x = 1;\n" + SOURCE, "package.json": manifest({ test: "node --test", lint: "node lint.js" }) })).toEqual([{ name: "lint", passed: false }]);
  });

  it("stops a test that hangs", SLOW, async () => {
    expect(await checks({ "package.json": manifest({ test: "node hang.js" }), "hang.js": "setInterval(() => {}, 1000);\n" }, 5)).toEqual([{ name: "tests", passed: false }]);
  });

  it("gives the tests no way out to the Internet", SLOW, async () => {
    // The test passes only if the request fails.
    const probe = 'fetch("https://example.com/", { signal: AbortSignal.timeout(8000) }).then(() => process.exit(1), () => process.exit(0));\n';
    expect(await checks({ "package.json": manifest({ test: "node probe.js" }), "probe.js": probe }, 30)).toEqual([{ name: "tests", passed: true }]);
  });

  it("refuses a request without the secret", async () => {
    const response = await fetch(`${URL_BASE}/checks`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });
});
