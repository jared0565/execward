/**
 * Runs once, before any test file (vitest.config.ts).
 *
 * On Windows it puts the test command under a cap on memory, and with it every process
 * the tests start, the local Workers runtime among them (task G.20, ./memory-cap.ts).
 * If the cap cannot be set, no test starts.
 */
import { CAPPED_PROCESS_VARIABLE, MEMORY_CAP_MB, capMemory } from "./memory-cap";

export default function setup(): void {
  const outcome = capMemory({ pid: process.pid, megabytes: MEMORY_CAP_MB });
  if (outcome.capped) {
    // The test processes are started after this, and inherit it: one of them asks Windows whether the cap is in force.
    process.env[CAPPED_PROCESS_VARIABLE] = String(process.pid);
    return;
  }
  delete process.env[CAPPED_PROCESS_VARIABLE];
  // Said only when someone turned the cap off: a run that is uncapped on Windows must not look like any other.
  if (process.platform === "win32") console.warn(`\nNO MEMORY CAP on this test run: ${outcome.why}.\n`);
}
