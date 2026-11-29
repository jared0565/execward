/**
 * The check runner on Cloudflare, for the test Worker only (task 3.2.1).
 *
 * A Durable Object that starts one container, runs a project's checks in it
 * (src/checks/project-checks.ts) and destroys it. One object, one run: the
 * caller names each with a new random ID, so no run sees another's files.
 *
 * The container is given no credential. It uses Cloudflare's own image
 * (Node.js on Debian), so nothing is built or pushed.
 *
 * Internet access: none, for a project with nothing to install. For a project
 * that declares dependencies, the container may read the npm registry and
 * nothing else (`RegistryOnly`), and installs with every install script off.
 * The project owner chose that on 2026-11-29.
 *
 * Not in production: the production configuration has no container and does
 * not export these classes. The project owner chose on 2026-11-29 to build it
 * on the test Worker first, under a cap of $2 a month.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { CheckResult } from "../../src/broker/code-writes";
import { NPM_REGISTRY_HOST, projectNeedsInstall, registryRequest, runProjectChecks, type CheckContainer } from "../../src/checks/project-checks";

/** Cloudflare's managed image: Node.js 24 on Debian Trixie slim. */
const IMAGE = "cloudflare/debian-trixie";
/** A quarter of a vCPU and 1 GiB: enough for a small project's tests, and cheap. */
const INSTANCE = "basic";
/** Installing packages needs more memory: half a vCPU and 4 GiB. */
const INSTALL_INSTANCE = "standard-1";
/** If this object dies mid-run, the container stops by itself after this long. */
const INACTIVITY_MS = 5 * 60 * 1000;
/** Cloudflare's certificate for requests it passes through `RegistryOnly`. Node and npm are told to trust it. */
const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** The few request headers the registry needs. Nothing else the container sent goes on. */
const PASSED_HEADERS = ["accept", "accept-encoding", "if-none-match", "if-modified-since", "user-agent"];

/**
 * Every HTTPS request the container makes to the registry's name comes here.
 * A read of the registry goes on, made again from its address alone; anything
 * else is refused. Requests to any other host never leave the container.
 */
export class RegistryOnly extends WorkerEntrypoint {
  async fetch(request: Request): Promise<Response> {
    const address = registryRequest(request.method, request.url);
    if (address === undefined) return new Response("refused", { status: 403 });
    const headers = new Headers();
    for (const name of PASSED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return fetch(address, { method: request.method, headers, redirect: "manual" });
  }
}

export class CheckRunner extends DurableObject {
  async run(files: unknown, stepSeconds?: number): Promise<readonly CheckResult[]> {
    const container = this.ctx.container;
    if (!container) return [{ name: "setup", passed: false }];
    try {
      const install = projectNeedsInstall(files) === true;
      if (install) {
        const registry = this.ctx.exports.RegistryOnly;
        if (registry === undefined) return [{ name: "install", passed: false }];
        // Before the container starts, so that no request can go out another way first.
        await container.interceptOutboundHttps(NPM_REGISTRY_HOST, registry);
      }
      // `enableInternet` stays false either way: only what `RegistryOnly` passes on can leave.
      // The image's own command would exit at once with nothing to read, so the container is kept up with `sleep`.
      container.start({ image: IMAGE, instance: install ? INSTALL_INSTANCE : INSTANCE, enableInternet: false, entrypoint: ["sleep", "infinity"] });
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
      return await runProjectChecks(inside, files, {
        ...(stepSeconds === undefined ? {} : { stepSeconds }),
        ...(install ? { install: true, env: { NODE_EXTRA_CA_CERTS: INTERCEPT_CA, npm_config_cafile: INTERCEPT_CA } } : {}),
      });
    } catch {
      return [{ name: "setup", passed: false }];
    } finally {
      if (container.running) await container.destroy().catch(() => undefined);
    }
  }
}
