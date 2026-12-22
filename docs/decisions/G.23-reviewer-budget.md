# Task G.23: lower the cap on what production's reviewer may spend

**Status: built on 2026-12-20 and 2026-12-21, on the project owner's answer to an option
question: "Lower the reviewer's to $1 a month (Recommended)". Not shown on production,
and not proven on Cloudflare: see the end.**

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
- The counters for the present windows are not reset by this. Spend already counted in a
  window stays counted against the new cap; it is far under it.

## A second change in the same pull request: how long the runner waits for a test

The first try at this pull request was stopped at the push gate, by a test that has
nothing to do with it.

- **What happened.** The check chain's own run of the whole suite passed: 2,076 tests.
  The push gate then ran the suite again, beside its other checks, and one test was
  given up at five seconds: "refuses another repository, a project with no grant, and a
  label that is not plain" (`test/label-write-route.test.ts`). Nothing was pushed, so
  nothing was merged or deployed.
- **What that test is.** It works in memory, with GitHub made up. Alone it takes 22
  milliseconds. Nothing in it waits for anything.
- **What was measured.** The whole suite, run once beside the type check and the linter,
  as the gate may run it: all 2,076 passed, and that test took 461 milliseconds, and its
  neighbour 529 against 72. Twenty times slower, in the half minute when six local
  runtimes start. That one run did not reach five seconds; the gate's did.
- **So the cause is the load, not the test or this change.** The runner gives a test
  five seconds and a step before or after tests ten, unless told otherwise. Those figures
  had already failed one sound step here the day before: the one in task G.22's test,
  which was given four minutes of its own.
- **What was changed.** `vitest.config.ts` gives a test and a step thirty seconds each.
  `test/suite-limits.test.ts` holds the two figures, and was seen to fail first. A test
  made for the purpose, which waits six seconds, was given up at five before the change
  and passed after it; it was then deleted.
- **What it costs.** A test that hangs still fails. It takes thirty seconds to say so,
  not five. Tests that time something themselves are not touched.
- **What it does not show.** That thirty seconds is always enough. The slowest stall
  seen is a little over five seconds, once.

## On Cloudflare

`src/limits.ts` is on the list of files that make a run of the sandbox tests on
Cloudflare due, because the sandbox loads it. The two numbers changed are not used by
the sandbox. The rule goes by file, so the owner was asked before merging, and offered
Run, Bypass, Defer and Hold: the owner chose "Defer (Recommended)". The run is owed, on
record under `owed` in `docs/governance/cloudflare-proofs.json`, to be made as one run
with the two already owed and asked again before the kill switch is cleared.
Isolation and limits are not proven on Cloudflare for this change.
