# Task G.26: the commands that decide whether something may go ahead, tested to their last step

**Status: built on 2026-12-22. Nothing was run that bills, and no issue was filed.**

## Why

aramid's mutation check changes the code a little at a time and sees whether a test fails.
In five scripts that act as gates it could change what decides pass or fail with no test
failing. What the scripts work out was tested; that it ends in an exit code that stops the
workflow was not. They were read under task G.12, after `project:erase` (task G.25).

## What was found

The deciding lines were right. Four other things were not, and aramid named none of them:

| Command | What happened | Now |
|---|---|---|
| `cloudflare:due -- --required`, which a release must pass | Misspelt, it answered the ordinary question and exited 0, which reads as "go ahead" | An option it does not know exits 1 |
| `check:supply-chain -- --sbom FILE` | With `--sbom=FILE`, or misspelt, the SBOM was not looked at and the check passed | `--sbom=FILE` works; an unknown option is a failure |
| `cloudflare:due` | git lists a moved file by its new name only, so a file moved out of the sandbox's folder made no run due | A moved file counts at both its places |
| The daily advisory check | An entry of npm's report that it could not read was passed over. Had npm changed its format, a critical flaw would have read as "No known advisories" | npm's own count is held against what was found, and the check fails when they do not agree |

No harm is known. The workflows spell the options right. The moved-file hole had hidden
nothing: see "What was checked". npm's format has not changed: its report of 2026-12-22 is
read, and counts none.

## What changed

- `scripts/check-supply-chain.ts` and `scripts/cloudflare-due.ts` read their options with
  the strict reader of task G.25 (`scripts/command-options.ts`).
- `src/supply-chain/advisories.ts` compares npm's count with what it found. It fails when
  npm counts a flaw and none was found, or counts a critical one and no critical one was.
- `scripts/adversarial-report.ts` and `scripts/advisory-issues.ts` hold what two commands
  do with a result, so that a bad result can be tested without a broken suite and without
  filing an issue. The adversarial suite's report is the same as before, byte for byte. A
  run in which no case ran is no longer a pass. The advisory workflow also runs on a pull
  request that changes the new file, and a test keeps its list in step with what the check
  loads.

## What was checked

- **Each command is started for real** in a temporary folder, in order and not in order
  (`test/gate-commands.test.ts`, 14 cases): the supply-chain gate, the advisory check, the
  check at a fixed point, and the check of a copy of the audit log. Four cases failed on
  the old code, one for each hole in the first three rows and one more for the misspelt
  `--sbom`. The case for the advisory check's hole failed too.
- **Each guard was then taken out by itself**, 17 in all. At least one test failed each
  time, and the files were put back as they were.
- **The tests cannot reach GitHub or this repository.** They are given no token. Git gets
  none of the variables it was started with: this suite also runs inside a push hook, where
  they name this repository, and a commit made by a test would have landed in it.
- **Moved files:** git's history holds no move into or out of any of the paths that make a
  run due, so the hole had hidden nothing.
- **The commands as the workflows write them** were run on this repository, and answer as
  before.

## What it does not show

- That the workflows on GitHub stop on a failure. They run these commands as plain steps,
  and GitHub stops a job at a step that fails.
- That npm's count is right.
- `scripts/sandbox-review.ts`, `scripts/eval-suite.ts` and the other scripts that aramid
  named are not read yet.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
