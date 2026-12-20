/**
 * Runs once, before any of the deployed tests (vitest.deployed.config.ts).
 *
 * The deployed tests make sandboxes on Cloudflare, which Cloudflare bills. They do not
 * start without the project owner's approval for the run, nor against a test Worker
 * that has no cap on sandboxes (task G.17, scripts/paid-run.ts). After the run, how
 * many sandboxes it made is printed for the spend log.
 */
import { paidRunOrExit } from "../../scripts/paid-run";

/** One full run makes about 75 to 100 sandboxes, by a count of these files on 2026-12-20. */
const PLANNED = 100;

export default async function setup(): Promise<() => Promise<void>> {
  // Ends the whole run with the reason alone, and no stack trace, if it may not start.
  const run = await paidRunOrExit({ what: "The deployed tests", planned: PLANNED });
  return () => run.finish();
}
