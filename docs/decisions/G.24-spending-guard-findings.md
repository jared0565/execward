# Task G.24: seven findings on spending, read and decided

**Status: built on 2026-12-22. Five findings fixed, two waiting for the project owner's
decision. Nothing was run that bills.**

aramid's scheduled review is a model that reads this repository's commits. After tasks
G.22 (the monthly budget for model spend) and G.23 (the reviewer's lower cap) it wrote
seven findings. They were read against the code under task G.12, on the owner's rule for
the earlier ones: fix what is real and cheap.

## The findings

| Finding | What it says | What was found | Decided |
|---|---|---|---|
| `4e2a8cc59237` | `eval-suite --resume` trusts the costs in the results file | Real, and worse than it says | Fixed |
| `8ee9fd4e5d12` | Two scripts writing the ledger at once lose an entry | Real. G.22's record accepted it, because runs are asked for one at a time. Several sessions share this repository, so that is not enough | Fixed |
| `2c47434c3b13` | `EXECWARD_MODEL_LEDGER` turns the budget off, and lets a file be overwritten | First half real. Second half mostly not: a file that is not a whole ledger is refused before anything is written | Fixed |
| `3008310022a8` | The ledger's temporary file has a name that can be guessed | Real and minor | Fixed |
| `d472de12b623` | `eval-one` has no cap of its own | Real. The owner was told on 2026-12-20 | Fixed |
| `cc83efe2eea1` | The reviewer's lower cap makes refused reviews likelier, and a refused review does not stop a run | The headline (the cap is under the cost of one call) is wrong. The rest is right, and is the design from before G.23 | Open, for the owner |
| `ae7ec569b0b7` | The new test shows room for one large call a day, and nothing about a refused review | Partly answered: a review refused for its budget is tested (`test/reviewer.test.ts`). What it should do to a write is the question above | Open, with it |

The last two come to one question: **should a write need a review that took place?**
Today a result whose review was refused is marked `unreviewed`, and the run goes on, its
writes too. No tool that writes can be called on production yet, so it is to be settled
before one can. `docs/decisions/G.23-reviewer-budget.md` says more.

**Settled later the same day** by the owner: "Only if one was due (Recommended)". See task
G.28, `docs/decisions/G.28-writes-need-the-review-they-are-due.md`.

## The one that mattered

An evaluation can be carried on with `--resume`. It adds up what the results file says
the earlier runs cost. A result with no cost in it made that total "not a number", and
both of the comparisons that follow answer "no" to that:

- is there anything left of the cap to enter in the ledger? No: **the run was not entered**;
- has the run spent its cap? No, at every step: **nothing stopped it**.

So a paid run could go on past its cap with no record of it. No such run is known: the
21 results files on the owner's machine hold 2,008 results, and every one has a cost. It
took a file that was edited, or a cost that was not a number when it was written. The
month's budget was also looked at late, after the approval for Cloudflare and the keys.

## What changed

- **Carrying on an evaluation** (`scripts/eval-resume.ts`, `scripts/eval-suite.ts`). The
  results file is read first. A result whose cost is not an amount of 0 or more stops the
  run, naming the line. Then the month's budget is checked for what is left to spend,
  before any approval or key.
- **The cap's own test** (`capReached` in `scripts/model-budget.ts`). A total that is not
  a number counts as spent. The evaluations and the trial use it.
- **A cost the route reports** (`src/eval/providers/openrouter.ts`) is taken only when it
  is an amount. Otherwise the run is counted at list price. A reported cost of `null`
  used to be counted as nothing. This one was not in the findings.
- **One writer at a time.** The ledger is read and written under a lock, a file beside it
  that only one process can make. It is held for the write, never for the run. A run that
  finds it waits ten seconds and then refuses, naming the lock. It never removes a lock
  that is not its own. The temporary file has a random name and must be new. Git ignores
  both.
- **A run that cannot report** says what it spent, and that its entry stays at its cap.
  The commands that also use Cloudflare still print their count of sandboxes.
- **Another ledger is refused when a model key is set.** The finding asked for a marker
  that only tests set. A marker is one more variable; a key is what a paid run cannot do
  without.
- **`eval-one` stops at 5 cents.** It starts no further route once that is reached, says
  so, and exits 1. It cost about $0.0005 when last run.

## What was checked

Locally, with no key in reach of any script that was started.

- **Test first.** `test/spending-guard.test.ts` (23 cases) could not load before the code
  was there, and the four new cases for a reported cost failed on the old code. All pass.
- **Each fix was then taken out by itself**, and the cases meant for it failed: the lock
  (3 cases, one of them two processes that enter 25 runs each at the same time), the cost
  of a result (7), the cap's own test (2), the other ledger (3), the early look at the
  budget (1), the trial's stop (2). The files were put back as they were.
- **Three evaluations are started for real** with `--resume`: one on results with no cost,
  one with more left to spend than the month has, and one that fits, as the control.

## What it does not show

- **No paid run has been through this code.** The first one's entry in the ledger is
  still to be read before it is committed.
- **It is still a count and not a wall.** Anyone who can edit the ledger or the scripts
  can get past it.
- **A line cut off by an interruption is passed over**, so what that run cost is not
  counted. Resuming would otherwise be impossible after the very thing it is for. The
  script now says so, and how many.
- **Caps are looked at between runs.** The evaluations have four going at a time, so they
  can end a little past the cap. What was spent is entered as it was.
- **A run that is killed while it writes the ledger** leaves the lock behind, and every
  later run refuses until a person removes it. That errs on the side of not spending.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due. The
three runs that are owed stay owed. (They were made later the same day, as one run that
passed: `docs/decisions/G.18-cloudflare-run-rule.md`.)
