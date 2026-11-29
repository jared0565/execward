/**
 * The check runner on Cloudflare, for the test Worker only (task 3.2.1).
 *
 * A Durable Object that starts one container, runs a project's checks in it
 * (src/checks/project-checks.ts) and destroys it. One object, one run: the
 * caller names each with a new random ID, so no run sees another's files.
 *
 * The container has no Internet access and is given no credential. It uses
 * Cloudflare's own image (Node.js on Debian), so nothing is built or pushed.
 *
 * Not in production: the production configuration has no container and does
 * not export this class. The project owner chose on 2026-11-29 to build it on
 * the test Worker first, under a cap of $2 a month.
 */
import { DurableObject } from "cloudflare:workers";
import type { CheckResult } from "../../src/broker/code-writes";
import { runProjectChecks, type CheckContainer } from "../../src/checks/project-checks";

/** Cloudflare's managed image: Node.js 24 on Debian Trixie slim. */
const IMAGE = "cloudflare/debian-trixie";
/** A quarter of a vCPU and 1 GiB: enough for a small project's tests, and cheap. */
const INSTANCE = "basic";
/** If this object dies mid-run, the container stops by itself after this long. */
const INACTIVITY_MS = 5 * 60 * 1000;

export class CheckRunner extends DurableObject {
  async run(files: unknown, stepSeconds?: number): Promise<readonly CheckResult[]> {
    const container = this.ctx.container;
    if (!container) return [{ name: "setup", passed: false }];
    try {
      // The image's own command would exit at once with nothing to read, so the container is kept up with `sleep`.
      container.start({ image: IMAGE, instance: INSTANCE, enableInternet: false, entrypoint: ["sleep", "infinity"] });
      await container.setInactivityTimeout(INACTIVITY_MS).catch(() => undefined);
      const inside: CheckContainer = {
        async exec(argv, options = {}) {
          const process = await container.exec(argv, {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.stdin === undefined ? {} : { stdin: new Blob([options.stdin]).stream() }),
            // What a check prints is not read at all: it is made from the project's contents.
            stdout: "ignore",
            stderr: "ignore",
          });
          return { exitCode: await process.exitCode };
        },
      };
      return await runProjectChecks(inside, files, stepSeconds === undefined ? {} : { stepSeconds });
    } catch {
      return [{ name: "setup", passed: false }];
    } finally {
      if (container.running) await container.destroy().catch(() => undefined);
    }
  }
}
