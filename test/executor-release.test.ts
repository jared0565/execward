/**
 * The executor lets go of what a sandbox handed it when a run ends (task G.21), and
 * turns the platform's two limit messages into ordinary failures.
 *
 * These run in Node, with a stand-in for the Worker Loader. The executor imports the
 * Workers runtime, which Node does not have, so that one import is stood in for too.
 *
 * The stand-in has the shape the local Workers runtime showed on 2026-12-20
 * (docs/decisions/G.21-release-sandbox.md): the call and its result carry a disposer;
 * the sandbox and its entrypoint carry none.
 *
 * What this shows: ExecWard lets go, once, however the run ends.
 * What it cannot show: what Cloudflare does when it is let go of.
 */
import { describe, expect, it, vi } from "vitest";
import type { ExecutionLimits, ExecutionOutcome, ExecutionRequest, SandboxHost } from "../src/executor";
import { dynamicWorkerExecutor, type HostBridge, type WorkerLoader } from "../src/executor/dynamic-worker";

vi.mock("cloudflare:workers", () => ({ RpcTarget: class {} }));

type Run = (bridge: HostBridge, budget: number) => Promise<unknown>;

interface StandIn {
  readonly loader: WorkerLoader;
  /** What was let go of, in order. */
  readonly released: string[];
  /** What each sandbox was made from, one entry a sandbox. */
  readonly loaded: unknown[];
}

/**
 * `everyHandle`: the sandbox and its entrypoint carry a disposer too, as a runtime might give them one day.
 * `failing`: every disposer throws after it has been noted.
 */
function standIn(run: Run, options: { everyHandle?: boolean; failing?: boolean } = {}): StandIn {
  const released: string[] = [];
  const loaded: unknown[] = [];
  const disposable = <T extends object>(thing: T, name: string): T =>
    Object.assign(thing, {
      [Symbol.dispose]: () => {
        released.push(name);
        if (options.failing) throw new Error(`could not let go of ${name}`);
      },
    });
  const maybe = <T extends object>(thing: T, name: string): T => (options.everyHandle ? disposable(thing, name) : thing);
  // As the runtime hands it over, a call is not a plain promise: it is something callable
  // that can also be awaited (`typeof` says "function"; seen in the local runtime, 2026-12-20).
  const asCall = (promise: Promise<unknown>): Promise<unknown> =>
    Object.assign(() => undefined, {
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    }) as unknown as Promise<unknown>;
  const loader: WorkerLoader = {
    load(code) {
      loaded.push(code);
      const n = loaded.length;
      const entrypoint = { run: (bridge: HostBridge, budget: number) => disposable(asCall(run(bridge, budget)), `call ${n}`) };
      return maybe({ getEntrypoint: () => maybe(entrypoint, `entrypoint ${n}`) }, `sandbox ${n}`);
    },
  };
  return { loader, released, loaded };
}

const LIMITS: ExecutionLimits = { cpuMs: 50, wallClockMs: 1_000, maxHostCalls: 3, maxResultBytes: 10_000 };
const host: SandboxHost = {
  callTool: async (path, args) => ({ path, args }),
  search: async () => [],
  describe: async () => ({}),
};
const request = (limits: Partial<ExecutionLimits> = {}, script = "return 1;"): ExecutionRequest => ({ runId: "run-1", script, limits: { ...LIMITS, ...limits }, host });

/** What the runner inside a sandbox sends back for a script that returned 1. */
const COMPLETED = { status: "completed", resultJson: "1", logs: [], globalsLeft: [] };
const completes: Run = async () => COMPLETED;
const never: Run = () => new Promise(() => undefined);
const rejects =
  (error: unknown): Run =>
  () =>
    Promise.reject(error);

const kindOf = (outcome: ExecutionOutcome): string => (outcome.status === "failed" ? outcome.failure.kind : outcome.status);

describe("the executor lets go of a sandbox's call when the run ends", () => {
  const endings: readonly (readonly [string, Run, Partial<ExecutionLimits>, string])[] = [
    ["completes", completes, {}, "completed"],
    ["ends with the script throwing", async () => ({ status: "failed", kind: "script_error", message: "boom", logs: [], globalsLeft: [] }), {}, "script_error"],
    ["runs past its time limit", never, { wallClockMs: 20 }, "timeout"],
    ["is ended by the platform at its processor limit", rejects(new Error("Worker exceeded CPU time limit.")), {}, "timeout"],
    ["is ended by the platform at its memory limit", rejects(new Error("Worker exceeded memory limit.")), {}, "quota_exceeded"],
    [
      "makes more calls than it may",
      async (bridge) => {
        for (let i = 0; i < 4; i++) await bridge.callTool("test_echo", { i }).catch(() => undefined);
        return COMPLETED;
      },
      {},
      "quota_exceeded",
    ],
    ["ends with the sandbox failing", rejects(new Error("the isolate went away")), {}, "sandbox_fault"],
  ];

  it.each(endings)("a run that %s", async (_name, run, limits, kind) => {
    const { loader, released, loaded } = standIn(run);
    const outcome = await dynamicWorkerExecutor(loader).execute(request(limits));
    expect(kindOf(outcome)).toBe(kind);
    expect(loaded).toHaveLength(1);
    // Once, and only the call: in this runtime the sandbox and its entrypoint have nothing to let go of.
    expect(released).toEqual(["call 1"]);
  });

  it("lets go of the sandbox and its entrypoint as well, where the runtime gives them a disposer", async () => {
    const { loader, released } = standIn(completes, { everyHandle: true });
    await dynamicWorkerExecutor(loader).execute(request());
    expect(released).toEqual(["call 1", "entrypoint 1", "sandbox 1"]);
  });

  it("is not put off by a disposer that fails: the outcome stands and the rest is still let go of", async () => {
    const { loader, released } = standIn(completes, { everyHandle: true, failing: true });
    const outcome = await dynamicWorkerExecutor(loader).execute(request());
    expect(outcome).toEqual({ status: "completed", result: 1, logs: [], truncated: false });
    expect(released).toEqual(["call 1", "entrypoint 1", "sandbox 1"]);
  });

  it("gives every script a sandbox of its own, and lets go of each", async () => {
    const { loader, released, loaded } = standIn(completes);
    const executor = dynamicWorkerExecutor(loader);
    await executor.execute(request());
    await executor.execute(request());
    expect(loaded).toHaveLength(2);
    expect(released).toEqual(["call 1", "call 2"]);
  });

  it("makes no sandbox for a script that is not JavaScript, so there is nothing to let go of", async () => {
    const { loader, released, loaded } = standIn(completes);
    const outcome = await dynamicWorkerExecutor(loader).execute(request({}, "return (;"));
    expect(kindOf(outcome)).toBe("script_error");
    expect(loaded).toEqual([]);
    expect(released).toEqual([]);
  });

  it("leaves a script that outlives its time limit nothing it can call", async () => {
    let kept: HostBridge | undefined;
    const { loader } = standIn((bridge) => {
      kept = bridge;
      return never(bridge, 0);
    });
    const outcome = await dynamicWorkerExecutor(loader).execute(request({ wallClockMs: 20 }));
    expect(kindOf(outcome)).toBe("timeout");
    await expect(kept?.callTool("test_echo", {})).rejects.toThrow("the run has ended");
  });
});

describe("the platform's two limit messages, as the executor reports them", () => {
  const outcomeOf = (error: unknown): Promise<ExecutionOutcome> => dynamicWorkerExecutor(standIn(rejects(error)).loader).execute(request());

  it("reports the processor limit as a timeout that names the limit", async () => {
    expect(await outcomeOf(new Error("Worker exceeded CPU time limit."))).toEqual({
      status: "failed",
      failure: { kind: "timeout", message: "the run used more than its 50 ms of CPU time" },
      logs: [],
    });
  });

  it("reports the memory limit as a quota", async () => {
    expect(await outcomeOf(new Error("Worker exceeded memory limit."))).toEqual({
      status: "failed",
      failure: { kind: "quota_exceeded", message: "the run used more memory than the sandbox allows" },
      logs: [],
    });
  });

  it("reports a failure that only contains those words as a fault, and keeps the platform's words for the audit log", async () => {
    expect(await outcomeOf(new Error("Worker exceeded CPU time limit. And then something else."))).toEqual({
      status: "failed",
      failure: { kind: "sandbox_fault", message: "the sandbox failed", detail: "Worker exceeded CPU time limit. And then something else." },
      logs: [],
    });
  });

  it("reports those words as a fault when what was thrown is not an error", async () => {
    expect(await outcomeOf("Worker exceeded memory limit.")).toEqual({
      status: "failed",
      failure: { kind: "sandbox_fault", message: "the sandbox failed", detail: "Worker exceeded memory limit." },
      logs: [],
    });
  });
});
