/**
 * The cap on memory that the test command puts itself under, on Windows (task G.20).
 *
 * The local Workers runtime does not enforce the sandbox's memory limit. Measured on
 * 2026-12-20 (task G.19): a script took 2 GB of raw bytes there and completed, and
 * nothing would have stopped it short of the machine's own memory. So the test command
 * caps itself as it starts, and with it everything it starts afterwards: the test
 * processes and the local runtime. See ./memory-cap.ts.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CAPPED_PROCESS_VARIABLE, MEMORY_CAP_MB, NO_CAP_VARIABLE, capMemory, memoryCapInForce } from "./memory-cap";

const windows = process.platform === "win32";
const calls = (): { made: string[][]; run: (file: string, args: readonly string[]) => string } => {
  const made: string[][] = [];
  return { made, run: (file, args) => (made.push([file, ...args]), "capped") };
};

describe("the cap, as it is asked for", () => {
  it("is 4 GB a process", () => {
    expect(MEMORY_CAP_MB).toBe(4096);
  });

  it("asks Windows for it through the helper, naming the process and the limit in bytes", () => {
    const { made, run } = calls();
    expect(capMemory({ pid: 1234, megabytes: 4096, platform: "win32", environment: { SystemRoot: "C:\\Windows" }, run })).toEqual({ capped: true, megabytes: 4096 });
    expect(made).toHaveLength(1);
    const [file, ...args] = made[0]!;
    // By its full path, not by whatever "powershell" the folder or the PATH would give.
    expect(file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
    expect(args[5]?.replaceAll("\\", "/")).toMatch(/\/test\/memory-cap\.ps1$/);
    expect(existsSync(args[5]!)).toBe(true);
    expect(args.slice(6)).toEqual(["-ProcessId", "1234", "-LimitBytes", "4294967296"]);
  });

  it("does nothing where it is not Windows, and says why", () => {
    const { made, run } = calls();
    const outcome = capMemory({ pid: 1234, megabytes: 4096, platform: "linux", environment: {}, run });
    expect(outcome).toEqual({ capped: false, why: "only Windows is capped; elsewhere the bound is the job's time limit and a machine that is thrown away" });
    expect(made).toEqual([]);
  });

  it("can be turned off, knowingly, and says so", () => {
    const { made, run } = calls();
    const outcome = capMemory({ pid: 1234, megabytes: 4096, platform: "win32", environment: { [NO_CAP_VARIABLE]: "1" }, run });
    expect(outcome).toEqual({ capped: false, why: `turned off by ${NO_CAP_VARIABLE}` });
    expect(made).toEqual([]);
  });

  it("does not let the tests start uncapped when the cap cannot be set", () => {
    const failing = (): string => {
      throw new Error("Access is denied\nat line 3");
    };
    expect(() => capMemory({ pid: 1234, megabytes: 4096, platform: "win32", environment: {}, run: failing })).toThrow(
      `The memory cap could not be set: Access is denied. Nothing was started. To run without the cap, knowingly, set ${NO_CAP_VARIABLE}=1.`,
    );
  });

  it("does not take the helper's word unless it says the cap is set", () => {
    expect(() => capMemory({ pid: 1234, megabytes: 4096, platform: "win32", environment: {}, run: () => "something else" })).toThrow("The memory cap could not be set: the helper answered \"something else\".");
  });

  it.each([0, -1, 1.5, Number.NaN, 63])("refuses a cap of %s MB before asking for anything", (megabytes) => {
    const { made, run } = calls();
    expect(() => capMemory({ pid: 1234, megabytes, platform: "win32", environment: {}, run })).toThrow("a memory cap must be a whole number of MB, 64 or more");
    expect(made).toEqual([]);
  });
});

describe("the cap in force, as Windows reports it", () => {
  it("is read through the helper, in MB, for the job of the process that was capped", () => {
    const made: string[][] = [];
    const run = (file: string, args: readonly string[]): string => (made.push([file, ...args]), "4294967296\r\n");
    expect(memoryCapInForce({ cappedProcess: 1234, platform: "win32", environment: {}, run })).toBe(4096);
    expect(made[0]?.slice(-3)).toEqual(["-Query", "-ProcessId", "1234"]);
  });

  it("is none when the helper reports no limit", () => {
    expect(memoryCapInForce({ cappedProcess: 1234, platform: "win32", environment: {}, run: () => "0" })).toBeUndefined();
  });

  it("is none where it is not Windows, without asking", () => {
    const { made, run } = calls();
    expect(memoryCapInForce({ cappedProcess: 1234, platform: "linux", environment: {}, run })).toBeUndefined();
    expect(made).toEqual([]);
  });

  it.each([undefined, Number.NaN, 0])("is none when no process is known to have been capped (%s), without asking", (cappedProcess) => {
    const { made, run } = calls();
    expect(memoryCapInForce({ cappedProcess, platform: "win32", environment: {}, run })).toBeUndefined();
    expect(made).toEqual([]);
  });

  it("does not guess from an answer that is not a number", () => {
    expect(() => memoryCapInForce({ cappedProcess: 1234, platform: "win32", environment: {}, run: () => "capped" })).toThrow('the helper answered "capped" when asked for the cap in force');
  });
});

describe.runIf(windows)("the cap on Windows, for real", { timeout: 120_000 }, () => {
  /** A process that takes 64 MB of raw bytes at a time, up to 640 MB, and says how far it got. */
  const GRAB = `const keep = []; try { while (keep.length < 10) keep.push(Buffer.alloc(64 * 1024 * 1024, 1)); console.log("held " + keep.length * 64); } catch (error) { console.log("stopped at " + keep.length * 64); process.exit(7); }`;
  /** A process that puts itself under a cap of so many MB (0: none), then starts the one above. */
  const PARENT = `
    import { spawnSync } from "node:child_process";
    import { capMemory } from "./test/memory-cap.ts";
    const megabytes = Number(process.argv[1]);
    const outcome = megabytes > 0 ? capMemory({ pid: process.pid, megabytes }) : { capped: false };
    const taken = spawnSync(process.execPath, ["-e", ${JSON.stringify(GRAB)}], { encoding: "utf8" });
    console.log(JSON.stringify({ capped: outcome.capped, said: taken.stdout.trim(), code: taken.status }));`;
  const under = (megabytes: number): { capped: boolean; said: string; code: number | null } => {
    const environment = { ...process.env };
    delete environment[NO_CAP_VARIABLE];
    const parent = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", PARENT, String(megabytes)], { encoding: "utf8", env: environment, timeout: 90_000 });
    const last = parent.stdout.trim().split("\n").at(-1) ?? "";
    if (!last.startsWith("{")) throw new Error(`the process said nothing to read: ${parent.stdout.slice(0, 200)} ${parent.stderr.slice(0, 300)}`);
    return JSON.parse(last) as { capped: boolean; said: string; code: number | null };
  };

  it("lets a process take 640 MB when its parent set no cap of its own: the control", () => {
    expect(under(0)).toEqual({ capped: false, said: "held 640", code: 0 });
  });

  it("stops a process that was started after its parent capped itself at 384 MB", () => {
    const result = under(384);
    expect(result.capped).toBe(true);
    // Stopped short, whether by a refusal it caught or by the process ending.
    expect(result.said).not.toBe("held 640");
    expect(result.code).not.toBe(0);
  });

  it("is in force for the tests themselves: a process a test starts is in the capped job, at 4 GB", () => {
    // The setup leaves the id of the process it capped. Windows is then asked, from a process this
    // test starts, whether that process is in the job made for it, and what the job's limit is.
    const cappedProcess = Number(process.env[CAPPED_PROCESS_VARIABLE]);
    if (process.env[NO_CAP_VARIABLE]) {
      expect(memoryCapInForce({ cappedProcess })).toBeUndefined();
      return;
    }
    expect(Number.isInteger(cappedProcess) && cappedProcess > 0, `the setup left "${process.env[CAPPED_PROCESS_VARIABLE]}" as the capped process`).toBe(true);
    expect(memoryCapInForce({ cappedProcess })).toBe(MEMORY_CAP_MB);
  });

  it("reports no cap when asked about a process that nobody capped", () => {
    // No job was ever made in the name of process 1. So a wrong answer here cannot pass for a cap.
    expect(memoryCapInForce({ cappedProcess: 1 })).toBeUndefined();
  });
});
