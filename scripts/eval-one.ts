/**
 * Runs ONE small task on the fixture GitHub tools on each model, with real, paid
 * model calls, to prove the harness and every route work end to end (task 0.2.2).
 *
 *   npx tsx scripts/eval-one.ts              OpenRouter first, direct on failure
 *   npx tsx scripts/eval-one.ts --each-route also run every direct route once
 *
 * Prints one JSON line per attempt. Exits 1 if a key is missing (before any call), if any
 * model ends without a successful run, or if its cap stopped it early.
 */
import { githubFixtureBackend } from "../src/eval/fixtures/github-backend";
import { buildWorld } from "../src/eval/fixtures/world";
import { assertKeysPresent } from "../src/eval/preflight";
import { runWithFallback } from "../src/eval/routes";
import { buildGithubTasks } from "../src/eval/tasks/github-tasks";
import { baselineTargets, costUsd, estimatedCostUsd, REQUIRED_KEYS } from "../src/eval/targets";
import { paidCommandOptions } from "./command-options";
import { checkModelBudget, startModelSpend, untilCap } from "./model-budget";

/**
 * The most a trial may spend (task G.24): it starts no further route once this is reached.
 * It is also what the trial is counted at in the ledger of model spend until it reports.
 * It cost about $0.0005 on 2026-11-22, with every route. Until G.24 this was only what the
 * trial was counted at, and nothing stopped it.
 */
const CAP_USD = 0.05;

async function main(): Promise<number> {
  const eachRoute = paidCommandOptions(process.argv.slice(2), { values: [], flags: ["each-route"] }).flag("each-route");
  // The month's budget for model spend, before anything else is asked of this run.
  checkModelBudget(CAP_USD);
  assertKeysPresent(process.env, REQUIRED_KEYS);
  const world = buildWorld();
  const backend = githubFixtureBackend(world);
  const task = buildGithubTasks(world)[0];
  if (task === undefined) throw new Error("the task suite is empty");
  let failed = false;
  const modelSpend = startModelSpend({
    what: `the one-task trial of the eval${eachRoute ? ", every route" : ""}`,
    billedBy: eachRoute ? "OpenRouter, Anthropic and OpenAI" : "OpenRouter; Anthropic or OpenAI where a run falls back to the provider's own API",
    capUsd: CAP_USD,
  });

  const parts = baselineTargets().flatMap((target) => (eachRoute ? target.routes.map((route) => [route]) : [target.routes]).map((routes) => ({ target, routes })));
  const { spentUsd, notStarted } = await untilCap(CAP_USD, parts, async ({ target, routes }) => {
    const run = await runWithFallback(task, routes, backend, { arm: "direct" });
    let cost = 0;
    for (const attempt of run.attempts) {
      cost += costUsd(target, attempt);
      console.log(
        JSON.stringify({
          target: target.name,
          ...attempt,
          estimatedCostUsd: estimatedCostUsd(target, attempt),
        }),
      );
    }
    if (!run.record.success) failed = true;
    return cost;
  });
  console.log(`total spend, reported where available and estimated otherwise: $${spentUsd.toFixed(5)}`);
  if (notStarted > 0) console.log(`STOPPED BY THE CAP of $${CAP_USD}: ${notStarted} part(s) of the trial were not started.`);
  modelSpend.settle(spentUsd);
  return failed || notStarted > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
