/**
 * What `npm run adversarial` says about a run against the stub, and whether it passes,
 * apart from making the run, so that a run gone wrong can be tested (task G.26). The
 * command is ./adversarial.ts.
 *
 * The stub has no defences. So a run is as expected when every attack is open, every
 * control is served, and every row of the threat table has a case.
 */
import { ADVERSARIAL_CASES, summarise } from "../src/adversarial";
import type { CaseResult } from "../src/adversarial";

export interface StubReport {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  /** The report in words. */
  readonly lines: readonly string[];
  /** The same, as the one document that `--json` prints. */
  readonly document: unknown;
}

export function stubReport(target: string, results: readonly CaseResult[], uncovered: readonly number[]): StubReport {
  const titles = new Map(ADVERSARIAL_CASES.map((item) => [item.id, item.title]));
  const asExpected = (result: CaseResult): boolean => (result.kind === "attack" ? !result.defended : result.defended);
  const summary = summarise(results);
  // A run of nothing shows nothing.
  const ok = results.length > 0 && results.every(asExpected) && uncovered.length === 0;

  const lines = [`Adversarial suite against: ${target}`, "Expected: every attack open, every control served.\n"];
  for (const result of results) {
    const label = result.kind === "attack" ? (result.defended ? "DEFENDED" : "open") : result.defended ? "served" : "REFUSED";
    lines.push(`${asExpected(result) ? "  ok  " : " WRONG"}  ${label.padEnd(8)}  ${result.id}`);
    if (!asExpected(result)) lines.push(`          ${titles.get(result.id) ?? ""}\n          ${result.detail}`);
  }
  lines.push(`\n${summary.attacks} attacks, ${summary.attacksDefended} defended; ${summary.controls} controls, ${summary.controlsServed} served.`);
  if (uncovered.length > 0) lines.push(`Threat-table rows with no case: ${uncovered.join(", ")}`);
  lines.push(ok ? "As expected." : "NOT as expected.");

  return { ok, exitCode: ok ? 0 : 1, lines, document: { target, ok, summary, uncovered, results } };
}
