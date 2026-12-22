# Task G.23: lower the cap on what production's reviewer may spend

**Status: built from 2026-12-20 to 2026-12-22, on the project owner's answer to an option
question: "Lower the reviewer's to $1 a month (Recommended)". Not shown on production.
The sandbox tests passed on Cloudflare on 2026-12-22: see the end.**

## Why

Production keeps two spending caps of its own, in code (`src/limits.ts`).

| Cap | For | Billed by | Before this task |
|---|---|---|---|
| `VERIFICATION_BUDGET` | The reviewer model: its daily check, and one call for each run that is reviewed | OpenAI | $1 a day and $10 a month, the owner's decision of 2026-11-25 |
| `SPEND_CAPS` | Sandboxes | Cloudflare | $1 a day and $20 a month |

The reviewer's use on record is $0.005733 in the 30-day window that began on 2026-12-03,
all of it from the daily check: about one cent a month
(`docs/governance/spend-log.md`, "The reviewer's daily check, window by window"). So its
cap stood about a thousand times above its use.

The owner was asked whether either cap should be lowered, and was offered four answers:
lower the reviewer's to $1 a month; keep both; lower both, with sandboxes at $5 a month;
decide when the kill switch is cleared. The owner chose the first. The option spelt it
out: 10 cents a day and $1 a month, and the cap on sandboxes left at $20 a month until
there is real use to judge it by.

## What changed

`VERIFICATION_BUDGET` in `src/limits.ts` now reads 10 cents a day and $1 a month. Nothing
else in the code changed: the reviewer's access code already reads the cap from there
(`src/verify/model-access.ts`).

## What a smaller cap must not break

Before a call is sent, the access code sets aside the most that call could cost, and
refuses the call if that would take the day or the month past its cap. When the reply
comes, what the call really cost takes the place of what was set aside.

So a day's cap that is under the most one call can set aside would refuse the largest
call every day, however little had been spent. The most one call can set aside, from the
limits in the code: a request of 256 KB, read as one token a byte, and a reply of 16,000
tokens, at the price of the one model verification may use. That is 34,221 millionths
of a dollar, about 3.4 cents. A day of 10 cents has room for two such calls at once, and
for about three hundred of the daily check's size.

## What was checked

Locally. Nothing reached a model or Cloudflare.

- **Test first.** `test/verification-access.test.ts` was changed to expect the new
  figures, and failed: "expected { usdPerDay: 1, usdPerMonth: 10 } to deeply equal
  { usdPerDay: 0.1, usdPerMonth: 1 }".
- **A new test: one day has room for the largest call, on every model verification may
  use.** It passed with the old figures and passes with the new. To see that it can
  fail, the day's figure was set to 3 cents for a moment: "expected 34221 to be less
  than or equal to 30000". The figure was then set to 10 cents.
- 242 tests in ten files pass: the reviewer's access, its providers, the reviewer, the
  audit and the others the code graph ties to verification. The whole suite ran before
  the pull request was opened.

## What it does not show

- **Nothing on production.** No live check is made while the kill switch is set. With
  the switch set, the reviewer's daily check does not run, so the new cap meets no call
  until the owner clears it.
- **What real use needs.** A cent a month is the daily check alone. If runs that are
  reviewed become common, a day of 10 cents or a month of $1 can be reached; reviews are
  then refused until the window moves on. That is the owner's choice, and the figure is
  theirs to raise.
- **That a run waits for a review it cannot have.** It does not, by design and from
  before this task: a review refused for its budget leaves the result marked
  `unreviewed`, and the run goes on (`src/verify/reviewer.ts`, `src/code-tool/run.ts`;
  held by `test/reviewer.test.ts`). A smaller cap makes that likelier. By the same code a
  run's writes would go on too. No tool that writes can be called on production yet
  (`docs/decisions/3.1.3-first-write-tool.md`); whether a write should need a review that
  took place is a question to settle before one can. aramid's scheduled review raised
  this (finding `cc83efe2eea1`). Its headline, that the cap is under the cost of one
  call, is wrong: one call can cost 3.4 cents at most, and a day has 10.
  **Settled on 2026-12-22**: a run that came with criteria writes only when its review took
  place and passed (task G.28, `docs/decisions/G.28-writes-need-the-review-they-are-due.md`).
- The counters for the present windows are not reset by this. Spend already counted in a
  window stays counted against the new cap; it is far under it.

## A second change in the same pull request: how the runner runs the suite

The push gate stopped this pull request twice, each time at a test that has nothing to
do with it. Nothing was pushed either time, so nothing was merged or deployed. **What
made those two tests so slow is not established.** What is changed here lowers the load
the suite makes itself, and moves three waits out of tests' time limits. That it stops the
gate's stalls is not shown.

### What happened

The gate runs the whole suite again, beside its other checks.

| When (UTC) | The gate's run | The test given up |
|---|---|---|
| 2026-12-21, 01:06 | 2,075 of 2,076 passed | `test/label-write-route.test.ts`, "refuses another repository, a project with no grant, and a label that is not plain", at five seconds. It works in memory, waits for nothing, and takes 22 milliseconds alone |
| 2026-12-22, 03:58 | 2,077 of 2,078 passed | `test/d1-stores.test.ts`, "adds to a counter and returns the running total", at thirty seconds, its own block's limit |
| 2026-12-22, 04:02 | All passed. Run by hand, on the same commit as the second | None |

After the first, the runner's limits were raised to thirty seconds, and the record made
then said that the cause was the suite's load. The second failure showed that this was
not enough, and that the finding went further than its evidence.

### What was changed

- **The runner's limits** (`vitest.config.ts`): thirty seconds for a test and for a step
  before or after tests, in place of five and ten. Seen to fail first. A test made for
  the purpose, which waits six seconds, was given up at five before and passed after; it
  was then deleted.
- **Half the processors.** Test files run on half the processors at a time.
  `test/suite-limits.test.ts` holds this and the two limits.
- **The local runtime's startup is waited for in setup.** It is handed to a test file
  before it is ready, and the first request waits for it. In `test/d1-stores.test.ts`,
  `test/executor-dynamic-worker.test.ts` and `test/sandbox-cap-worker.test.ts` that
  request was inside the first test; it is now in the step before, which has two
  minutes. The first test of `d1-stores` took 2.3 seconds alone before, and 0.6 after.
- **Nine commands one at a time** (`test/model-budget.test.ts`). Started together they
  added 31 processes at their peak; one at a time, 8. The file takes 26 seconds alone,
  where it took 6.
- **One long test has its own limit, five minutes**: "backs up a table larger than one
  page of rows". It took 66 to 80 seconds in six runs of the suite, against two minutes.

Two more files start a local runtime and were left alone. `test/adversarial-real.test.ts`
already makes its first request in setup, with two minutes. `test/local-runaway.test.ts`
has one test, which starts and stops the runtime on purpose and has two minutes.

### What half the processors does

One run each way, on twelve processors, on 2026-12-22. The pair is not clean: another
project's test run was keeping the processors busy during both, more so during the first.

| | Six workers | Twelve workers |
|---|---|---|
| The 1,899 tests that neither wait for a runtime nor start a command, in all | 36 s | 74 s |
| Of those, over half a second | 6 | 17 |
| The test given up on 2026-12-21, and its neighbour | 510 and 312 ms | 1,551 and 1,533 ms |
| The whole suite | 157 s | 151 s |

So an ordinary test is kept waiting half as long, and the suite takes about as long: its
length is mostly that of its longest file. The setting applies on GitHub's machines too.

### What is not ruled out

- **Another project's work on the same machine.** On 2026-12-22 from 05:20, another
  session's test run on six workers had the processors at 77 to 100% before ours had
  started. Nothing shows whether one was running at either failure.
- **What a commit starts.** The two gates that failed began 10 and 21 seconds after a
  commit, whose hooks score the commit and refresh the code graph. The gate that passed
  followed no commit. Less likely than it looks: watched after a later commit the same
  day, the hooks were done in about six seconds, and nothing of theirs started in the
  half minute after.
- **The local runtime reloading** because a file in the repository changed while the gate
  ran, for the second failure.

A test that hangs still fails; it takes thirty seconds to say so, not five.

## On Cloudflare

`src/limits.ts` is on the list of files that make a run of the sandbox tests on
Cloudflare due, because the sandbox loads it. The two numbers changed are not used by
the sandbox. The rule goes by file, so the owner was asked before merging, and offered
Run, Bypass, Defer and Hold: the owner chose "Defer (Recommended)". The run is owed, on
record under `owed` in `docs/governance/cloudflare-proofs.json`, to be made as one run
with the two already owed and asked again before the kill switch is cleared.
Isolation and limits were not proven on Cloudflare when it was merged.

**The run was made the same day**, 2026-12-22, on the owner's answer "Run (Recommended)": it
passed, 18 of 18, on code that holds this change. Nothing is owed. See
`docs/decisions/G.18-cloudflare-run-rule.md`, "The first approved run".
