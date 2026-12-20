# Task G.17: no command reaches the test Worker on Cloudflare without the owner's approval

**Status: done on 2026-12-20. The two repository secrets on GitHub were deleted at
08:47 UTC, after this was merged; the list of secrets then read empty. The owner's own
copies of the address and the secret, on their machine, were not touched.**

## What was wrong

The project owner's rule is that nothing that can bill starts without their approval
for that run (`docs/governance/spend-log.md`). Every sandbox made on the test Worker
counts towards Cloudflare's bill.

- **The rule was kept only by whoever remembered it.** The GitHub workflow asked for
  the approval in words before it would start. The same tests, started from a
  machine, asked for nothing. Neither did any other command.
- **Five commands reach the test Worker, not one.** The records named one, then three.
  Two more were found while building this:

  | Command | Sandboxes it makes on Cloudflare |
  |---|---|
  | `npm run test:deployed` | About 75 to 100 for the whole suite |
  | `npm run adversarial:real` | At most 41, one for each case that runs there |
  | `npm run measure:latency` | 11 for each sample and each warm-up: 462 at the usual 40 samples |
  | `npx tsx scripts/app-real-run.ts` | At most 48: two models, three tasks, eight turns |
  | `npx tsx scripts/eval-suite.ts --arm code` or `--arm both` | About two for each run of a task, by the runs on record |

  The last two also bill a model provider, and were already asked about for that.
  Nobody had been told they bill Cloudflare as well.
- **GitHub still held the means to start a run**: the workflow, and the test Worker's
  address and secret as repository secrets. GitHub holds no Cloudflare credential, so
  a run from there tests whatever was last deployed, not the code in front of it.

## What changes

**The approval.** `scripts/paid-run.ts`. Each of the five commands calls it before
anything else. The command does not start unless `EXECWARD_PAID_RUN_APPROVAL` holds
today's date, in UTC, and the owner's answer:

    EXECWARD_PAID_RUN_APPROVAL="2026-12-20 Run (Recommended)" npm run test:deployed

Without it the command prints who bills, what to ask the owner and what to set, and
ends with exit code 1. It has reached nothing by then.

**The cap, checked before the run.** With the approval given, the command asks the
test Worker for its count of sandboxes (task G.16).

- No count means the test Worker is older than its cap, or cannot be reached. The
  command does not start, and says to deploy the test Worker first. So a paid run can
  no longer be made against a test Worker that has no cap.
- If the run would not fit under what the cap has left, it does not start. A run cut
  short by the cap spends sandboxes and proves nothing.

**The record.** The command prints the approval as it was given and the count before.
When it ends it prints how many sandboxes the run made. Those lines go in the spend
log.

**The latency measurement** refuses its usual size before anything else: 40 samples
is 462 sandboxes, and the test Worker makes at most 300 a day. 25 samples is the most
that fits.

**GitHub.** `.github/workflows/deployed.yml` is removed. The repository secrets
`EXECWARD_TEST_URL` and `EXECWARD_TEST_SECRET` are deleted once this is merged. A
Cloudflare run then starts only from the owner's machine.

Both were the project owner's choices, by option question on 2026-12-20: "Yes, refuse
without it (Recommended)", asked of three commands and applied to the five that were
found; and "Remove them (Recommended)".

## Choices

- **A date in the approval.** A value left set in a shell, or written into a profile,
  would otherwise approve every later run. With the date it approves today's.
- **It cannot tell whose words they are.** A session could write an approval the
  owner never gave. That would be a lie, on record, in the spend log. What the guard
  ends is the run nobody decided on. The stop that does not depend on anyone's care is
  the cap, which is in the test Worker itself.
- **The approval is checked before any setting is read and before any request.** So
  the refusal is the same on a machine with no test Worker address at all.
- **The plan and the direct arm of the eval suite need no approval.** `--dry-run` runs
  nothing. The direct and tool-search arms run nothing on Cloudflare.
- **The size of a run is an estimate, except for the latency measurement.** For the
  deployed tests it is the whole suite's, so one file run alone is held to room for
  100. That is a known limit.

## What is lost

GitHub kept a record of each run with the approval typed in. That record now exists
only as the lines the command prints and the row in the spend log.

## How it was checked

- `test/paid-run.test.ts`, 30 cases: what counts as an approval; the refusal's words;
  a count that is missing, malformed or out of reach; room under the cap; the record's
  lines.
- `test/paid-run-commands.test.ts`, 15 cases. **Each of the five commands is started
  for real**, with no approval and no model key, and pointed at an address where
  nothing listens. Each must end with the refusal and exit code 1, having reached
  nothing. Before the change every one of them started. The same file shows that the
  plan and the direct arm still need no approval, and that the latency measurement
  refuses its usual size.
- By hand: `npm run test:deployed` and `npm run adversarial:real` with no approval,
  and the first again with a made-up dated approval against an address where nothing
  listens. It stopped at the count, and no test ran.
- Not checked: a real approved run. The first one is the check.
