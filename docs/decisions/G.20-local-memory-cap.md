# Task G.20: a memory cap on the local test command, and a standing test of a looping script

**Status: built on 2026-12-20, on the project owner's answer to an option question that
day: "Memory cap plus one test (Recommended)".**

## Why

Task G.19 measured what a runaway script does in the local Workers runtime. Two things
were left for the owner to choose:

- Nothing local stops a script from taking raw bytes. One took 2 GB and completed.
- A looping script is ended only when the runtime is shut down. The test suite does
  shut it down, and leaves nothing behind, but only a temporary test had shown it.

The owner was offered four answers: a memory cap on Windows plus one standing test; the
standing test only; the full outside runner of the draft plan; nothing more. The owner
chose the first.

No script written by a model runs locally today. Only the project's own test scripts
do. The cap is a bound for a mistake in one of those, and for the day that changes.

Nothing here reaches Cloudflare, and nothing here costs money.

## What was built

### The cap, on Windows

- `npm test` now reads `vitest.config.ts`, which names one step to run before any test
  file: `test/memory-cap.setup.ts`.
- That step puts the test command itself in a Windows Job Object that limits the memory
  each process in it may commit: 4 GB a process (`MEMORY_CAP_MB` in
  `test/memory-cap.ts`). Every process started afterwards is in the job by inheritance:
  the test processes, and both processes of the local runtime.
- Nothing has to be remembered. There is no second command: `npm test` is capped.
- If the cap cannot be set, no test starts, and the message says how to run without it
  knowingly: `EXECWARD_NO_MEMORY_CAP=1`. A run started that way prints
  "NO MEMORY CAP on this test run".
- Elsewhere nothing is added. On GitHub the bound is the job's 15-minute limit (task
  G.19) and a machine that is thrown away.
- The tests on Cloudflare have their own configuration and are not touched.

How the Windows side works (`test/memory-cap.ps1`, called only by `test/memory-cap.ts`):

- Windows' own PowerShell is started by its full path, and the helper by its full path
  in the repository, so nothing on the `PATH` or in the folder can stand in for either.
- It is started with `-ExecutionPolicy Bypass`, for that one file: Windows refuses to
  run a script file by default.
- The helper leaves the capped process a handle to its job. A job keeps its limit while
  a process is in it, but keeps its name only while a handle is open. With the handle,
  a test can ask Windows about the job by name for as long as the test command lives.
- The helper ends nothing. The job has no setting that ends processes.

### The standing test

`test/local-runaway.test.ts` starts a local runtime and:

1. sends a script that only waits, with a time limit of 60 ms: it is answered as a
   timeout. This is the control: the executor's limit works while the thread is free;
2. sends `while (true) {}` with 50 ms of processor and 200 ms of time: no answer in
   three seconds;
3. shuts the runtime down: the request now fails, where before it only hung;
4. reads the process list: none of the runtime's processes is left.

It runs on every platform. The process list comes from PowerShell on Windows and from
`ps` elsewhere.

## What was checked

All on 2026-12-20, on the project owner's Windows machine (Windows 11, 47.9 GB of
memory; `wrangler` 4.173.0, `workerd` 1.20261208.1, `vitest` 5.1.1, Node 24.16.0).

| Check | Result |
|---|---|
| The cap's tests, before the code existed | Failed: the module was missing |
| A process started after its parent capped itself at 384 MB, asked to take 640 MB | Stopped short. The control, with no cap, held all 640 MB |
| Is the cap in force for the tests themselves? A process that a test starts asks Windows | In the capped job, at 4,096 MB. This test failed twice while it was built, each time for a cause then found: Windows reports only the innermost job, and a job loses its name when the helper ends |
| The same tests with the cap turned off | 22 pass, and the run prints "NO MEMORY CAP on this test run" |
| The whole suite under the cap | 2,026 tests in 105 files pass, in 135 seconds. The job itself counted the most any one process committed: 661 MB. That is most likely this task's own control, which takes 640 MB on purpose; which process it was is not recorded |
| What the cap costs | 0.76 to 0.85 seconds a run, three readings |
| In the local runtime, under the suite's cap, a script that asks for 5 GB of raw bytes | Refused: an ordinary script error, "Array buffer allocation failed", after 129 ms. The runtime stayed up, with the same two processes, and served the next run. With the cap off, the same script was given all 5 GB |
| A looping script through the test suite, hands off, under the cap | As in G.19: the test timed out at 20 seconds, the runtime was shut down in 108 ms, the command ended with exit code 1 after 23.4 seconds, nothing was left |
| The test command ended by force during the loop, under the cap | As in G.19: two seconds later the test process and both runtime processes were gone |
| The standing test | Passes, in about 11 seconds by itself |
| The standing test with the shutdown taken out | Fails: "runtime processes still running after the shutdown", naming both |
| The standing test with a script that ends | Fails: an answer came where none should |

The rows about 5 GB, the hands-off run and the forced end were run by scripts kept
outside the repository, as in G.19: they take memory and spin a processor on purpose.
The two broken copies of the standing test were made for the check and deleted.

## What this does not do

- **It does not cap ordinary values.** A script that builds very large arrays or
  strings still ends with the runtime process dying, as G.19 found. The cap makes that
  happen sooner, and the runtime is started again as before.
- **It does not stop a loop.** Nothing local does. The test suite's own time limit and
  shutdown do, and the standing test now shows the shutdown.
- **Windows only.** The cap is not built for Linux or macOS, and nothing was measured
  there by hand. The standing test does run there: it passed on GitHub's Linux in 5.3
  seconds, in the check on the merged change (2026-12-20). So on Linux too, a looping
  script got no answer, the shutdown ended it and no runtime process was left.
- **Not the sandbox's memory limit.** That one is enforced on Cloudflare, per sandbox,
  and is proven only by a run there (task G.18). This cap is 4 GB for a whole process,
  and exists so that a mistake cannot take the machine's memory.
- A test that itself needs more than 4 GB in one process would now fail. None does: the
  largest takes 661 MB.
- The standing test needs a quiet repository for its three seconds. A file saved in the
  repository makes the local runtime reload, and a reload also ends the script.

## Where it lives

- `vitest.config.ts`, `test/memory-cap.setup.ts`, `test/memory-cap.ts`,
  `test/memory-cap.ps1`, `test/memory-cap.test.ts`.
- `test/local-runaway.test.ts`.
- The measurement this rests on: `docs/decisions/G.19-local-runaway-measurement.md`.
