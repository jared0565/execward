# Task G.19: what a runaway script does in the local runtime, measured

**Status: measured on 2026-12-20, on the project owner's Windows machine. One thing was
changed as a result: every job on GitHub now has a time limit. What else to build is
the owner's choice and is not decided here.**

Later the same day the owner chose: a memory cap on Windows and one standing test. That
is task G.20, `docs/decisions/G.20-local-memory-cap.md`.

## Why it was measured

Local tests run scripts in the local Workers runtime. That runtime does not enforce
the sandbox's limits (task 1.2.8). The project owner asked that a runaway script be
kept from running on: "there must be a way to avoid this". Before building anything,
the question was what happens today.

Nothing here reaches Cloudflare. The local test Worker binds nothing remote.

## What was run

Each script ran in a fresh local runtime, through the test Worker's own route for one
script (`test/workers/harness.ts`), with the limits shown. An outside deadline stood
over every run. Processor use and memory are those of the runtime's two `workerd`
processes, read from Windows.

- Machine: Windows 11, 12 logical processors, 47.9 GB of memory.
- Versions: `wrangler` 4.173.0, `workerd` 1.20261208.1, `vitest` 5.1.1, Node 24.16.0.
- The memory scripts each had a ceiling of their own. None was run without one.

## What happened

### A script that loops

| Script | Limits given | Result |
|---|---|---|
| Waits on a slow tool (the control) | 60 ms of time | Answered as a timeout: "the run did not finish within 60 ms". The runtime went quiet and served the next run |
| `while (true) {}` | 1 s of processor, 2 s of time | **No limit fired. No answer in 64 seconds.** The runtime used one whole processor throughout and served no other run. Memory stayed flat at 173 MB |
| `while (true) { await null; }` | The same | The same, for the half minute it was watched |

- The executor's time limit cannot fire here. It is a timer in the same runtime, and
  the loop never lets a timer run. It does fire for a run that waits, as the control
  shows.
- The loop ended only when the runtime was shut down. Shutting down worked every time
  and left no process.

### A script that takes memory

| Script | Result | Runtime's memory |
|---|---|---|
| 2 GB of raw bytes, held three seconds | **Completed. Nothing stopped it** | 2,221 MB while held; 172 MB afterwards; the same processes |
| 100 arrays of a million numbers | Completed | 561 MB |
| 200 arrays | Completed | 949 MB |
| 300 arrays | Completed | 1,337 MB |
| 400 arrays, and 500 | **The runtime process died and was started again** | Back to 182 MB, in a new process |

- Raw bytes have no limit locally. A script with no ceiling of its own would go on
  until the machine ran out.
- Ordinary values are stopped somewhere between 1.3 GB and 1.7 GB of the runtime's
  memory, by the runtime process dying. The highest reading before it died was
  1,598 MB. The request was answered "Network connection lost", HTTP 500, by the local
  runtime's own front end. ExecWard's executor reported nothing.
- On Cloudflare the same kind of script is ended at the sandbox's memory limit and
  reported as a quota (`test/deployed/sandbox.deployed.ts`). That cannot be shown
  locally.

### The command is interrupted

| What was ended by force, mid-run | Left behind |
|---|---|
| The command that started the runtime, six seconds into the loop | Nothing. Both runtime processes were gone two seconds later |
| The same, while a script only waited | Nothing |
| `vitest`'s main process, six seconds into the loop | Nothing. The test process and both runtime processes were gone two seconds later |

### Through the test suite, hands off

A test sent the loop and gave itself 20 seconds.

- `vitest` failed the test at 20 seconds: "Test timed out in 20000ms".
- The file's `afterAll` then shut the runtime down, in 47 ms.
- `vitest` ended with exit code 1 after 22.6 seconds. No process was left.

## What it means

- **The test suite already stops a loop.** Only four files start the local runtime,
  all of them tests: `test/adversarial-real.test.ts`, `test/d1-stores.test.ts`,
  `test/executor-dynamic-worker.test.ts` and `test/sandbox-cap-worker.test.ts`. Each
  sets a time limit on its tests and shuts the runtime down in `afterAll`. No command
  outside the tests starts it.
- **No script written by a model runs in the local runtime.** The eval and the
  real-run scripts send theirs to the test Worker on Cloudflare (task G.17). A local
  loop can only come from a script in a test file.
- **Nothing was left behind in any case measured**: pass, timeout, a dead runtime,
  or the command ended by force.
- **Memory is the gap.** Nothing local limits raw bytes. A test's time limit would
  end such a script, but only after it had taken as much as it could in that time.
- **The outer bound was missing on GitHub.** No job had a time limit, so a hang there
  would have run for six hours, GitHub's default.

## What changes now

Every job in every workflow has `timeout-minutes: 15`. The slowest job of the last
twelve runs of each took 101 seconds. `test/workflow-limits.test.ts` fails if a job
has no limit, or one over half an hour.

## What is left for the owner to choose

The draft plan asked for a watchdog outside the runtime, a memory cap by a Windows Job
Object or a Linux control group, and a check that nothing is left behind. Measured
against that:

- The watchdog exists, as `vitest`'s time limit and `afterAll`. What is missing is a
  standing test that shows it. The run above used a temporary test file.
- The check for leftovers found none. The same standing test can keep showing it.
- A memory cap is the one new thing that would stop something nothing stops today.

## Limits of this measurement

- Windows only. The job on GitHub runs Linux, and nothing was measured there.
- Each case ran once or twice. Memory is one reading a second, not a peak.
- Not measured: Ctrl+C; closing the terminal; a test file with no `afterAll`; a memory
  script with no ceiling; a limit on address space, which the audit guessed would stop
  the runtime as it starts.
- One reading was thrown away. The first run of the plain loop went quiet after 15
  seconds. A pull request's checkout was changing files in the folder at that moment,
  which most likely made the runtime reload. Run again twice on a quiet folder, the
  loop never went quiet.
- The scripts that measured are not in the repository: they spin a processor on
  purpose. The cases above are enough to write them again.
