/**
 * How the runner runs this suite (task G.23, second part): how long it waits for one
 * test, and for one step before or after tests, before it gives it up as failed; and how
 * many test files it runs at a time.
 *
 * The runner's own figures are five seconds for a test and ten for a step. They are too
 * few for this suite on a loaded machine. Five of its files start a local runtime, its
 * tests start some twenty commands, and the push gate runs it beside other checks. On
 * 2026-12-21 a test that takes 22 milliseconds alone was given up at five seconds there,
 * and stopped a pull request that had nothing to do with it.
 *
 * A test that hangs still fails. It takes thirty seconds to say so.
 */
import { describe, expect, it } from "vitest";
import config from "../vitest.config";

describe("how the runner runs this suite", () => {
  it("gives one test thirty seconds", () => {
    expect(config.test?.testTimeout).toBe(30_000);
  });

  it("gives one step before or after tests thirty seconds", () => {
    expect(config.test?.hookTimeout).toBe(30_000);
  });

  it("runs test files on half the processors at a time", () => {
    // Measured on 2026-12-22 on twelve processors, one run each way, with another project's
    // tests running beside both: the 1,899 tests that neither wait for a runtime nor start a
    // command took 36 seconds in all on six workers and 74 on twelve. The whole suite took
    // about as long either way, 157 seconds and 151.
    expect(config.test?.maxWorkers).toBe("50%");
  });
});
