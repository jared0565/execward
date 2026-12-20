/**
 * A script that never ends, in the local Workers runtime (tasks G.19 and G.20).
 *
 * Measured on 2026-12-20 (docs/decisions/G.19-local-runaway-measurement.md): locally no
 * limit stops such a script. The local runtime enforces no CPU limit, and the executor's
 * own timer cannot fire while the script holds the thread. What ends it is the runtime
 * being shut down, which every test file that starts a runtime does when it finishes.
 *
 * This test keeps both halves of that true: shutting the runtime down does end the
 * script, and no runtime process is left behind afterwards.
 *
 * It needs a quiet repository for about three seconds: a file saved in the repository
 * makes the local runtime reload, and a reload also ends the script.
 */
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";

interface Running {
  readonly pid: number;
  readonly parent: number;
  readonly name: string;
}

/** Every process on the machine, with its parent. */
function processes(): Running[] {
  const text =
    process.platform === "win32"
      ? execFileSync(
          `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
          ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.Name }"],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        )
      : execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return text.split(/\r?\n/).flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return found ? [{ pid: Number(found[1]), parent: Number(found[2]), name: found[3] ?? "" }] : [];
  });
}

const isRuntime = (item: Running): boolean => /workerd/i.test(item.name);

/**
 * The local runtime's processes that descend from this one. vitest runs each test file
 * in a process of its own, so these are this file's and no other's.
 */
function runtimeBelowMe(): number[] {
  const all = processes();
  const family = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const item of all) {
      if (family.has(item.parent) && !family.has(item.pid)) {
        family.add(item.pid);
        grew = true;
      }
    }
  }
  return all.filter((item) => family.has(item.pid) && isRuntime(item)).map((item) => item.pid);
}

const after = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));

let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;

// Reached with a runtime still up only when the test below failed before shutting it down.
afterAll(async () => {
  await worker?.dispose();
});

describe("a script that never ends, in the local Workers runtime", { timeout: 120_000 }, () => {
  it("is ended by shutting the runtime down, and no runtime process is left", async () => {
    const before = runtimeBelowMe();
    worker = await unstable_startWorker({
      config: "test/workers/wrangler.jsonc",
      dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
    });
    const started = worker;
    const send = (script: string, limits: Record<string, number>): Promise<Response> =>
      started.fetch("http://harness.invalid/", { method: "POST", body: JSON.stringify({ script, limits }) }) as unknown as Promise<Response>;

    // The control. While the thread is free, the executor's own time limit does end a script that only waits.
    const waited = (await (await send(`await tools.test_slow({});\nreturn "late";`, { wallClockMs: 60 })).json()) as { outcome: unknown };
    expect(waited.outcome).toMatchObject({ status: "failed", failure: { kind: "timeout" } });

    const runtime = runtimeBelowMe().filter((pid) => !before.includes(pid));
    expect(runtime.length, "the runtime's own processes were not found below this one").toBeGreaterThan(0);

    // The loop, under limits of the same kind. Its answer is read in the step that receives it.
    const answer = send("while (true) {}", { cpuMs: 50, wallClockMs: 200 }).then(
      async (response) => ({ answered: response.status, body: (await response.text()).slice(0, 200) }),
      (error: unknown) => ({ failed: String(error) }),
    );
    // Fifteen times the time limit, and nothing has come back. If an answer DOES come back here, the
    // local runtime has begun to enforce a limit: good news, and the record of G.19 is out of date.
    expect(await Promise.race([answer, after(3_000, "no answer yet")])).toBe("no answer yet");

    await started.dispose();
    worker = undefined;

    // Shutting down ends the wait: the request fails, where before it only hung.
    expect(await Promise.race([answer, after(15_000, "still no answer")])).toEqual({ failed: expect.any(String) });

    // And nothing is left of the runtime.
    let left = runtime;
    for (let waitedMs = 0; left.length > 0 && waitedMs < 15_000; waitedMs += 500) {
      await after(500, undefined);
      const now = processes();
      left = runtime.filter((pid) => now.some((item) => item.pid === pid && isRuntime(item)));
    }
    expect(left, "runtime processes still running after the shutdown").toEqual([]);
  });
});
