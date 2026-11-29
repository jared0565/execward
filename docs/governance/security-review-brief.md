# Brief for a human security review of the sandbox

Task G.10. Written 2026-11-26. **A draft the project owner can send to a security firm or
freelancer to ask for a quote. Nothing has been commissioned.** The owner's decision of
2026-11-26: the review is done before the first paying client, not now. Updated
2026-11-29 to cover the parts built since for writes, all of which are off in production.
The same day a model of another family reviewed the code for writes twice
(`docs/reviews/G.10-writes-review.md`). That record lists what it found, what was
fixed, and what is still open; a reviewer should be sent it with this brief. It does not
stand in for this review.

## What ExecWard is

A service that lets an AI model do a multi-step task by writing one short JavaScript
script. The script runs in a Cloudflare Dynamic Worker isolate with no network. Its only
way out is a broker in the host Worker, which checks every tool call against a policy
table before calling the tool. It is served to command-line AI clients as a remote MCP
server behind Cloudflare Access.

In production every tool still only reads. The only upstream is GitHub, through a
read-only GitHub App, and there is one user, the owner. The code for writes is built and
tested but off. TypeScript, about 80 test files, public repository.

## What was built for writes, and is off

- Dry run and change set: a script's writes are recorded, not sent. The whole set is
  checked, hashed, and only then sent (`docs/decisions/3.1.2-dry-run.md`).
- Write ledger: a write already sent is not sent again by a re-run, for 24 hours
  (`docs/decisions/3.1.7-retry-safe-writes.md`).
- Approval: a set with a high-impact write is held for the owner, who is shown each call
  exactly as it will be sent. The approval is bound to the set's hash, and every check
  is made again before sending (`docs/decisions/3.1.4-approval.md`).
- Held ID: a later script can ask what became of a held set. The ID is bound to the
  signed-in user and the project (`docs/decisions/3.1.6-held-write-ids.md`).
- Code-write gate: code goes only to a branch whose name starts with `execward/`, never
  the default branch, and only after the project's tests and linter pass. A new
  dependency must be on a list, and is then held for the owner
  (`docs/decisions/3.2.1-code-writes.md`, `docs/decisions/3.2.2-dependencies.md`).
- Test runner: on the test Worker only, a Cloudflare container runs a project's tests.
  It has no Internet access except reads of the npm registry through a Worker entry
  point, and it installs with install scripts off (`test/workers/check-runner.ts`,
  `src/checks/project-checks.ts`).

## What the review is for

To find out whether a hostile script, or a model following text an attacker planted in a
tool result, can:

1. Reach anything other than the broker: the network, the host, another run, a credential.
2. Call a tool the policy does not allow, or get data above the project's allowed level.
3. Get data out through a tool's arguments, an error message, a log or a timing channel.
4. Exhaust the host or the owner's budget past the quotas.
5. Make a wrong result count as verified, or switch the verifying model off.
6. Take over the owner's console, or act as the owner over MCP.
7. Get a write sent that the owner was not shown, or sent twice, or sent after it was
   rejected or had expired.
8. Change a held set, or a tool's policy, between the owner reading it and it being sent.
9. Get code onto a repository's default branch, or onto any branch without the checks
   passing, or add a dependency that is not on the list.
10. From inside the test container: reach any host but the npm registry, send data out
    through the registry, reach another run's files, or reach the Worker's credentials.

## What already exists

- A threat table of 19 threats with scores (`docs/decisions/0.1.10-threat-scores.md`).
- An adversarial suite of 40 scripted attacks, run against the deployed system: 39
  defended, 1 on a part not built yet, none open (2026-11-29).
- Two reviews by an AI model from another family: nine findings at Gate 1 and eleven at
  Gate 2, all acted on. Both records list what was left open
  (`docs/reviews/1.9.7-sandbox-review.md`, `docs/reviews/2.3.3-sandbox-review.md`).
- The same model review has read each pull request since. Its findings on the write code
  and what was done about each are in `docs/reviews/aramid-findings-2026-11-26.md`.

A human review is wanted because those are reviews of source by a model, not attempts
to break a running system.

One piece of outside research bears on it directly. Check Point Research ("When Agentic
Glue Melts", 2026-08-07) found five memory faults in the Workers runtime that code in an
isolate could reach through built-in features: URL patterns, zlib and the HTML rewriter.
The article says Cloudflare's production platform has been fixed. ExecWard has two layers against
it. Its static check refuses a script that names any of those features
(`test/static-check.test.ts`). And the sandbox takes everything but the allowed names off
the global object before a script runs; a test on Cloudflare itself lists what is left
(`test/deployed/sandbox.deployed.ts`). The static check does accept `this`, which is why
the second layer matters. Whether either layer can be got round is a question for the
reviewer.

## What is asked for

- A penetration test of the deployed test Worker, with a script-submission endpoint and
  credentials supplied for the purpose. The test Worker also has the container that runs
  tests, which is in scope. Production is not to be tested.
- A source review of the sandbox, static check, broker (with the change set, the write
  ledger and the code-write gate), code tool, approval queue and console, test runner,
  verification and MCP server: about 40 files.
- Particular attention to what the model reviews could not see: Cloudflare's isolation
  and transport limits as actually deployed, how sign-in is checked at the Worker's
  entry, the GitHub connector and its token, whether the stored retry count is safe when
  two requests arrive together, the audit log, the container's outbound rule, and
  whether an approval can be replayed or swapped.
- A written report: each finding with severity, a proof and a suggested fix; and a
  retest of the fixes.

## What the owner needs back in a quote

- Price and how many days, for the test with and without the retest.
- Who would do the work, and their experience with JavaScript sandboxes or Cloudflare
  Workers.
- When it could start.
- Whether findings may be published in the repository once fixed.

## Done means

A report filed in `docs/reviews/` with no open critical finding, before any tool that
writes is switched on and before any real client data. The plan's estimate of cost is
several hundred to a few thousand dollars; no budget has been approved.
