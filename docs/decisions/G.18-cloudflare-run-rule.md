# Task G.18: when a run on Cloudflare is due, and the record of the last proof

**Status: done on 2026-12-20. As of that day the new command says a run is due, and
one is owed by the owner's earlier answer. Nothing was run on Cloudflare for this
task. The first run under this rule was made on 2026-12-22 and passed: see "The first
approved run". Nothing has been owed since.**

## What was wrong

A run of the sandbox tests on Cloudflare is the only proof of the sandbox's isolation
and limits, and Cloudflare bills it. When one was due rested on memory.

- **Nothing recorded what was last proven.** To say which code the last run covered,
  three lists had to be read side by side on 2026-12-20: GitHub's runs, Cloudflare's
  deployments and the commits. The answer is still an inference.
- **Pull request 179 wrote a rule**, in another session, and it was right as far as it
  went. It was merged as it was, on the owner's choice, and is amended here. What it
  lacked:
  - It said a run is due "before a release". A release here is a version tag; none has
    ever been pushed, and production is deployed after every merge. That point would
    never have come.
  - It knew two answers, run or bypass. On 2026-12-20 the owner chose a third for pull
    request 173, to merge and run later, and the rule had no name for a run left owed.
  - Its list of files missed two that the sandbox code loads: the executor's interface
    and the list of globals the sandbox keeps.
  - A proof also goes stale by time alone. Cloudflare changes its runtime with no
    change here, and Dynamic Workers are a beta.
  - It named the GitHub workflow, which task G.17 removed.

## What changes

**The rule**, in `CLAUDE.md` and `AGENTS.md`, under "When to run the sandbox tests on
Cloudflare". Each part is the project owner's choice, by option question on
2026-12-20:

| Asked | The owner chose |
|---|---|
| What happens to pull request 179 | "Merge it, then amend (Recommended)" |
| Which answers a question about a due run offers | "Run, Bypass, Defer, Hold (Recommended)". This also confirmed the reading of Bypass: skip, carry on, spend nothing, nothing owed |
| Where a run is required, with no Bypass or Defer | "Phase exit, client data, tag (Recommended)" |
| How much a due run is | "Sandbox part, whole at fixed points (Recommended)" |
| Which changes make a run due | "Wider list and a 30-day check (Recommended)" |

**The record**, `docs/governance/cloudflare-proofs.json`: every run on record, oldest
first, with the commit that was on the test Worker, its size, its result, how many
sandboxes it made and the approval as given; and the runs that are owed. It starts
with two entries:

- The last run, 2026-11-30, the whole suite, passed. Its commit is marked as inferred.
- One run owed since 2026-12-20, deferred by the owner ("Wait for the kill switch
  (Recommended)"), for the `wrangler` change of pull request 173.

**The command**, `npm run cloudflare:due`. It reads the record and asks git what
differs from the last proof's commit, counting what is not committed yet. It says
whether a run is due and why, and lists what is owed. It reaches nothing outside the
folder, costs nothing and starts nothing.

**The fixed points**, `npm run cloudflare:due -- --required`. It exits 1 unless the
whole suite has passed on the code as it stands and no run is owed. There it counts
any change to the product, its migrations, its configuration, the test Worker or the
deployed tests, not only what bears on the sandbox.

- The release workflow runs it, so a version tag cannot be published past it.
- Task rows 3.1.8, 4.1.6 and G.7 now name it. Those points are kept by whoever closes
  the row; no code stands behind them.

**Two sizes of run.** `npm run test:deployed:sandbox` runs the two files that prove
the sandbox itself, 31 sandboxes as measured on 2026-12-22 (put at about 65 until then).
`npm run test:deployed` is the whole suite, about 100. Both go through the approval and the cap of task G.17.

## Choices

- **By path, not by line.** A file on the list makes a run due whatever changed in it.
  On its first real answer the command named `src/mcp/production.ts`, which pull
  request 171 changed in lines that do not build the sandbox. That costs a question,
  not money: the owner is asked each time.
- **The list is checked against the code.** A test follows the sandbox executor's
  imports and fails if it loads a file the list does not cover. Another fails if the
  rule's words do not name every path on the list, or if `CLAUDE.md` and `AGENTS.md`
  differ.
- **A moved file counts at both its places**, since 2026-12-22 (task G.26). Git lists it by
  its new name only, so one moved out of the sandbox's folder would have made no run due.
  None ever was.
- **Versions from the lock file.** What was proven is the version that was installed,
  for `wrangler`, `workerd` and `miniflare`, not the range in `package.json`.
- **Stale needs a change.** After 30 days a run is due only once the product's code
  changes. A month in which nothing changes asks for nothing.
- **A run of either size resets the count for the sandbox.** Only a run of the whole
  suite counts at a fixed point.
- **The record is a file, written by hand after a run.** The command that makes the
  run prints the lines to copy. A run nobody records stays "not proven", which errs
  the safe way.

## Limits

- The commit of the last proof was not recorded when it was made. It is taken to be
  `a616aad`: the test Worker was deployed at 12:37 UTC on 2026-11-30 from the branch
  that was merged eight minutes later under that id.
- The size of the whole suite, 100, is a count of the test files and not a measurement.
  The sandbox part's was too, at 65, until its first approved run made 31.
- When this was put to the owner, the question said that each phase's exit lists "the
  adversarial suite passing". Row 3.1.8 does. Row 4.1.6 did not. The owner's choice
  was "a phase's exit", and both rows now carry the requirement.

## The first approved run (2026-12-22)

The owner was asked with the four answers and chose "Run (Recommended)". One run of the
sandbox part, on the code of `8b6a5c5`, was made for the three that were owed.

- **It passed**: 18 of 18 tests, none skipped, in 13 seconds. On Cloudflare a script that
  spins is ended for CPU time, one that takes too much memory is ended for memory, and
  each is reported in ExecWard's own words, so the platform's two limit messages are
  still recognised. All 41 adversarial cases that run gave the result expected of them.
- **It made 31 sandboxes, not 65.** The estimate was a count of the tests. The same
  requests, sent to the same Worker in the local runtime, came to 31 too: 16 for the
  adversarial suite, many of whose cases are refused before a sandbox is made, and 15
  for the rest. So the count was right and the estimate high.
- **What it does not show.** That Cloudflare ends a sandbox sooner since task G.21: no
  test asks that. The whole suite was not run, so nothing here counts at a fixed point (a
  phase's exit, the first client data, a version tag).

## How it was checked

- `test/cloudflare-proof.test.ts`, 54 cases: each kind of change that makes a run
  due and several that must not; the 30-day edge; versions; the fixed points; the
  words printed; a record that is not well formed; the record in the repository; the
  list against the executor's imports; the rule's words against the list.
- `test/paid-run-commands.test.ts`, two more cases: each size of run names itself and
  refuses without the approval.
- By hand, both modes on the repository as it stands. The first said a run is due and
  listed six reasons and the owed run. The second exited 1.
- Not checked: the release workflow's new step. No tag has ever been pushed.
