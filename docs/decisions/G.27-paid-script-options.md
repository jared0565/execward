# Task G.27: the scripts that can call a paid model do what was typed, or do not start

**Status: built on 2026-12-22. Nothing was run that bills.**

## Why

Tasks G.25 and G.26 found commands that passed over an option they did not understand. The
four scripts that can call a paid model did the same. There it costs money.

## What was found

| Script | What was typed | What it did |
|---|---|---|
| `scripts/sandbox-review.ts`, `scripts/eval-suite.ts` | `--dry-run`, misspelt | Went on to the paid run |
| `scripts/eval-one.ts`, `scripts/app-real-run.ts` | `--dry-run`, which they do not have | Went on to the paid run |
| `scripts/app-real-run.ts` | `--cap=0.25` | Ran with its usual cap of **$1** |
| `scripts/eval-suite.ts` | `--only=ID` | Ran every task |
| `scripts/eval-suite.ts` | `--resume` with a file that is not there | Started the whole suite again |
| `scripts/sandbox-review.ts` | `--recheck` without `--writes` | Ran the first review, not the one asked for |

What stood in the way was each run's cap, the month's budget of $5, the keys, and for the
two that use Cloudflare the project owner's approval in words. So a slip could cost up to
the cap, and never go unrecorded.

No such run is known. The 18 commands with options in this repository's records use only
options the scripts know.

## What changed

- **The options are read strictly**, with the reader of task G.25
  (`paidCommandOptions` in `scripts/command-options.ts`). What is not understood stops the
  script before the budget, the approval or the keys are looked at: "Cannot start: ...
  Nothing was sent." `--name=VALUE` works for every option. Only `--arm` and `--only` may
  be given more than once; a second `--cap` used to be passed over.
- **`--resume` needs its file.** Without it there is nothing to carry on.
- **`--recheck` needs `--writes`, and `--wiring` needs both.**
- **`--runs` takes a whole number, 1 or more.** Anything else used to make no run at all, or
  fewer than were asked for.

`scripts/measure-latency.ts` and `scripts/adversarial-real.ts` are left as they were. They
call no model, have no such options, and do not start without the owner's approval.

## What was checked

- **Test first** (`test/paid-options.test.ts`, 10 cases). Each script is started for real
  with no key in its environment, so that not even the old code could pay for anything.
  Nine cases failed on the old code; the tenth is a control.
- **Each guard was then taken out by itself**, 11 in all, and a test noticed each. One was
  not noticed at first, and its case was made to look at more.
- The tests of the budget (G.22), of its holes (G.24) and of the approvals (G.17) pass.

## What it does not show

- No paid run has been made with these scripts since tasks G.24 and G.27. The first one's
  entry in the ledger is to be read before it is committed.
- A cap that is typed wrong but is a number is taken as it is. The approval is what holds
  that: the question to the owner says the amount.

## The rest of the mutation check's findings

With this, the findings of aramid's mutation check that touch a gate, a deletion, money or
the broker have been read (task G.12). About a hundred are left open on purpose: sizes of
buffers, constants in invented data, changes that make no difference, words printed by
scripts run by hand, and places that have moved since. They are not worth a test each.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
