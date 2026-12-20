/**
 * A cap on the memory the test command and everything it starts may take (task G.20).
 *
 * Why: the local Workers runtime does not enforce the sandbox's memory limit. Measured
 * on 2026-12-20 (task G.19), a script took 2 GB of raw bytes there and completed.
 * Nothing local would have stopped one with no ceiling of its own.
 *
 * How: on Windows the test command puts ITSELF in a Job Object that limits the memory
 * each process in it may commit (./memory-cap.setup.ts, before any test file). Every
 * process it starts afterwards is in the job by inheritance: the test processes and
 * the local runtime. Under the cap a script that takes raw bytes is refused them, and
 * gets an ordinary error. Nothing has to be remembered: `npm test` is capped.
 *
 * Not elsewhere: on GitHub the job has a time limit and the machine is thrown away.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The cap for a test run: 4 GB a process. The suite's own processes use a fraction of it. */
export const MEMORY_CAP_MB = 4096;

/** Set to run the tests with no cap, knowingly. The run says that it is uncapped. */
export const NO_CAP_VARIABLE = "EXECWARD_NO_MEMORY_CAP";

/** Where the setup leaves the id of the process it capped, for a test to ask Windows about. */
export const CAPPED_PROCESS_VARIABLE = "EXECWARD_MEMORY_CAPPED_PROCESS";

export type CapOutcome = { readonly capped: true; readonly megabytes: number } | { readonly capped: false; readonly why: string };

interface Surroundings {
  readonly platform?: NodeJS.Platform;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Runs a program and gives back what it printed. Throws if it fails. */
  readonly run?: (file: string, args: readonly string[]) => string;
}

const HELPER = fileURLToPath(new URL("./memory-cap.ps1", import.meta.url));

/** Windows' own PowerShell by its full path, so that nothing on the PATH or in the folder can stand in for it. */
const powershell = (environment: Readonly<Record<string, string | undefined>>): string => `${environment.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

const helperArguments = (...rest: string[]): string[] => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER, ...rest];

const runForReal = (file: string, args: readonly string[]): string => execFileSync(file, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

const firstLine = (error: unknown): string => {
  const failed = error as { stderr?: unknown; message?: unknown };
  const text = typeof failed.stderr === "string" && failed.stderr.trim() !== "" ? failed.stderr : String(failed.message ?? error);
  return (text.trim().split(/\r?\n/)[0] ?? "").trim();
};

/**
 * Puts a process, and everything it starts afterwards, under a cap on the memory each
 * may take. Throws when the cap cannot be set: tests do not start uncapped by accident.
 */
export function capMemory(options: { readonly pid: number; readonly megabytes: number } & Surroundings): CapOutcome {
  const { pid, megabytes, platform = process.platform, environment = process.env, run = runForReal } = options;
  if (!Number.isInteger(megabytes) || megabytes < 64) throw new Error("a memory cap must be a whole number of MB, 64 or more");
  if (platform !== "win32") return { capped: false, why: "only Windows is capped; elsewhere the bound is the job's time limit and a machine that is thrown away" };
  if (environment[NO_CAP_VARIABLE]) return { capped: false, why: `turned off by ${NO_CAP_VARIABLE}` };

  const refused = (why: string): Error => new Error(`The memory cap could not be set: ${why}. Nothing was started. To run without the cap, knowingly, set ${NO_CAP_VARIABLE}=1.`);
  let said: string;
  try {
    said = run(powershell(environment), helperArguments("-ProcessId", String(pid), "-LimitBytes", String(megabytes * 1024 * 1024))).trim();
  } catch (error) {
    throw refused(firstLine(error));
  }
  if (said !== "capped") throw refused(`the helper answered "${said.slice(0, 80)}"`);
  return { capped: true, megabytes };
}

/**
 * The cap, in MB, that a process started from here runs under, as Windows reports it:
 * whether such a process is in the job made for `cappedProcess`, and that job's limit.
 * Nothing when it is in no such job, when no process is named, and where it is not Windows.
 */
export function memoryCapInForce(options: { readonly cappedProcess: number | undefined } & Surroundings): number | undefined {
  const { cappedProcess, platform = process.platform, environment = process.env, run = runForReal } = options;
  if (platform !== "win32") return undefined;
  if (cappedProcess === undefined || !Number.isInteger(cappedProcess) || cappedProcess <= 0) return undefined;
  const said = run(powershell(environment), helperArguments("-Query", "-ProcessId", String(cappedProcess))).trim();
  if (!/^\d+$/.test(said)) throw new Error(`the helper answered "${said.slice(0, 80)}" when asked for the cap in force`);
  const bytes = Number(said);
  return bytes === 0 ? undefined : bytes / (1024 * 1024);
}
