// The tests that `npm test` runs. Which files those are is left to vitest's own defaults.
// The tests that run on Cloudflare have their own configuration, vitest.deployed.config.ts.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Before any test file: on Windows the test command caps its own memory, and so that of
    // everything it starts, the local Workers runtime among them (task G.20).
    globalSetup: ["test/memory-cap.setup.ts"],
  },
});
