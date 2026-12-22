/**
 * What `npm run project:erase` does, apart from reaching the database, so that it can be
 * tested without one on Cloudflare (task G.25). The command is ./erase-project.ts.
 */
import { EraseRefused, eraseProjectRecords } from "../src/audit/erase";
import { auditLog, d1AuditStore } from "../src/audit/log";
import { cliDatabase, type SqlRunner } from "../src/storage/cli-database";
import { d1EscalationStore } from "../src/storage/d1-stores";
import { BadCommand, commandOptions, databaseNamed } from "./command-options";

export interface EraseCommandDeps {
  /** Reaches the database of that name. Not called until the command is whole and says `--yes`. */
  readonly runnerFor: (database: string) => SqlRunner;
  readonly now: () => number;
  readonly say: (line: string) => void;
}

/** The command that would do it. It names the database, so that a rehearsal on another one cannot turn into production. */
const wholeCommand = (project: string, database: string): string => `npm run project:erase -- --project ${project} --database ${database} --yes --reason "who asked, and when"`;

function understood(args: readonly string[]): { readonly project: string; readonly database: string; readonly reason: string; readonly yes: boolean } {
  const options = commandOptions(args, { values: ["project", "database", "reason"], flags: ["yes"] });
  const project = options.value("project");
  if (project === undefined) throw new BadCommand("no project was named");
  return { project, database: databaseNamed(options.value("database")), reason: options.value("reason") ?? "", yes: options.flag("yes") };
}

/** Runs the command and gives its exit code: 0 when it was carried out, 1 when it was refused, 2 when it was not started. */
export async function eraseCommand(args: readonly string[], { runnerFor, now, say }: EraseCommandDeps): Promise<number> {
  let command: ReturnType<typeof understood>;
  try {
    command = understood(args);
  } catch (error) {
    if (!(error instanceof BadCommand)) throw error;
    say(`Not started: ${error.message}. Nothing was changed.`);
    say(`The command is: ${wholeCommand("NAME", "execward")}`);
    say("Without --database it works on production, which is execward.");
    return 2;
  }
  const { project, database, reason, yes } = command;
  if (!yes) {
    say(`This deletes the records of project "${project}" on the "${database}" database: the text of its audit log entries and its closed queue items.`);
    say("It cannot be undone. Copies stay in the daily backups for up to 7 days.");
    say(`To go ahead: ${wholeCommand(project, database)}`);
    return 2;
  }

  const db = cliDatabase(runnerFor(database));
  const audit = d1AuditStore(db);
  try {
    const result = await eraseProjectRecords({ audit, log: auditLog(audit, now), escalations: d1EscalationStore(db) }, project, reason);
    if (result.changed) {
      say(`DELETED. Project "${project}" on "${database}": the text of ${result.entriesErased} audit log entries and ${result.queueItemsRemoved} queue items.`);
      say("The audit log says when it started, when it was done, and why. The entries' outline stays for up to 90 days, and the daily backups hold the text for up to 7 days more.");
    } else {
      say(`Nothing to delete: "${database}" holds no log text from the work of project "${project}" and no queue items of it. Check the name. Nothing was changed.`);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof EraseRefused)) throw error;
    say(`Not deleted: ${error.message}.`);
    return 1;
  }
}
