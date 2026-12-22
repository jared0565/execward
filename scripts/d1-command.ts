/**
 * Runs SQL on a D1 database on Cloudflare from a command, through Wrangler, which must be
 * signed in. Used by the commands that delete a project's records and set GitHub up.
 */
import { execFileSync } from "node:child_process";
import type { SqlRunner } from "../src/storage/cli-database";

/** What Wrangler printed, as rows and a count. It can print other lines before its JSON. */
export function readReply(printed: string): Awaited<ReturnType<SqlRunner>> {
  const start = printed.search(/[[{]/);
  if (start === -1) throw new Error("the database printed no JSON");
  const first = (JSON.parse(printed.slice(start)) as { results?: unknown[]; success?: boolean; meta?: { changes?: number } }[])[0];
  if (!first || first.success === false) throw new Error("the database did not accept the statement");
  return { results: first.results ?? [], changes: first.meta?.changes ?? 0 };
}

/** Wrangler is run directly, with no shell in between, so the SQL reaches it exactly as written. */
export function wranglerRunner(database: string): SqlRunner {
  return async (sql) =>
    readReply(
      execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", database, "--remote", "--json", "--command", sql], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
}
