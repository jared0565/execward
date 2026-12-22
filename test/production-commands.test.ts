/**
 * The two commands that write to production's database by name, `project:erase` and
 * `setup:github`, started for real (task G.25).
 *
 * They reach the database through Wrangler, which signs in with a file in the home
 * folder. So nothing here may depend on the command refusing: each one is started in a
 * temporary folder that holds a stand-in where the command looks for Wrangler. The
 * stand-in writes down what it was asked and answers that nothing was found. In case a
 * command ever looked for Wrangler elsewhere, it is also given no home folder, a made-up
 * token, and an address where nothing listens in place of Cloudflare's.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const NOWHERE = "http://127.0.0.1:9";
/** By its whole address: the command is started from a folder that has no packages. */
const TSX = import.meta.resolve("tsx");

const STAND_IN = `
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
appendFileSync(join(process.cwd(), "asked.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify([{ results: [], success: true, meta: { changes: 0 } }]));
`;

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "execward-command-"));
  mkdirSync(join(folder, "node_modules", "wrangler", "bin"), { recursive: true });
  writeFileSync(join(folder, "node_modules", "wrangler", "bin", "wrangler.js"), STAND_IN);
});
afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function environment(): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|^VITEST|^EXECWARD|^CLOUDFLARE|^CF_|^WRANGLER|PROXY/i.test(name)) continue;
    kept[name] = value;
  }
  return {
    ...kept,
    HOME: folder,
    USERPROFILE: folder,
    APPDATA: folder,
    XDG_CONFIG_HOME: folder,
    CLOUDFLARE_API_TOKEN: "made-up",
    CLOUDFLARE_ACCOUNT_ID: "made-up",
    CLOUDFLARE_API_BASE_URL: NOWHERE,
    HTTPS_PROXY: NOWHERE,
    HTTP_PROXY: NOWHERE,
  };
}

interface Ended {
  readonly code: number | null;
  readonly output: string;
  /** The databases the stand-in was asked to change or read, one for each statement. */
  readonly databases: readonly string[];
}

function start(script: "erase-project" | "setup-github", args: readonly string[]): Promise<Ended> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, resolve("scripts", `${script}.ts`), ...args], { cwd: folder, env: environment(), windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", fail);
    child.on("close", (code) => {
      const asked = join(folder, "asked.jsonl");
      const lines = existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : [];
      done({ code, output, databases: lines.map((line) => (JSON.parse(line) as string[])[2] ?? "") });
    });
  });
}

const ERASE = ["--project", "acme", "--yes", "--reason", "asked on 2026-12-22"];

describe("deleting a project's records, as a command (project:erase)", () => {
  it("control: a whole command reaches the database it names, and says when there is nothing to delete", async () => {
    const ended = await start("erase-project", [...ERASE, "--database", "execward-test"]);
    expect(ended.output).toContain('Nothing to delete: "execward-test" holds no log text and no queue items for project "acme"');
    expect(ended.code).toBe(0);
    expect(ended.databases.length).toBeGreaterThan(0);
    expect(new Set(ended.databases)).toEqual(new Set(["execward-test"]));
  });

  it("control: production is the database when none is named", async () => {
    const ended = await start("erase-project", ERASE);
    expect(ended.code).toBe(0);
    expect(new Set(ended.databases)).toEqual(new Set(["execward"]));
  });

  it("reads `--database=NAME` as that database, not as production", async () => {
    const ended = await start("erase-project", [...ERASE, "--database=execward-test"]);
    expect(new Set(ended.databases)).toEqual(new Set(["execward-test"]));
  });

  it("does not turn to production when the option is misspelt", async () => {
    const ended = await start("erase-project", [...ERASE, "--databse", "execward-test"]);
    expect(ended.databases).toEqual([]);
    expect(ended.output).toContain("Nothing was changed");
    expect(ended.code).toBe(2);
  });
});

describe("adding the GitHub tools and a project, as a command (setup:github)", () => {
  const SETUP = ["--yes", "--project", "acme", "--class", "internal"];

  it("control: a whole command reaches the database it names", async () => {
    const ended = await start("setup-github", [...SETUP, "--database", "execward-test"]);
    expect(ended.databases.length).toBeGreaterThan(0);
    expect(new Set(ended.databases)).toEqual(new Set(["execward-test"]));
  });

  it("does not turn to production when the database is left out after its option", async () => {
    const ended = await start("setup-github", [...SETUP, "--database"]);
    expect(ended.databases).toEqual([]);
    expect(ended.output).toContain("Nothing was changed");
    expect(ended.code).toBe(2);
  });
});
