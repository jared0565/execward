// The tests that run against the deployed test Worker. Not part of `npm test`:
// they need the network, the Worker's address and its test secret.
// They make sandboxes on Cloudflare, which Cloudflare bills, so they also need the
// project owner's approval for the run: see test/deployed/approval.setup.ts.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/deployed/**/*.deployed.ts"],
    // Before any test file: no approval, no run.
    globalSetup: ["test/deployed/approval.setup.ts"],
    // One at a time: the store tests share one database.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
