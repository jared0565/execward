/**
 * Runs once, before any of the deployed tests (vitest.deployed.config.ts).
 *
 * The deployed tests make sandboxes on Cloudflare, which Cloudflare bills. They do not
 * start without the project owner's approval for the run, nor against a test Worker
 * that has no cap on sandboxes (task G.17, scripts/paid-run.ts). After the run, how
 * many sandboxes it made is printed for the spend log.
 *
 * A run is one of two sizes (task G.18): the sandbox part, which is the two files
 * below, or the whole suite. The numbers are a count of the test files on 2026-12-20.
 */
import { SANDBOX_PART_SANDBOXES, WHOLE_SUITE_SANDBOXES } from "../../scripts/cloudflare-proof";
import { paidRunOrExit } from "../../scripts/paid-run";

/** The files that prove the sandbox itself: its limits, its isolation and the adversarial suite. */
const SANDBOX_PART = ["test/deployed/sandbox.deployed.ts", "test/deployed/adversarial.deployed.ts"];

/** True when the command names test files, and every one of them is in the sandbox part. */
function sandboxPartOnly(args: readonly string[]): boolean {
  const named = args.map((argument) => argument.replaceAll("\\", "/")).filter((argument) => argument.endsWith(".deployed.ts"));
  return named.length > 0 && named.every((file) => SANDBOX_PART.some((part) => file === part || file.endsWith(`/${part}`)));
}

export default async function setup(): Promise<() => Promise<void>> {
  const run = sandboxPartOnly(process.argv)
    ? { what: "The sandbox part of the deployed tests", planned: SANDBOX_PART_SANDBOXES }
    : { what: "The deployed tests", planned: WHOLE_SUITE_SANDBOXES };
  // Ends the whole run with the reason alone, and no stack trace, if it may not start.
  const started = await paidRunOrExit(run);
  return () => started.finish();
}
