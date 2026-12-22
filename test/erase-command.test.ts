/**
 * What the command that deletes a project's records does with what it is given
 * (FR-21, task G.25). The database is a local SQLite one with this repository's own
 * migrations; nothing here can reach Cloudflare. The command as it is started is in
 * ./production-commands.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BadCommand, commandOptions, databaseNamed } from "../scripts/command-options";
import { readReply } from "../scripts/d1-command";
import { eraseCommand } from "../scripts/erase-command";
import { auditLog, d1AuditStore } from "../src/audit/log";
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue } from "../src/console/escalations";
import { cliDatabase, type SqlRunner } from "../src/storage/cli-database";
import { d1EscalationStore } from "../src/storage/d1-stores";

const START = Date.UTC(2026, 11, 22, 9);
const HOUR = 3_600_000;

/** A database with two projects in it, and the command aimed at it. Which database each start asked for is kept. */
async function world() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").sort()) sqlite.exec(readFileSync(join("migrations", file), "utf8"));
  const sql: SqlRunner = async (text) => {
    const statement = sqlite.prepare(text);
    if (/^\s*SELECT|\bRETURNING\b/i.test(text)) return { results: statement.all(...([] as SQLInputValue[])), changes: 0 };
    return { results: [], changes: Number(statement.run().changes) };
  };
  let now = START;
  let ids = 0;
  const db = cliDatabase(sql);
  const audit = d1AuditStore(db);
  const log = auditLog(audit, () => now);
  const queue = escalationQueue({ store: d1EscalationStore(db), control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }), audit: log, now: () => now, newId: () => `item${String(++ids).padStart(4, "0")}aBcDeFgHiJkLmN` });
  for (const project of ["acme", "other"]) {
    await log.record({ kind: "run_started", runId: `run-${project}`, project, body: { script: `text of ${project}` } });
    await queue.raise({ trigger: "repeated_failure", project, runId: `run-${project}`, error: { code: "script_error", message: `error of ${project}` } });
  }
  now += 5 * HOUR;
  await queue.expire();

  const asked: string[] = [];
  const said: string[] = [];
  const everything = (): string => JSON.stringify([sqlite.prepare("SELECT * FROM audit_log ORDER BY seq").all(), sqlite.prepare("SELECT * FROM escalations ORDER BY id").all()]);
  const command = (...args: string[]): Promise<number> => eraseCommand(args, { runnerFor: (database) => (asked.push(database), sql), now: () => now, say: (line) => void said.push(line) });
  return { command, asked, said, everything, queue, log };
}

describe("the command that deletes a project's records", () => {
  it("deletes the project's text and closed queue items, leaves the other project's, and writes down why", async () => {
    const { command, asked, said, everything } = await world();
    expect(everything()).toContain("text of acme");
    expect(await command("--reason", "asked on 2026-12-22", "--yes", "--project", "acme")).toBe(0);
    expect(asked).toEqual(["execward"]);
    expect(said[0]).toMatch(/^DELETED\. Project "acme" on "execward": the text of [1-9]\d* audit log entries and 1 queue items\.$/);
    expect(everything()).not.toMatch(/(text|error) of acme/);
    expect(everything()).toContain("text of other");
    expect(everything()).toContain("error of other");
    expect(everything()).toContain("asked on 2026-12-22");
  });

  it("keeps what an earlier deletion of the same project wrote down, and finds nothing left to delete", async () => {
    const { command, said, everything, log } = await world();
    expect(await command("--project", "acme", "--yes", "--reason", "first request")).toBe(0);
    const after = everything();
    said.length = 0;
    expect(await command("--project", "acme", "--yes", "--reason", "second request")).toBe(0);
    expect(said[0]).toMatch(/^Nothing to delete: /);
    expect(everything()).toBe(after);
    // Work done since then goes, and only that.
    await log.record({ kind: "run_started", runId: "run-3", project: "acme", body: { script: "text of acme" } });
    expect(await command("--project", "acme", "--yes", "--reason", "third request")).toBe(0);
    expect(said.at(-2)).toBe('DELETED. Project "acme" on "execward": the text of 1 audit log entries and 0 queue items.');
    expect(everything()).not.toContain("text of acme");
    expect(everything()).toContain("first request");
    expect(everything()).toContain("third request");
  });

  it("changes nothing without --yes, and asks no database", async () => {
    const { command, asked, said, everything } = await world();
    const before = everything();
    expect(await command("--project", "acme", "--reason", "asked")).toBe(2);
    expect(asked).toEqual([]);
    expect(everything()).toBe(before);
    expect(said.join("\n")).toContain("It cannot be undone");
  });

  it.each([["execward-test"], ["execward"]])("prints, without --yes, a command for the database it was asked about: %s", async (database) => {
    const { command, asked, said } = await world();
    await command("--project", "acme", "--database", database);
    const printed = said.find((line) => line.startsWith("To go ahead: npm run project:erase -- "))?.split(" -- ")[1] ?? "";
    // The printed command, given back as it stands, goes to that database and no other.
    expect(await command(...(printed.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replaceAll('"', "")))).toBe(0);
    expect(asked).toEqual([database]);
  });

  it.each([
    ["a misspelt --database", ["--databse", "execward-test"], "--databse"],
    ["--database with nothing after it", ["--database"], "--database"],
    ["--database with an empty name", ["--database="], "--database was given no value"],
    ["--database with another option after it", ["--database", "--project"], "--database"],
    ["--database twice", ["--database", "execward-test", "--database", "execward"], "--database was given 2 times"],
    ["a database name that is an option of Wrangler's", ["--database=--remote"], "the database name is not valid"],
    ["a database name with a space in it", ["--database", "execward test"], "the database name is not valid"],
    ["another project named as well", ["--project", "other"], "--project was given 2 times"],
    ["a word that belongs to no option", ["other"], "other"],
    ["--yes with a value", ["--yes=no"], "--yes"],
  ])("does not start on %s", async (_, extra, reason) => {
    const { command, asked, said, everything } = await world();
    const before = everything();
    expect(await command("--project", "acme", "--yes", "--reason", "asked", ...extra)).toBe(2);
    expect(asked).toEqual([]);
    expect(everything()).toBe(before);
    expect(said[0]).toMatch(/^Not started: .*\. Nothing was changed\.$/);
    expect(said[0]).toContain(reason);
  });

  it("does not take --yes as the reason and as the go-ahead", async () => {
    const { command, asked } = await world();
    expect(await command("--project", "acme", "--reason", "--yes")).toBe(2);
    expect(asked).toEqual([]);
  });

  it("does not start without a project", async () => {
    const { command, asked, said } = await world();
    expect(await command("--yes", "--reason", "asked")).toBe(2);
    expect(said[0]).toBe("Not started: no project was named. Nothing was changed.");
    expect(asked).toEqual([]);
  });

  it("is refused without a reason, and while an item of the project is open", async () => {
    const { command, said, everything, queue } = await world();
    const before = everything();
    expect(await command("--project", "acme", "--yes")).toBe(1);
    expect(said.at(-1)).toContain("Not deleted: a reason is required");
    expect(everything()).toBe(before);
    await queue.raise({ trigger: "security_exception", project: "acme", runId: "run-2" });
    const withOpen = everything();
    expect(await command("--project", "acme", "--yes", "--reason", "asked")).toBe(1);
    expect(said.at(-1)).toContain("still waiting in the queue");
    expect(everything()).toBe(withOpen);
  });

  it("does not call a fault a refusal", async () => {
    const broken = eraseCommand(["--project", "acme", "--yes", "--reason", "asked"], { runnerFor: () => async () => Promise.reject(new Error("no connection")), now: () => START, say: () => undefined });
    await expect(broken).rejects.toThrow("no connection");
  });
});

describe("the options of a command that changes production's database", () => {
  const known = { values: ["name"], flags: ["yes"] } as const;

  it("takes a value after a space or after an equals sign, in any order", () => {
    for (const args of [["--name", "a b", "--yes"], ["--yes", "--name=a b"]]) {
      const options = commandOptions(args, known);
      expect([options.value("name"), options.flag("yes")]).toEqual(["a b", true]);
    }
  });

  it("says when an option was not given", () => {
    const options = commandOptions([], known);
    expect([options.value("name"), options.flag("yes")]).toEqual([undefined, false]);
  });

  it("refuses with a reason of one line", () => {
    for (const args of [["--name"], ["--name", "--yes"], ["--other"], ["word"], ["--yes", "--yes"], ["-y"]]) {
      let refused: unknown;
      try {
        commandOptions(args, known);
      } catch (error) {
        refused = error;
      }
      expect(refused, args.join(" ")).toBeInstanceOf(BadCommand);
      expect((refused as Error).message, args.join(" ")).not.toContain("\n");
    }
  });

  it("works on production only when no database is named", () => {
    expect(databaseNamed(undefined)).toBe("execward");
    expect(databaseNamed("execward-test")).toBe("execward-test");
    expect(() => databaseNamed("")).toThrow(BadCommand);
  });
});

describe("what the database command printed", () => {
  it("is read after any other lines, as rows and a count", () => {
    expect(readReply('Proxy settings found\n[{"results":[{"id":1}],"success":true,"meta":{"changes":3}}]')).toEqual({ results: [{ id: 1 }], changes: 3 });
    expect(readReply('[{"success":true}]')).toEqual({ results: [], changes: 0 });
  });

  it("is a fault when it holds no answer, or says that the statement failed", () => {
    expect(() => readReply("You are not signed in")).toThrow("printed no JSON");
    expect(() => readReply("[]")).toThrow("did not accept the statement");
    expect(() => readReply('[{"results":[],"success":false}]')).toThrow("did not accept the statement");
  });
});
