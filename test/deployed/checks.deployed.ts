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

interface GateReply {
  readonly status: string;
  readonly code?: string;
  readonly sent: number;
  readonly newDependencies?: readonly string[];
}

/** One made-up run through the product's own gate, with the real container behind it. */
async function gate(body: { base: Record<string, string>; files: Record<string, string>; branch: string; allow?: string[] }): Promise<GateReply> {
  const response = await fetch(`${URL_BASE}/code-gate`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`the test Worker answered ${response.status}`);
  return (await response.json()) as GateReply;
}

describe("the code-write gate with the real runner behind it (FR-37, task 3.2.1)", () => {
  const BASE = { "package.json": manifest({ test: "node --test" }), "src/add.js": SOURCE, "test/add.test.js": test(4) };

  it("sends a change whose tests pass", SLOW, async () => {
    expect(await gate({ base: BASE, files: { "src/add.js": "exports.add = (a, b) => b + a;\n" }, branch: "execward/tidy" })).toEqual({ status: "committed", sent: 1 });
  });

  it("never sends a change with a failing test", SLOW, async () => {
    // The change breaks the function. The project's own test, untouched, catches it.
    expect(await gate({ base: BASE, files: { "src/add.js": "exports.add = (a, b) => a - b;\n" }, branch: "execward/break" })).toEqual({ status: "dropped", code: "assertion_failed", sent: 0 });
  });

  it("drops a write to the default branch without starting a container", { timeout: 30_000 }, async () => {
    expect(await gate({ base: BASE, files: { "src/add.js": SOURCE }, branch: "main" })).toEqual({ status: "dropped", code: "policy_denied", sent: 0 });
  });

  it("holds a change that adds a listed dependency, after its tests pass with the dependency installed", SLOW, async () => {
    const uses = 'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst ms = require("ms");\ntest("uses the package", () => { assert.strictEqual(ms("1s"), 1000); });\n';
    const files = { "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "node --test" }, dependencies: { ms: "2.1.3" } }), "test/ms.test.js": uses };
    expect(await gate({ base: BASE, files, branch: "execward/add-ms", allow: ["npm:ms"] })).toEqual({ status: "held", newDependencies: ["npm:ms"], sent: 0 });
    // The same change where the dependency is not on the list: dropped, and nothing is installed.
    expect(await gate({ base: BASE, files, branch: "execward/add-ms", allow: [] })).toEqual({ status: "dropped", code: "policy_denied", sent: 0 });
  });
});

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

  // The project owner's choice of 2026-11-29: file names with the brackets web projects use.
  const bracketed = (expected: number) => ({
    "package.json": manifest({ test: "node --test" }),
    "src/app/[id]/(shop)/[[...slug]]/add.js": SOURCE,
    "test/[id]/add.test.js": `const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../../src/app/[id]/(shop)/[[...slug]]/add.js");\ntest("adds", () => { assert.strictEqual(add(2, 2), ${expected}); });\n`,
  });

  it("writes and runs a project whose file names have square and round brackets", SLOW, async () => {
    expect(await checks(bracketed(4))).toEqual([{ name: "tests", passed: true }]);
  });

  it("really ran that project's test: the same files with a wrong answer do not pass", SLOW, async () => {
    expect(await checks(bracketed(5))).toEqual([{ name: "tests", passed: false }]);
  });

  it("gives the tests no way out to the Internet", SLOW, async () => {
    // The test passes only if the request fails.
    const probe = 'fetch("https://example.com/", { signal: AbortSignal.timeout(8000) }).then(() => process.exit(1), () => process.exit(0));\n';
    expect(await checks({ "package.json": manifest({ test: "node probe.js" }), "probe.js": probe }, 30)).toEqual([{ name: "tests", passed: true }]);
  });

  // The project owner's choice of 2026-11-29: the registry only, install scripts off.
  const withDependency = (scripts: Record<string, string>, dependencies: Record<string, string> = { ms: "2.1.3" }) => JSON.stringify({ name: "fixture", private: true, scripts, dependencies });

  it("installs a project's dependencies from the npm registry, then runs its tests", SLOW, async () => {
    const uses = 'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst ms = require("ms");\ntest("uses the package", () => { assert.strictEqual(ms("1s"), 1000); });\n';
    expect(await checks({ "package.json": withDependency({ test: "node --test" }), "test/ms.test.js": uses })).toEqual([
      { name: "install", passed: true },
      { name: "tests", passed: true },
    ]);
  });

  it("runs no install script", SLOW, async () => {
    // If any install script ran, the marker file would exist and the test would fail.
    const scripts = { test: "node check.js", preinstall: "node mark.js", install: "node mark.js", postinstall: "node mark.js", prepare: "node mark.js" };
    const files = { "package.json": withDependency(scripts), "mark.js": 'require("node:fs").writeFileSync("marker", "ran");\n', "check.js": 'process.exit(require("node:fs").existsSync("marker") ? 1 : 0);\n' };
    expect(await checks(files)).toEqual([
      { name: "install", passed: true },
      { name: "tests", passed: true },
    ]);
  });

  it("lets a project that installs read the registry and reach nothing else", SLOW, async () => {
    // Exits 0 only if: another host cannot be reached, a write to the registry is refused, and a read of it works.
    const probe = [
      "const limit = () => AbortSignal.timeout(10000);",
      "(async () => {",
      '  const other = await fetch("https://example.com/", { signal: limit() }).then(() => "reached", () => "blocked");',
      '  const write = await fetch("https://registry.npmjs.org/ms", { method: "PUT", body: "{}", signal: limit() }).then((r) => r.status, () => 0);',
      '  const read = await fetch("https://registry.npmjs.org/ms/2.1.3", { signal: limit() }).then((r) => r.status, () => 0);',
      '  process.exit(other === "blocked" && write === 403 && read === 200 ? 0 : 1);',
      "})();",
    ].join("\n");
    expect(await checks({ "package.json": withDependency({ test: "node probe.js" }), "probe.js": probe }, 60)).toEqual([
      { name: "install", passed: true },
      { name: "tests", passed: true },
    ]);
  });

  it("reports a dependency that does not exist as an install that did not pass", SLOW, async () => {
    expect(await checks({ "package.json": withDependency({ test: "node --test" }, { "execward-no-such-package-zz9": "1.0.0" }) })).toEqual([{ name: "install", passed: false }]);
  });

  it("refuses a request without the secret", async () => {
    expect((await fetch(`${URL_BASE}/code-gate`, { method: "POST", body: "{}" })).status).toBe(401);
    const response = await fetch(`${URL_BASE}/checks`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });
});
