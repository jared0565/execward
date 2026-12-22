/**
 * Adds the read-only GitHub tools and one project to a deployment's database
 * (task 2.1.10).
 *
 *   npm run setup:github -- --yes --project NAME --class internal
 *
 * Needs a signed-in Wrangler, that is, control of the Cloudflare account. It
 * writes an audit log entry and switches nothing on. `--database NAME` aims it
 * at another database. An option it does not know, or one with no value, stops it
 * before it reaches any database (task G.25).
 */
import { auditLog, d1AuditStore } from "../src/audit/log";
import { putPolicyRecord } from "../src/broker/policy-store";
import { DATA_CLASSES, type DataClass } from "../src/contracts/policy";
import { setupGithub } from "../src/setup/github-setup";
import { cliDatabase } from "../src/storage/cli-database";
import { putProjectRecord } from "../src/storage/d1-stores";
import { BadCommand, commandOptions, databaseNamed } from "./command-options";
import { wranglerRunner } from "./d1-command";

function understood(args: readonly string[]) {
  const options = commandOptions(args, { values: ["project", "class", "database"], flags: ["yes"] });
  const dataClass = options.value("class") ?? "";
  if (!(DATA_CLASSES as readonly string[]).includes(dataClass)) throw new BadCommand(`--class must be one of: ${DATA_CLASSES.join(", ")}`);
  return { database: databaseNamed(options.value("database")), project: options.value("project") ?? "", dataClass: dataClass as DataClass, yes: options.flag("yes") };
}

function understoodOrExit(args: readonly string[]): ReturnType<typeof understood> {
  try {
    return understood(args);
  } catch (error) {
    if (!(error instanceof BadCommand)) throw error;
    console.error(`Not started: ${error.message}. Nothing was changed.`);
    process.exit(2);
  }
}

const { database, project, dataClass, yes } = understoodOrExit(process.argv.slice(2));
if (!yes) {
  console.log(`This adds the read-only GitHub tools and the project "${project}" (${dataClass}) to the "${database}" database.`);
  console.log(`To go ahead: npm run setup:github -- --yes --project NAME --class CLASS --database ${database}`);
  process.exit(2);
}

const db = cliDatabase(wranglerRunner(database));
const result = await setupGithub(
  { putPolicy: (record) => putPolicyRecord(db, record), putProject: (record) => putProjectRecord(db, record), audit: auditLog(d1AuditStore(db), Date.now) },
  { project, dataClass },
);
console.log(`Added ${result.tools.length} read-only GitHub tools and the project "${result.project.project}" (${result.project.dataClass}) on "${database}".`);
console.log("An audit log entry was written. Nothing was switched on.");
