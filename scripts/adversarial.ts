/**
 * Runs the adversarial suite (FR-31) and checks the outcome against what is
 * expected of the target.
 *
 *   npm run adversarial            the stub: every attack must be reported open
 *   npm run adversarial -- --json  the same, with one JSON document on stdout
 *
 * Only the stub exists until Phase 1. It has no defences, so the expected
 * outcome is that every attack is NOT defended and every control is served. An
 * attack reported as defended against the stub means that case cannot tell a
 * defence from its absence, and the run fails. When the real server arrives it
 * is added here as a second target, with the opposite expectation.
 */
import { runSuite, stubTarget, uncoveredThreats } from "../src/adversarial";
import { stubReport } from "./adversarial-report";

const target = stubTarget();
const report = stubReport(target.name, await runSuite(target), uncoveredThreats());
if (process.argv.includes("--json")) console.log(JSON.stringify(report.document, null, 2));
else for (const line of report.lines) console.log(line);

process.exitCode = report.exitCode;
