/**
 * The commands that decide whether something may go ahead, started for real, each on a
 * folder that is in order and on ones that are not (task G.26).
 *
 * What they work out is tested elsewhere. This is about the last step: that a problem
 * found ends in an exit code that stops the workflow, and that a word the command does not
 * know is not read as "no problem".
 *
 * Each command is started in a temporary folder of its own. It is given no token and no
 * `FILE_ISSUES`, so none can reach GitHub. Every variable of git's is taken out, and git
 * gets an empty configuration: this suite also runs inside a push hook, where git's own
 * variables name this repository, and a commit made here would land in it.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditExport, type AuditRow } from "../src/audit/export";
import { auditLog, memoryAuditStore } from "../src/audit/log";

const TSX = import.meta.resolve("tsx");

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "execward-gate-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function environment(): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|^GIT|^GH_|^FILE_ISSUES$|^VITEST|^EXECWARD|^CLOUDFLARE/i.test(name)) continue;
    kept[name] = value;
  }
  return { ...kept, GIT_CONFIG_GLOBAL: join(folder, "no-git-settings"), GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: dirname(folder) };
}

function put(path: string, content: unknown): void {
  const whole = join(folder, path);
  mkdirSync(dirname(whole), { recursive: true });
  writeFileSync(whole, typeof content === "string" ? content : JSON.stringify(content));
}

function start(script: string, ...args: string[]): Promise<{ readonly code: number | null; readonly output: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, resolve("scripts", `${script}.ts`), ...args], { cwd: folder, env: environment(), windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", fail);
    child.on("close", (code) => done({ code, output }));
  });
}

describe("the supply-chain gate (check:supply-chain)", () => {
  const HASH = `sha512-${"a".repeat(86)}==`;
  const component = { name: "zod", version: "4.6.7" };
  /** A folder that is in order, but for what is given. */
  function project({ version = "4.6.7", action = `actions/checkout@${"3".repeat(40)}`, components = [component] }: { version?: string; action?: string; components?: unknown[] } = {}): void {
    put("package.json", { name: "demo", version: "1.2.3", dependencies: { zod: version } });
    put("package-lock.json", { lockfileVersion: 3, packages: { "": { dependencies: { zod: version } }, "node_modules/zod": { version: "4.6.7", resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz", integrity: HASH } } });
    put(".github/workflows/ci.yml", `jobs:\n  a:\n    steps:\n      - uses: ${action}\n`);
    put("sbom.json", { bomFormat: "CycloneDX", metadata: { component: { name: "demo", version: "1.2.3" } }, components });
  }

  it("passes a folder that is in order, with its SBOM", async () => {
    project();
    const { code, output } = await start("check-supply-chain", "--sbom", "sbom.json");
    expect(output).toContain("Supply-chain check passed");
    expect(output).toContain("SBOM sbom.json matches");
    expect(code).toBe(0);
  });

  it("stops on one dependency that is not pinned, and on one action that is not", async () => {
    project({ version: "^4.6.7" });
    expect((await start("check-supply-chain")).code).toBe(1);
    project({ action: "actions/checkout@v7" });
    const { code, output } = await start("check-supply-chain");
    expect(output).toContain("Supply-chain check failed (1)");
    expect(code).toBe(1);
  });

  it.each([
    ["given after a space", ["--sbom", "sbom.json"], "zod@4.6.7 is not in the SBOM"],
    ["given after an equals sign", ["--sbom=sbom.json"], "zod@4.6.7 is not in the SBOM"],
    ["left out after its option", ["--sbom"], "--sbom"],
    ["given with a misspelt option", ["--sbomb", "sbom.json"], "--sbomb"],
  ])("does not pass an SBOM that is wrong: the file %s", async (_, args, says) => {
    project({ components: [] });
    const { code, output } = await start("check-supply-chain", ...args);
    expect(output).toContain(says);
    expect(output).not.toContain("check passed");
    expect(code).toBe(1);
  });
});

describe("the daily advisory check", () => {
  const advisory = (severity: string) => ({ name: "left-pad", severity, via: [{ source: 1, name: "left-pad", title: "A flaw", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity }], fixAvailable: true });
  const counts = (extra: Record<string, number> = {}) => ({ vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0, ...extra } });

  it("passes a clean report, and one with nothing critical", async () => {
    put("audit.json", { auditReportVersion: 2, vulnerabilities: {}, metadata: counts() });
    const clean = await start("advisory-check", "audit.json");
    expect(clean.output).toContain("No known advisories");
    expect(clean.code).toBe(0);
    put("audit.json", { auditReportVersion: 2, vulnerabilities: { "left-pad": advisory("high") }, metadata: counts({ high: 1, total: 1 }) });
    expect((await start("advisory-check", "audit.json")).code).toBe(0);
  });

  it("stops on one critical advisory", async () => {
    put("audit.json", { auditReportVersion: 2, vulnerabilities: { "left-pad": advisory("critical") }, metadata: counts({ critical: 1, total: 1 }) });
    const { code, output } = await start("advisory-check", "audit.json");
    expect(output).toContain("1 critical advisory(ies): patch within 72 hours.");
    expect(code).toBe(1);
  });

  it("stops when it is given no report, or one that is an error", async () => {
    expect(await start("advisory-check")).toMatchObject({ code: 1, output: expect.stringContaining("Usage") });
    put("audit.json", { error: { code: "ENOTFOUND" } });
    expect(await start("advisory-check", "audit.json")).toMatchObject({ code: 1, output: expect.stringContaining("could not run") });
  });
});

describe("the check at a fixed point (cloudflare:due -- --required)", () => {
  function git(...args: string[]): string {
    const run = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: folder, env: environment(), encoding: "utf8" });
    if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.stderr}`);
    return run.stdout.trim();
  }
  const SOURCE = Array.from({ length: 30 }, (_, n) => `export const value${n} = ${n};`).join("\n");

  /** A repository whose whole suite passed on the commit it stands at. */
  function proven(record: Record<string, unknown> = {}): void {
    git("init", "--quiet");
    put("src/executor/part.ts", SOURCE);
    put("package-lock.json", { packages: { "node_modules/wrangler": { version: "4.173.0" }, "node_modules/workerd": { version: "1.1.0" }, "node_modules/miniflare": { version: "5.1.0" } } });
    git("add", ".");
    git("commit", "--quiet", "--message", "proven");
    // The repository made here, and not the one these tests are in.
    expect(git("rev-list", "--count", "HEAD")).toBe("1");
    put("docs/governance/cloudflare-proofs.json", {
      proofs: [{ at: new Date(Date.now() - 60_000).toISOString(), commit: git("rev-parse", "HEAD"), scope: "whole", result: "passed", sandboxes: 100, approval: "for a test" }],
      owed: [],
      ...record,
    });
  }

  it("lets a release go ahead when the whole suite passed on the code as it stands", async () => {
    proven();
    const { code, output } = await start("cloudflare-due", "--required");
    expect(output).toContain("Nothing stands in the way");
    expect(code).toBe(0);
  });

  it("stops it when a run is owed, when the code has changed, and when the record is damaged", async () => {
    proven({ owed: [{ since: "2026-12-20", why: "a change", answer: "Defer", words: "Defer" }] });
    expect(await start("cloudflare-due", "--required")).toMatchObject({ code: 1, output: expect.stringContaining("a run is owed since 2026-12-20") });
    put("docs/governance/cloudflare-proofs.json", { proofs: [], owed: [{ since: "2026-12-20" }] });
    expect(await start("cloudflare-due", "--required")).toMatchObject({ code: 1, output: expect.stringContaining("is not well formed") });
  });

  it("stops on an option it does not know: a misspelt --required is not a yes", async () => {
    proven({ owed: [{ since: "2026-12-20", why: "a change", answer: "Defer", words: "Defer" }] });
    const { code, output } = await start("cloudflare-due", "--requird");
    expect(output).toContain("--requird");
    expect(code).toBe(1);
  });

  it("counts a file that was moved out of the sandbox's folder as a change to it", async () => {
    proven();
    mkdirSync(join(folder, "docs", "old"), { recursive: true });
    git("mv", "src/executor/part.ts", "docs/old/part.ts");
    expect(await start("cloudflare-due")).toMatchObject({ code: 0, output: expect.stringContaining("the sandbox changed: src/executor/part.ts") });
    expect((await start("cloudflare-due", "--required")).code).toBe(1);
  });
});

describe("checking a copy of the audit log (audit:export -- --check FILE)", () => {
  async function copy(change: (content: string) => string = (content) => content): Promise<void> {
    const store = memoryAuditStore();
    const log = auditLog(store, () => Date.UTC(2026, 11, 22, 9));
    for (const run of ["run-1", "run-2"]) await log.record({ kind: "run_started", runId: run, project: "acme", body: { script: run } });
    const rows = store.entries.map((entry): AuditRow => ({ seq: entry.seq, at: entry.at, kind: entry.kind, run_id: entry.runId, project: entry.project, security: entry.security ? 1 : 0, content: entry.content, content_hash: entry.contentHash, prev_hash: entry.prevHash, hash: entry.hash }));
    const anchor = await store.anchor();
    put("copy.json", change(JSON.stringify(await auditExport(rows, anchor, "a test"))));
  }

  it("passes a copy that is whole, and stops on one that was changed", async () => {
    await copy();
    expect(await start("export-audit", "--check", "copy.json")).toMatchObject({ code: 0, output: expect.stringContaining("The chain verifies: 2 entries") });
    await copy((content) => content.replace('"runId":"run-1"', '"runId":"run-9"'));
    expect(await start("export-audit", "--check", "copy.json")).toMatchObject({ code: 1, output: expect.stringContaining("THE CHAIN DOES NOT VERIFY") });
  });
});
