/**
 * Deletes one project's records on request (FR-21; the client notice).
 *
 *   npm run project:erase -- --project NAME --yes --reason "who asked, and when"
 *
 * Removes the content of every audit log entry of the project and its closed
 * queue items, and writes one audit log entry saying so. It cannot be undone.
 * Needs a signed-in Wrangler, that is, control of the Cloudflare account.
 * Without `--yes` it changes nothing and says what it would do. It works on production
 * unless `--database NAME` aims it at another database. An option it does not know, or one
 * with no value, stops it before it reaches any database (task G.25).
 *
 * What stays is listed in src/audit/erase.ts. What the command does is in ./erase-command.ts.
 */
import { wranglerRunner } from "./d1-command";
import { eraseCommand } from "./erase-command";

process.exitCode = await eraseCommand(process.argv.slice(2), { runnerFor: wranglerRunner, now: Date.now, say: (line) => console.log(line) });
