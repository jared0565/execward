# Task G.16: the test Worker on Cloudflare makes only so many sandboxes

**Status: built, and shown locally, on 2026-12-20. Not yet in force on Cloudflare: the
test Worker there is still the one deployed on 2026-11-30, which has no cap. What is
still owed is at the end.**

## What was wrong

Cloudflare bills each sandbox (a Dynamic Worker) beyond the 1,000 a billing cycle that
the plan includes, at $0.002. Its invoice of 2026-12-19 charged $40.39 for 21,197 of
them (`docs/governance/spend-log.md`; reported by the project owner, not seen by a
session).

Production limits how many runs a project may start (`src/limits.ts`). The test
Worker's routes call the executor directly, so nothing limited it at all. By inference
nearly all of the 21,197 were made there, in test runs.

Two things were done before this, and neither is a stop:

- Since 2026-12-19 the GitHub workflow that ran the tests starts only by hand. That
  stops GitHub from starting a run. It does not stop a loop, a script run twice, or
  anyone who holds the test secret.
- The owner's rule is that anything that can bill is asked first. A rule is kept by
  whoever remembers it.

Cloudflare offers nothing that stops this charge (its documentation, read
2026-12-20). A budget alert only sends an email, the day after. Its spending limit for
Workers lists requests and processor time, not sandboxes made, and covers the whole
account.

## What changes

The test Worker counts every sandbox before it makes it, and makes none past its cap:

| | |
|---|---|
| A day (UTC) | 300 |
| A billing cycle (from the 19th of a month) | 500 |

The numbers are the project owner's, chosen by option question on 2026-12-20 from
"300 a day, 500 a cycle (Recommended)", "300 a day, 1,000 a cycle", "150 a day, 300 a
cycle" and "No cap". One full run of the deployed tests makes about 75 to 100
sandboxes (counted in the test files, not measured). So the cap allows about three
full runs in a day and five in a cycle, and tests alone can never use more than half
of the 1,000 the account shares.

- `test/workers/sandbox-cap.ts` holds the cap.
- `test/workers/deployed.ts`, the entry point that is deployed, hands the rest of the
  test Worker a loader that goes through it.
- A request during which a sandbox was refused is answered `429`, with both counts,
  both caps and the time the cap opens again, in place of whatever it would have
  answered.
- `GET /sandbox-count`, behind the test secret like everything else, gives the two
  counts and the caps. It makes no sandbox.

Nothing in `src/` changes. Production is not touched. The local test harness has no
cap: a local run costs nothing.

## Choices

- **In the test Worker, not in the tests or the scripts.** What failed in November was
  the caller. A limit in the caller would have failed with it.
- **Counted before the sandbox is made, by one statement.** The statement adds one to
  the day's count only while the day and the cycle are both under their caps. Two
  requests at once cannot both take the last place. A refusal is not counted.
- **If the count cannot be kept, no sandbox is made.** The answer is `503`.
- **The first sandbox of a request is counted before the request is served.** A run's
  time limit starts the moment the executor asks for its sandbox. One deployed test
  gives a run 60 ms and expects its first tool call inside them. A call to the
  database at that moment would be taken out of the run's own time, and that test
  would fail at random, on a platform where a second run costs money. So the place is
  taken first, and given back if the request made no sandbox. A further sandbox of the
  same request is counted when it is asked for. Only the adversarial route makes many
  in one request. Its runs have 30 seconds, but for one case with 60 ms, which is
  judged by how few calls got through: a later start cannot make that worse.
- **A table of its own.** The tests drop and recreate the test database's other
  tables. None drops `test_sandbox_count`.
- **No setting.** No request, variable or binding can raise the cap or move the
  clock. Raising it is a change to the file, through a pull request, and the owner's
  decision.
- **Days and cycles in UTC, the cycle from the 19th.** The 19th is the date on the
  invoice. Where Cloudflare draws the line between two cycles is not stated there, so
  the count may be off by some hours at a cycle's edge.

## What it costs

- One small write to the test database for each request to the test Worker, and a
  second for a request that makes no sandbox. Cloudflare's plan includes far more
  database writes than the tests make.
- **Latency figures from the test Worker now include that write.** `npm run
  measure:latency` (task 1.9.4) times requests from outside, so its figures from here
  on are a few milliseconds higher than the ones on record, for a reason that is not
  in production.
- **A latency measurement at its usual size no longer fits in a day.** Found while
  building this: the script runs 11 cases that each make a sandbox, 40 times each
  after two warm-up requests. That is 462 sandboxes for one measurement, and 1,122 at
  100 samples. Under the cap it fits in a day at 25 samples or fewer (297). The script
  is changed to say so before it starts in the task that follows this one.

## How it was checked

- `test/sandbox-cap.test.ts`, 35 cases. The counting runs on SQLite, which is what the
  database on Cloudflare is. They cover the day and the cycle a moment falls in; the
  exact number made when more are asked for, in one request and over many; a new day
  and a new cycle; a database that fails; that the first sandbox of a request starts
  with no call to the database; and that a failure of the sandbox itself is passed on
  unchanged, so a platform limit still reads as one.
- `test/sandbox-cap-worker.test.ts`, 7 cases. The deployed entry point runs in the
  local Workers runtime with the real loader and a local database. Asked for 320
  sandboxes, 16 at a time, it made exactly 300 and answered `429` to the other 20.
  **Before the change the same test made all of them**: it was run first and seen to
  fail that way. The same file is the first local test of the entry point's own gate,
  the test secret.
- Not checked: anything on Cloudflare. A local database is one process; Cloudflare's
  is not, though it also takes one write at a time.

## Still owed

1. **Deploy the test Worker**, so the cap is in force. Until then the one on
   Cloudflare has none. Deploying is not billed, and it is the owner's go: it also
   puts twenty days of other changes, and the `wrangler` version of pull request 173,
   on the test Worker.
2. **Show it on Cloudflare without making a sandbox.** Read `/sandbox-count`. Then set
   today's count to 300 by hand in the test database, ask for one sandbox, expect
   `429`, and set the count back.
3. **At the first approved run of the deployed tests**, read the count before and
   after. The difference is what the run made, and goes in the spend log.
