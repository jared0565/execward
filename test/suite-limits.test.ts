/**
 * How long the runner waits for one test, and for one step before or after tests,
 * before it gives it up as failed (task G.23, second part).
 *
 * The runner's own figures are five seconds for a test and ten for a step. They are too
 * few for this suite on a loaded machine. It starts six local runtimes and some twenty
 * commands, and the push gate runs it beside other checks. On 2026-12-21 a test that
 * takes 22 milliseconds alone was given up at five seconds there, and stopped a pull
 * request that had nothing to do with it. Run beside the type check and the linter, the
 * same test took half a second: twenty times slower, and that was not the worst case.
 *
 * A test that hangs still fails. It takes thirty seconds to say so.
 */
import { describe, expect, it } from "vitest";
import config from "../vitest.config";

describe("the test runner's time limits", () => {
  it("gives one test thirty seconds", () => {
    expect(config.test?.testTimeout).toBe(30_000);
  });

  it("gives one step before or after tests thirty seconds", () => {
    expect(config.test?.hookTimeout).toBe(30_000);
  });
});
