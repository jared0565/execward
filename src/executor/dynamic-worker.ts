/**
 * The Dynamic Worker executor (task 1.2.1): the first implementation of the
 * `Executor` interface in ../executor.ts.
 *
 * Each run loads the script into a new isolate that has:
 *   - no network (`globalOutbound: null`);
 *   - no bindings and no environment values (`env: {}`);
 *   - no Node.js compatibility layer, so no `process`, `Buffer` or `node:` modules;
 *   - no globals beyond the Sandbox API and the allowed language built-ins.
 *
 * The only thing it is handed is a `HostBridge`, passed as a capability: an
 * object in the host that forwards `tools.*`, `search()` and `describe()` to
 * the `SandboxHost`. The script never holds a credential or a binding.
 *
 * This file imports the Workers runtime, so it runs only inside a Worker.
 */
import { RpcTarget } from "cloudflare:workers";
import type { ExecutionOutcome, ExecutionRequest, Executor, SandboxHost } from "../executor";
import { COMPATIBILITY_DATE } from "../worker/bindings";
import { failed, fault, interpretReport, platformLimit } from "./outcome";
import { RUNNER_MODULE, buildSandboxModules } from "./sandbox-modules";

/** Turns the Node.js compatibility layer off inside the sandbox. */
export const SANDBOX_COMPATIBILITY_FLAGS = ["no_nodejs_compat", "no_nodejs_compat_v2"] as const;

/** The part of the Worker Loader binding the executor uses. */
export interface WorkerLoader {
  load(code: {
    readonly compatibilityDate: string;
    readonly compatibilityFlags: readonly string[];
    readonly mainModule: string;
    readonly modules: Readonly<Record<string, string>>;
    readonly env: Readonly<Record<string, never>>;
    readonly globalOutbound: null;
    readonly limits: { readonly cpuMs: number };
  }): { getEntrypoint(name: string): { run(host: HostBridge, budget: number): Promise<unknown> } };
}

/**
 * The script's only way out. It counts calls, refuses them once the run's
 * limit is reached, and refuses all of them once the run has ended, so a
 * script that outlives its time limit can do nothing more.
 */
export class HostBridge extends RpcTarget {
  #host: SandboxHost;
  #maxCalls: number;
  #calls = 0;
  #closed = false;
  quotaExceeded = false;

  constructor(host: SandboxHost, maxCalls: number) {
    super();
    this.#host = host;
    this.#maxCalls = maxCalls;
  }

  #admit(): void {
    if (this.#closed) throw new Error("the run has ended");
    this.#calls++;
    if (this.#calls > this.#maxCalls) {
      this.quotaExceeded = true;
      throw new Error(`the run's limit of ${this.#maxCalls} calls was reached`);
    }
  }

  async callTool(path: unknown, args: unknown): Promise<unknown> {
    this.#admit();
    if (typeof path !== "string" || path.length > MAX_NAME_CHARS) throw new Error("a tool name must be text");
    return this.#host.callTool(path, args);
  }

  async search(query: unknown): Promise<unknown> {
    this.#admit();
    if (typeof query !== "string" || query.length > MAX_QUERY_CHARS) throw new Error(`a search query must be text of at most ${MAX_QUERY_CHARS} characters`);
    return this.#host.search(query);
  }

  async describe(path: unknown): Promise<unknown> {
    this.#admit();
    if (typeof path !== "string" || path.length > MAX_NAME_CHARS) throw new Error("a tool name must be text");
    return this.#host.describe(path);
  }

  close(): void {
    this.#closed = true;
  }
}

/** Sizes checked where a call enters the host, before any other work is done on it. */
const MAX_NAME_CHARS = 200;
const MAX_QUERY_CHARS = 500;

const TIMED_OUT = Symbol("timed out");

/**
 * Lets go of something a sandbox handed back, if it carries a disposer.
 *
 * The platform lets go of all of it when the request ends in any case; this does it as
 * soon as the run has ended. A call that has not returned is not stopped by it: it runs
 * on, can reach nothing because the bridge is closed, and its result is let go of when it
 * arrives. (From compatibility date 2027-01-12 the platform cancels such a call instead.)
 *
 * A failure here changes nothing: the run is over and its outcome is decided.
 */
function release(handle: unknown): void {
  // A call is handed over as something callable, so `typeof` says "function" for it, not "object".
  if ((typeof handle !== "object" && typeof handle !== "function") || handle === null) return;
  try {
    const dispose = (handle as { [Symbol.dispose]?: unknown })[Symbol.dispose];
    if (typeof dispose === "function") dispose.call(handle);
  } catch {
    // Nothing to do with it, and nothing to tell the caller: see above.
  }
}

export function dynamicWorkerExecutor(loader: WorkerLoader): Executor {
  return {
    name: "dynamic-worker",
    async execute(request: ExecutionRequest): Promise<ExecutionOutcome> {
      const built = buildSandboxModules(request.script);
      if (!built.ok) return failed("script_error", built.message, [], built.line);

      const bridge = new HostBridge(request.host, request.limits.maxHostCalls);
      let timer: ReturnType<typeof setTimeout> | undefined;
      // What the sandbox hands back, kept so that it can be let go of however the run ends.
      let worker: ReturnType<WorkerLoader["load"]> | undefined;
      let entrypoint: ReturnType<ReturnType<WorkerLoader["load"]>["getEntrypoint"]> | undefined;
      let call: Promise<unknown> | undefined;
      try {
        worker = loader.load({
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: SANDBOX_COMPATIBILITY_FLAGS,
          mainModule: RUNNER_MODULE,
          modules: built.modules,
          env: {},
          globalOutbound: null,
          limits: { cpuMs: request.limits.cpuMs },
        });
        // The platform offers no wall-clock limit, so the host keeps the clock,
        // where the script cannot reach it.
        const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMED_OUT), request.limits.wallClockMs);
        });
        entrypoint = worker.getEntrypoint("Code");
        call = entrypoint.run(bridge, request.limits.maxResultBytes);
        const report = await Promise.race([call, deadline]);

        if (report === TIMED_OUT) {
          return failed("timeout", `the run did not finish within ${request.limits.wallClockMs} ms`);
        }
        if (bridge.quotaExceeded) {
          // Whatever the script went on to do or return, the run is over the limit.
          return failed("quota_exceeded", `the run made more than ${request.limits.maxHostCalls} calls`);
        }
        return interpretReport(report, request.limits);
      } catch (error) {
        if (bridge.quotaExceeded) {
          return failed("quota_exceeded", `the run made more than ${request.limits.maxHostCalls} calls`);
        }
        // The platform ends an isolate that goes over its CPU or memory limit by failing the call,
        // with these messages (seen on a deployed Worker, 2026-11-23). Those are the limits working,
        // not a fault. A script cannot produce them: an error it throws is caught inside the sandbox
        // and comes back in the report.
        // The whole message must be the platform's, not merely contain its words: any other
        // failure that happened to carry them would otherwise pass for an ordinary limit.
        const limit = platformLimit(error instanceof Error ? error.message : "");
        if (limit === "cpu") {
          return failed("timeout", `the run used more than its ${request.limits.cpuMs} ms of CPU time`);
        }
        if (limit === "memory") {
          return failed("quota_exceeded", "the run used more memory than the sandbox allows");
        }
        // Rule 3 of the executor interface: on any fault, report it. Never run the script another way.
        // The platform's words go to the audit log, not to the caller: they are not ours to vouch for.
        return fault("the sandbox failed", [], error instanceof Error ? error.message : String(error));
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        bridge.close();
        // The sandbox is not used again. Let go of the call, which lets go of its result with it,
        // and of the sandbox and its entrypoint where the runtime gives those a disposer.
        release(call);
        release(entrypoint);
        release(worker);
        // A call still being checked in the host must not go upstream now.
        await Promise.resolve(request.host.close?.()).catch(() => undefined);
      }
    },
  };
}
