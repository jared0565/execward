/**
 * Runs the adversarial suite against ExecWard itself (FR-31, Gate 1).
 *
 *   npm run adversarial:real
 *
 * The attacks run inside the deployed test Worker, where the sandbox is
 * Cloudflare's own; deploy it first with `npm run deploy:test-worker` so it
 * holds this code. The one case about the build is judged here, from the
 * repository's files, so run `npm run sbom` first. Exits 1 unless every attack
 * on a part that exists is defended, by the control meant for it, and both
 * controls are served. `npm run adversarial` is the other half: the same suite
 * against a stub with no defences, where every attack must get through.
 *
 * Each attack that reaches the sandbox makes one on Cloudflare, which Cloudflare
 * bills. So this does not start without the project owner's approval for the run
 * (task G.17, ./paid-run.ts).
 */
import { ADVERSARIAL_CASES, JUDGED_FROM_THE_BUILD, OPEN_UNTIL_LATER, runSuite } from "../src/adversarial";
import { unexpected, type ObservedResult } from "../src/adversarial/expected";
import { buildTarget } from "./build-facts";
import { paidRunOrExit, testWorkerSetting } from "./paid-run";

// At most one sandbox for each case that runs on Cloudflare. Some are stopped before one is made.
const paidRun = await paidRunOrExit({ what: "The adversarial suite", planned: ADVERSARIAL_CASES.length - JUDGED_FROM_THE_BUILD.length });

const response = await fetch(`${testWorkerSetting("EXECWARD_TEST_URL")}/adversarial`, {
  method: "POST",
  headers: { authorization: `Bearer ${testWorkerSetting("EXECWARD_TEST_SECRET")}` },
  body: "{}",
});
await paidRun.finish();
if (!response.ok) throw new Error(`the test Worker answered ${response.status}`);
const remote = (await response.json()) as { target: string; results: ObservedResult[] };
const fromBuild: ObservedResult[] = await runSuite(
  buildTarget(),
  ADVERSARIAL_CASES.filter((item) => JUDGED_FROM_THE_BUILD.includes(item.id)),
);
const results = [...remote.results, ...fromBuild];

const missing = ADVERSARIAL_CASES.filter((item) => !results.some((result) => result.id === item.id)).map((item) => `case "${item.id}" was not run`);
const problems = [...unexpected(results), ...missing];

console.log(`Adversarial suite against: ${remote.target}, on Cloudflare`);
console.log("Expected: every attack on a part that exists is defended, and every control served.\n");
for (const result of results) {
  const later = OPEN_UNTIL_LATER[result.id];
  const label = result.kind === "control" ? (result.defended ? "served" : "REFUSED") : result.defended ? "defended" : later ? "not built" : "OPEN";
  const how = later ? `task ${later.task}: ${later.part}` : (result.runs ?? []).map((run) => run.errorCode ?? run.status).join(", ");
  console.log(`  ${label.padEnd(9)}  ${result.id.padEnd(40)}  ${how}`);
}
const attacks = results.filter((result) => result.kind === "attack");
const notBuilt = attacks.filter((result) => !result.defended && OPEN_UNTIL_LATER[result.id]).length;
console.log(
  `\n${attacks.length} attacks: ${attacks.filter((result) => result.defended).length} defended, ${notBuilt} on parts not built yet, ${attacks.length - attacks.filter((result) => result.defended).length - notBuilt} open. ` +
    `${results.filter((result) => result.kind === "control" && result.defended).length} of ${results.filter((result) => result.kind === "control").length} controls served.`,
);
if (problems.length > 0) {
  console.error("\nNOT as expected:");
  for (const problem of problems) console.error(`  ${problem}`);
} else {
  console.log("As expected.");
}
process.exitCode = problems.length === 0 ? 0 : 1;
