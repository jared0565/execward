/**
 * Says whether a run of the sandbox tests on Cloudflare is due, and why (task G.18).
 *
 *   npm run cloudflare:due                the answer, in words
 *   npm run cloudflare:due -- --json      the same, as JSON
 *   npm run cloudflare:due -- --required  for a phase's exit, the first real client data
 *                                         and a version tag: exits 1 unless the whole suite
 *                                         has passed on the code as it stands and no run
 *                                         is owed
 *
 * It reads the record of proofs (docs/governance/cloudflare-proofs.json) and asks git
 * what differs from the last proof's commit, counting what is not committed yet. It
 * reaches nothing outside this folder and costs nothing.
 *
 * Being due starts nothing: the project owner is asked. See CLAUDE.md, "When to run
 * the sandbox tests on Cloudflare". Without --required it exits 1 only if it cannot
 * work the answer out, or is given an option it does not know: a misspelt --required
 * must not read as a yes.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lastPassed, lastPassedWhole, proofRecordProblems, report, requiredReport, resolvedVersions, whatIsDue, whatIsRequired, type Proof, type ProofRecord } from "./cloudflare-proof";
import { commandOptions } from "./command-options";

const RECORD = "docs/governance/cloudflare-proofs.json";

function git(args: readonly string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

/**
 * What differs from a proof's commit: against the working folder, so what is about to be
 * committed counts too. A file that was moved counts at both its places: git would name
 * only the new one, and a file moved out of the sandbox's folder has changed the sandbox.
 */
function since(proof: Proof | undefined) {
  if (proof === undefined) return { changed: [], before: {} };
  return {
    changed: [...lines(git(["diff", "--name-only", "--no-renames", proof.commit])), ...lines(git(["ls-files", "--others", "--exclude-standard"]))],
    before: resolvedVersions(git(["show", `${proof.commit}:package-lock.json`])),
  };
}

let standsInTheWay = false;
try {
  const options = commandOptions(process.argv.slice(2), { values: [], flags: ["required", "json"] });
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as ProofRecord;
  const problems = proofRecordProblems(record);
  if (problems.length > 0) throw new Error(`${RECORD} is not well formed: ${problems.join("; ")}`);
  const now = resolvedVersions(readFileSync("package-lock.json", "utf8"));

  if (options.flag("required")) {
    const required = whatIsRequired({ record, ...since(lastPassedWhole(record)), now });
    for (const line of requiredReport(required, record)) console.log(line);
    standsInTheWay = required.length > 0;
  } else {
    const due = whatIsDue({ record, ...since(lastPassed(record)), now, at: new Date() });
    if (options.flag("json")) console.log(JSON.stringify(due, null, 2));
    else for (const line of report(due)) console.log(line);
  }
} catch (error) {
  console.error(`Could not tell whether a run on Cloudflare is due: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  process.exit(1);
}
if (standsInTheWay) process.exit(1);
