// The tests that `npm test` runs. Which files those are is left to vitest's own defaults.
// The tests that run on Cloudflare have their own configuration, vitest.deployed.config.ts.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Before any test file: on Windows the test command caps its own memory, and so that of
    // everything it starts, the local Workers runtime among them (task G.20).
    globalSetup: ["test/memory-cap.setup.ts"],
    // The runner's own limits are five seconds for a test and ten for a step before or after
    // tests. On a loaded machine that is too few for this suite: at the push gate, a test
    // that takes 22 milliseconds alone was given up at five seconds (2026-12-21). A test
    // that hangs still fails; it takes thirty seconds to say so. test/suite-limits.test.ts.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Test files run on half the processors at a time, which leaves room for the runtimes and
    // the commands that tests start, and for whatever else the machine is doing. Measured on
    // 2026-12-22: an ordinary test took half as long as with a worker for every processor,
    // and the whole suite about as long. The figures are in test/suite-limits.test.ts.
    maxWorkers: "50%",
  },
});
