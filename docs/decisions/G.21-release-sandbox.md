# Task G.21: let go of a sandbox's call when a run ends

**Status: built on 2026-12-20, on the project owner's answer to an option question that
day: "Yes, release at run's end (Recommended)". The sandbox tests passed with it on Cloudflare on
2026-12-22: see the end.**

## Why

The project owner's requirement: every script gets a fresh sandbox, and old sandboxes
are released properly so that the system can reuse the resources.

What was true before this task, read from the code (`src/executor/dynamic-worker.ts`):

- Every run makes its own sandbox (`loader.load(...)`, once in every run). Nothing is
  reused.
- When a run ended, the executor cleared its timer, closed the bridge to the host's
  tools and closed the host. It let go of nothing the sandbox had handed it.

Cloudflare's page on the lifecycle of RPC (read 2026-12-20) says the platform lets go of
all of it by itself when the request is done, and that code should still do so itself,
"for best performance", as soon as it is finished with it.

The owner was asked whether "ExecWard releases its handles, with that limit written
beside it" is enough, and was offered three answers: release when a run ends; the same
plus a setting in production that cancels a run past its time limit at once; no change
to the code, only a record. The owner chose the first.

## What can be let go of

Asked of the local Workers runtime itself (`workerd` 1.20261208.1, production's
compatibility date), by a probe kept outside the repository:

| What the executor holds | Carries a disposer? |
|---|---|
| The sandbox, as `load()` returns it | No |
| The sandbox's entrypoint | No |
| The call to the sandbox's `run()` | Yes. It is callable: `typeof` says "function" |
| The report the call returns | Yes |

- Letting go of the call after it has returned lets go of its report with it. Letting go
  a second time does nothing. What was read from the report stays readable.
- So there is one thing to let go of: the call. The sandbox itself has no handle that
  can be let go of; the platform ends it.

## What was built

In `src/executor/dynamic-worker.ts`, when a run ends, however it ends:

1. the timer is cleared and the bridge is closed, as before;
2. the call is let go of, and so its report;
3. the sandbox and its entrypoint are let go of too if they carry a disposer. Today they
   carry none, so this does nothing; it is there for a runtime that gives them one;
4. the host is closed, as before.

A failure to let go changes nothing: the run is over and its outcome is decided.

Production's settings are not changed.

### A run past its time limit

Letting go of a call that has not returned does not stop it. Measured in the local
runtime:

| Setting | A waiting call, let go of |
|---|---|
| As production is set (compatibility date 2026-11-13, no flags) | Went on, and returned by itself two seconds later. Cloudflare's page: "The call runs to completion, and its result is disposed when it arrives" |
| With the flag `rpc_dispose_cancels_call` | Ended at once: "AbortError: The RPC call was canceled because its promise was disposed" |

- The script can reach nothing in that time: the bridge is closed first, as before.
- Cloudflare makes that flag the default from compatibility date 2027-01-12. When this
  project moves its date past that, a run past its time limit will be cancelled when it
  is let go of, with no further change here. The owner chose not to set the flag now.
- In neither case is a looping script stopped by this. Cloudflare's page: "The method's
  JavaScript is not interrupted." On Cloudflare the processor limit stops a loop;
  locally nothing does (task G.19).

## What was checked

All on 2026-12-20, on the project owner's Windows machine. Nothing reached Cloudflare.

| Check | Result |
|---|---|
| New tests in Node, with a stand-in for the Worker Loader, before the change | 10 failed: nothing was let go of |
| The same after the change | 16 pass |
| The call is let go of once, for a run that completes, throws, runs past its time limit, is ended at the platform's processor or memory limit, makes too many calls, or faults | Yes, each |
| A disposer that throws | The outcome stands, and the rest is still let go of |
| Two runs | Two sandboxes, each let go of |
| A script that is not JavaScript | No sandbox is made |
| **The real executor in the real local runtime**: after a run, is a function carried by the report still callable? | Refused: "RPC stub used after being disposed." Controls in the same probe: a call not let go of answered; a call let go of by hand was refused |
| The executor's tests in the local runtime, the adversarial tests and the tests that guard the sandbox's paths | 174 pass in 7 files |

One fault was found and fixed on the way. The first version skipped anything whose
`typeof` was not "object", and the tests passed, because the stand-in's call was a
plain promise. The runtime's call is callable. With that version the probe above
answered "pong": the real call was not let go of. The stand-in now has the runtime's
shape, and the tests failed against the first version before it was corrected.

### The platform's two limit messages

The same stand-in closes a gap that was already known: no local test showed what the
executor does with the two messages Cloudflare uses when it ends a sandbox at a limit.

| The call fails with | The executor reports |
|---|---|
| "Worker exceeded CPU time limit." | `timeout`: "the run used more than its 50 ms of CPU time" |
| "Worker exceeded memory limit." | `quota_exceeded`: "the run used more memory than the sandbox allows" |
| A message that only contains those words | `sandbox_fault`, with the platform's words kept for the audit log |
| Those words thrown as something that is not an error | `sandbox_fault`, the same |

With the two limits mixed up in the code, four of these tests fail. They do not show
that Cloudflare still sends those messages: only a run there does.

## What this does not show

- **That Cloudflare reuses anything.** This shows ExecWard lets go. What the platform
  does then cannot be seen from here.
- **Anything on Cloudflare.** Every check above is local. The local runtime is built
  from the same code as Cloudflare's, but it is not Cloudflare: its version is its own,
  and it enforces no limits.
- That a sandbox is ended sooner. Its handle cannot be let go of; only the call can.

## On Cloudflare

This change is to `src/executor/`, so by the rule in `CLAUDE.md` a run of the sandbox
tests on Cloudflare came due: the sandbox part, about 65 sandboxes on the test Worker.

The owner was asked before the change was merged, by option question, and was offered
Run, Bypass, Defer and Hold. The owner chose **"Defer (Recommended)"**:

- The change is merged without a run. **Isolation and limits are not proven on
  Cloudflare for it.**
- The run is owed, and is on record under `owed` in
  `docs/governance/cloudflare-proofs.json`. It is to be made as one run with the run
  already owed, and asked again before the kill switch is cleared.
- Production runs no scripts while the kill switch is set, so this change cannot run
  there before then.
- The test GitHub token is due to expire about 2026-12-25 (the owner's report). A run
  after that needs a new token first.

The answer is also in `docs/governance/spend-log.md`. Nothing was spent.

**Made on 2026-12-22**, as one run with the two others owed, on the owner's answer "Run
(Recommended)": the sandbox part passed on Cloudflare, 18 of 18, with this change in it.
What it does not show is that a sandbox is ended sooner. See
`docs/decisions/G.18-cloudflare-run-rule.md`, "The first approved run".

## Where it lives

- `src/executor/dynamic-worker.ts`: `release`, and the end of `execute`.
- `test/executor-release.test.ts`.
- The probes are outside the repository; the tables above are enough to write them again.
