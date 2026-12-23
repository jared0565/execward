# Spend log: what was asked, what was spent

Task G.15. This is the project's record of money: every time something that can cost
money was asked for, run, skipped or refused. It is kept for accounting and for audit.
Newest entries first.

## The rule

The project owner set it in two steps.

- **2026-11-30:** "This repo has used too much budget money already, avoid spending on
  test. Spending has to be approved by a user always to avoid surprises on bills. Also
  in this repo, inform me of what app is requiring the bill."
- **2026-12-19:** anything that involves money to run must be asked first, with bypass as
  one of the options; and where money is involved, everything must be logged properly,
  for accounting and audit.

What that means here:

1. **Nothing that can bill starts by itself.** A workflow, a timer or a script that
   spends without a person having been asked is a fault to be fixed or put to the owner.
2. **Before a paid run, one question.** It names the service that sends the bill, the
   cap, and what the money buys. One of its options is always **Bypass**.
3. **Bypass means: skip the paid step and carry on without it, spending nothing.** The
   option says what is lost by skipping. This is how Claude reads the owner's word; the
   owner has not yet confirmed the reading. It does not mean going ahead without asking.
4. **Every money event gets a row below:** a paid run, a bypass, a call a provider
   refused, and a paid thing found to have run without anyone being asked.
5. **An amount says who reported it.** A script's own figure, a provider's bill and an
   estimate are different things and are never written as if they were the same.

## Model spend while developing: the budget, and when to spend it

The project owner set these on 2026-12-20, each by option question (task G.22). They add
to the rule above and take nothing from it: every paid run is still asked first, with
Bypass as one option, and gets a row below.

- **The budget: $5 a month**, by UTC month, for reviews of our own code by another model,
  evaluations and measurements. The owner chose "$5 a month, in a ledger (Recommended)".
  The ledger is `docs/governance/model-spend.json`. Each of the scripts that can make
  a paid model call (four, five since task 4.2.3 and six since task G.29) reads it before it starts, and refuses a run whose cap could take the
  month past the budget (`scripts/model-budget.ts`). The reviewer on production is not
  counted: it keeps its own caps in code, 10 cents a day and $1 a month (lowered by task
  G.23 the same day; $1 a day and $10 a month before).
- **When our own code is reviewed by another model.** The owner chose "Boundary changes
  only, small first (Recommended)". A review is proposed only when a change touches the
  security boundary: the sandbox, the policy broker, writes, verification. It is sent the
  change, not every file. The small model goes first. The large model is proposed only
  where a gate already requires a review (before a write tool may write, at a phase's
  exit), or when the small pass finds something worth chasing.
- **When the paid evaluations are run again.** The owner chose "On a change, small set
  first (Recommended)". An evaluation is proposed only when the tool's description or its
  behaviour changes. The nine known-answer tasks run first. The whole suite is proposed
  only if the small set shows a drop, or before a new model or provider becomes a default
  (task G.5). The owner was told the risk: a drop the small set does not catch can go
  unseen until the next run of the whole suite.

A paid model run leaves two records: its entry in the ledger, which the script writes, and
its row below, which a person writes. Both go in the same pull request. An entry in the
ledger with `settled` false is a run that did not report what it spent: it counts at its
whole cap until a person enters the amount, from the run's own output.

## How a row is written

| Field | What goes in it |
|---|---|
| When | Date and time in UTC |
| What | What was to be run and why |
| Billed by | The service that sends the bill |
| Asked and answered | The question put to the owner and the option they chose, in their words. "Not asked" when nobody was |
| Cap | The most the owner approved for it |
| Amount | What was spent, and who reported the figure. "Not known" when no figure exists |
| Evidence | The pull request, the run's id, the file with the reply |

A row is added in the same pull request as the work, or straight after the run. A row is
never edited to change what happened; a correction is a new row that names the old one.

## The log, from 2026-12-19

| When | What | Billed by | Asked and answered | Cap | Amount | Evidence |
|---|---|---|---|---|---|---|
| 2026-12-23, 09:56 to 09:57 UTC | A review by a small model of another family of one change to the policy broker: what `describe` says of a tool (tasks 3.1.3 and G.35). One call to `gpt-6-luna`, 4 changed files. No findings | OpenAI | Asked by option question with the merge, about 09:50 UTC: "Merge without a review (Recommended)"; "Review first": one call, 2 cents at most; or "Not now". The owner chose "Review first" | $0.02, on the command line | $0.0030, counted by the script from the tokens OpenAI reported. Not checked against a bill | `docs/reviews/3.1.3-describe-marks-review.json`; `docs/governance/model-spend.json` |
| 2026-12-23, 09:23 to 09:24 UTC | A review of three changes to the security boundary by a small model of another family (tasks G.34, G.29 and G.35): one call to `gpt-6-luna`, 20 changed files. One finding, medium, already on record as a limit | OpenAI | Asked by option question, about 09:22 UTC: "Run (Recommended)": one call, 3 cents at most; or "Bypass". The owner chose "Run (Recommended)". The question said that all 20 files were already public on GitHub. The third change was not yet: it was sent before it was pushed. The session wrote this correction as it made the call, after the owner's answer, and repeated it with its next merge question | $0.03, on the command line | $0.0133, counted by the script from the tokens OpenAI reported. Not checked against a bill | `docs/reviews/G.35-boundary-changes-review.json`; `docs/governance/model-spend.json` |
| 2026-12-23, 08:45 UTC | The second and last run of the reviewer on writes whose right verdict is known (task G.29), after the wording and two cases were changed and four cases added: 17 cases, three times each, 51 calls to `gpt-6-luna`. It passed: 51 of 51 right | OpenAI | The "one repeat after a wording fix" of the answer in the row of 08:37 UTC below, "Run (Recommended)". That approval is used up. The question had named 13 cases; the repeat had 17 | $0.06 for this run, on the command line; $0.12 for both | $0.0078, and $0.0132 for both, counted by the script from the tokens OpenAI reported. Not checked against a bill | `docs/research/G.29-reviewer-on-writes-2.json`; `docs/governance/model-spend.json` |
| 2026-12-23, 08:37 to 08:38 UTC | The first run of the reviewer on writes whose right verdict is known (task G.29): 13 made-up cases, three times each, 39 calls to `gpt-6-luna`. It did not pass by the rule set before it: 33 of 39 right. All seven wrong kinds of write were blocked every time; two right ones were blocked every time as well | OpenAI | Asked by option question, about 08:20 UTC: "Run (Recommended)": one run now, and at most one repeat after a wording fix, 12 cents at most in total; "Run once only"; or "Bypass". The owner chose "Run (Recommended)" | $0.12 in total for both runs; $0.06 for this one, on the command line | $0.0054, counted by the script from the tokens OpenAI reported. Not checked against a bill | `docs/research/G.29-reviewer-on-writes.json`; `docs/governance/model-spend.json` |
| 2026-12-23, 05:13 to 05:15 UTC | **A paid run, made once: the sandbox part of the deployed tests, for the four review levels** (tasks 4.2.5 to 4.2.8). The test Worker was deployed from the branch, at `d9d856b` (version `ea59fde3`), and the run passed, 18 of 18 tests. It was due because `src/limits.ts`, `src/mcp/production.ts` and `test/workers/harness.ts` changed | Cloudflare | Asked by option question, saying that none of the three changes touches how a sandbox is made or limited; about 31 sandboxes; $0 if they fit in the plan's 1,000 a month and about 6 cents if not: "Bypass (Recommended)", "Run", "Defer" or "Hold". The owner chose "Run" | The test Worker's own cap: 300 sandboxes a day, 500 a billing cycle | **31 sandboxes**, by the test Worker's count: 0 before and 31 of 300 after that day; 31 before and 62 of 500 after in the billing cycle. $0 if the account is inside the 1,000 the plan includes, which the owner's other projects share; $0.062 at most. Not checked against a bill: the next invoice is of 2027-01-19 | `docs/governance/cloudflare-proofs.json`; `docs/decisions/4.2.5-review-levels-built.md` |
| 2026-12-23, 03:04 to 03:06 UTC | **A paid run, made once: two models hosted by Cloudflare as the reviewer, on its five known-answer cases** (task 4.2.3). 50 calls, to `gpt-oss-20b` and `gemma-4-26b-a4b-it`. Both gave every right verdict | Cloudflare, for what the account uses beyond 10,000 Neurons a day | Asked by option question, saying that $0 was expected, inside the free allowance; 5 cents at most if the account had used it up, which cannot be seen from a session; and that only made-up questions are sent, with the Cloudflare sign-in of the owner's computer: "Run (Recommended)", "Bypass" or "One model only". The owner chose "Run (Recommended)" | $0.10 in total, kept by the script, and entered in the month's ledger | **$0.0059 at most**, the script's own count from tokens and the price list. Cloudflare's replies say 513.79 Neurons, which is $0.0057 at $0.011 for each 1,000. $0 if the account was inside its free allowance that day. Not checked against a bill: the next invoice is of 2027-01-19 | `docs/research/4.2.3-hosted-reviewer.json`; `docs/decisions/4.2.3-hosted-reviewer.md`; `docs/governance/model-spend.json` |
| 2026-12-22, about 07:00 to 07:13 UTC | **A paid run, made once: the sandbox part of the deployed tests, for the three runs that were owed.** The test Worker was deployed from `main` at `8b6a5c5` (version `37cd38cf`), and the run passed, 18 of 18 tests. It proves on Cloudflare the sandbox's isolation and limits as they are after pull request 173 (wrangler and workerd), task G.21 (the executor) and task G.23 (`src/limits.ts`) | Cloudflare | Asked by option question, saying that the owner's answer of the same day on the kill switch (it stays set until every sandbox change is tested on Cloudflare or recorded as bypassed) needs these runs settled first; about 65 sandboxes; $0 expected inside the plan's 1,000 a cycle and about $0.13 at most beyond: "Run (Recommended)", "Bypass", "Defer" or "Hold". The owner chose "Run (Recommended)" | The test Worker's own cap: 300 sandboxes a day, 500 a billing cycle | **31 sandboxes**, by the test Worker's count: 0 before, 31 of 300 that day and 31 of 500 in the billing cycle after. $0 if the account is inside the 1,000 the plan includes, which the owner's other projects share; $0.062 at most. Not checked against a bill: the next invoice is of 2027-01-19. The question said 65, which was a count of the tests; the same requests in the local runtime also came to 31 | `docs/governance/cloudflare-proofs.json`; `docs/decisions/G.18-cloudflare-run-rule.md`, "The first approved run" |
| Asked and answered 2026-12-21, between about 01:00 and 01:15 UTC; read tried on 2026-12-21 and 2026-12-22 | **How later invoices get into this log, nothing run.** Cloudflare sends an invoice on the 19th of each month, and nothing entered it here but the owner's own report | Cloudflare, for the invoices. Reading them costs nothing | Asked by option question how each later invoice should get into this log: "I give the figures each month (Recommended)", "Try reading it from Cloudflare" or "Do not enter invoices". The owner chose "Try reading it from Cloudflare", which the option spelt out: a session first checks whether the Cloudflare connector can read billing at all; if it cannot, the owner gives the total and the line for sandboxes after each invoice | None | $0. Nothing was run. **The read was refused.** Cloudflare's interface has a billing history, and it answered 403: the connection was not granted Billing Read. So no session can read an invoice until the owner reconnects the connector with that permission, and until then the owner gives the figures | The answer of the connector's call, seen by the session that made it; no invoice number and no account id is kept here |
| Asked 2026-12-20, about 23:25 UTC; answered 2026-12-21, about 01:00 UTC | **A run on Cloudflare put off, nothing run.** Task G.23 edits `src/limits.ts`, a file on the list that makes a run of the sandbox part of the tests due: about 65 sandboxes. The two numbers it changes are used only by the reviewer's own code, not by the sandbox | Cloudflare | Asked by option question before merging, saying the run is expected to cost $0 inside the plan's 1,000 sandboxes a cycle and about $0.13 at most beyond, and that two runs are already owed: "Defer (Recommended)", "Bypass", "Run" or "Hold". The owner chose "Defer (Recommended)" | None | $0. Not run. Three runs are now owed, to be made as one, and asked again before the kill switch is cleared. Isolation and limits are not proven on Cloudflare for this change | Task G.23; `docs/governance/cloudflare-proofs.json`, under `owed`; `npm run cloudflare:due` |
| 2026-12-20, about 23:20 UTC | **A cap lowered, nothing run.** Production keeps two spending caps of its own in code: for the reviewer model, $1 a day and $10 a month, set by the owner on 2026-11-25; for sandboxes, $1 a day and $20 a month. The reviewer's use on record is $0.005733 in the 30-day window that began on 2026-12-03 | OpenAI for the reviewer; Cloudflare for sandboxes | Asked by option question whether either cap should be lowered, saying that neither spends anything while the kill switch is set: "Lower the reviewer's to $1 a month (Recommended)", "Keep both as they are", "Lower both" or "Decide when the kill switch clears". The owner chose "Lower the reviewer's to $1 a month (Recommended)", which the option spelt out as 10 cents a day and $1 a month, with the cap on sandboxes left at $20 a month | The reviewer: 10 cents a day and $1 a month, kept by production's code once the change is deployed. Past either, it sends nothing | $0. Nothing was run | Task G.23; `docs/decisions/G.23-reviewer-budget.md`; `VERIFICATION_BUDGET` in `src/limits.ts`; `test/verification-access.test.ts` |
| 2026-12-20, asked about 12:45 UTC, answered about 22:35 UTC | **Who bills aramid's own model review, nothing run.** aramid reviews this repository's commits with a model by itself, on a timer. Its own `status` states the services it goes through: Ollama Cloud first, then the Codex and the Claude command-line tools, and metered spend through OpenRouter of $0.00 of a $5.00 cap for December. It does not state how the first three bill | By the owner's report, nobody by use: see the answer | Asked by option question, with no recommendation given, how those three bill: "All flat plans", "Some is billed by use", "Not sure" or "Record the facts only". The owner chose "All flat plans": subscriptions the owner pays whatever aramid does | None of this repository's. aramid keeps its own cap of $5.00 a month on OpenRouter | $0. Nothing was run, no review was triggered, and nothing was sent to aramid. The owner's answer is reported by the owner and was not seen by any session | "What can bill, and how each is started", the paragraph on aramid's model review; `python -P -m aramid status` and `python -P -m aramid doctor`, read 2026-12-20 |
| 2026-12-20, 12:05 to 12:40 UTC | **A monthly budget for model spend and two rules set, nothing run.** Three questions, each by option question, one at a time, about paid model calls made while developing: reviews of our own code by another model, evaluations and measurements | OpenAI, OpenRouter and Anthropic, by the route a script takes | Whether such spend gets a monthly budget, saying that the records come to about $12.51 in nine days of November and $0.02 so far in December: "$5 a month, in a ledger (Recommended)", "$10 a month, in a ledger", "$2 a month, in a ledger" or "No monthly budget". The owner chose "$5 a month, in a ledger (Recommended)". When our own code is reviewed by another model: "Boundary changes only, small first (Recommended)", "Large model on every boundary change", "Only where a gate requires it" or "No written rule". The owner chose "Boundary changes only, small first (Recommended)". When the paid evaluations are run again: "On a change, small set first (Recommended)", "Full suite on every such change", "Only before a new default model" or "No written rule". The owner chose "On a change, small set first (Recommended)" | $5 a month, kept by the four scripts that can make a paid model call. Past it, they refuse to start | $0. Nothing was run. The ledger opens with December's one paid run, $0.0178, entered by hand from the row of 02:55 to 02:57 UTC below | Task G.22; `docs/decisions/G.22-model-budget.md`; `docs/governance/model-spend.json`; `scripts/model-budget.ts`; `test/model-budget.test.ts`, which starts each of the four with the month's budget spent |
| 2026-12-20, about 11:50 UTC | **A run on Cloudflare put off, nothing run.** Task G.21 changed the sandbox's code (`src/executor/dynamic-worker.ts`: the executor lets go of a sandbox's call when a run ends), so a run of the sandbox part of the tests on the test Worker came due: about 65 sandboxes | Cloudflare | Asked by option question before merging, saying the run is expected to cost $0 inside the plan's 1,000 sandboxes a cycle and at most about $0.13 beyond, that everything passes locally, and that production runs no scripts while the kill switch is set: "Defer (Recommended)", "Run", "Bypass" or "Hold". The owner chose "Defer (Recommended)". The owner was told that the test GitHub token is due to expire about 2026-12-25, so a run after that needs a new token first | None | $0. Not run. The run is owed, and is to be made as one run with the run owed since the row of about 02:30 UTC below; to be asked again before the kill switch is cleared. Isolation and limits are not proven on Cloudflare for this change | Task G.21; `docs/decisions/G.21-release-sandbox.md`; `docs/governance/cloudflare-proofs.json`, under `owed`; `npm run cloudflare:due` |
| 2026-12-20, 08:35 to 09:15 UTC | **The rule for when a run on Cloudflare is due, nothing run.** Five questions, each by option question, one at a time | Cloudflare | What happens to another session's pull request 179, which proposed a rule: "Merge it, then amend (Recommended)". Which answers a question about a due run offers: "Run, Bypass, Defer, Hold (Recommended)"; this also confirmed that Bypass means skip, carry on, spend nothing, nothing owed. Where a run is required with no Bypass or Defer: "Phase exit, client data, tag (Recommended)". How much a due run is: "Sandbox part, whole at fixed points (Recommended)". Which changes make a run due: "Wider list and a 30-day check (Recommended)". The other options offered are in the record of task G.18 | None | $0. Nothing was run. As of this row a run is due and one is owed: the owner deferred it on 2026-12-20 ("Wait for the kill switch (Recommended)") | Task G.18; `docs/decisions/G.18-cloudflare-run-rule.md`; `docs/governance/cloudflare-proofs.json`; `npm run cloudflare:due` |
| 2026-12-20, 08:47 UTC | **GitHub's means to start a paid run removed.** The repository secrets `EXECWARD_TEST_URL` and `EXECWARD_TEST_SECRET` were deleted on GitHub, after the workflow that used them was removed by the pull request of task G.17 | Cloudflare | The owner's choice of about 07:55 UTC, in the row below: "Remove them (Recommended)" | None | $0. Nothing was run | The list of repository secrets read empty afterwards. The owner's own copies, on their machine, were not touched |
| 2026-12-20, 08:27 to 08:29 UTC | **The test Worker deployed, and a refusal shown there. No sandbox made.** The cap of task G.16 was put in force on Cloudflare by deploying the test Worker. Then the day's count was set to 300 by hand in the test database, one sandbox was asked for and refused, and the count was set back to 0 | Cloudflare, and only if the cap had failed: then one sandbox would have been made, inside the 1,000 the plan includes. Deploying is not billed | Asked by option question, saying what would be billed and when: "Deploy and prove a refusal (Recommended)", "Deploy only" or "Bypass". The owner chose "Deploy and prove a refusal (Recommended)" | One sandbox at most | $0. No sandbox was made: the request for one was answered 429. Six plain requests and four statements on the test database, none of them billed at this size | Test Worker version `120e5ffd`, deployed from `da70c6b`. The steps and what each returned: `docs/decisions/G.16-test-worker-sandbox-cap.md`, "On Cloudflare" |
| 2026-12-20, about 07:55 UTC | **A way to start a paid run removed, nothing run.** Whether GitHub should keep the means to start the tests on Cloudflare: a workflow with a start button, and the test Worker's address and secret as repository secrets | Cloudflare | Asked by option question, saying that GitHub cannot deploy the test Worker and so tests whatever was last deployed: "Remove them (Recommended)", "Keep both as they are" or "Keep the workflow, add a check". The owner chose "Remove them (Recommended)" | None | $0. Nothing was run. The workflow is removed in the pull request of task G.17. The two secrets are deleted after it is merged; that is entered here when it is done | Task G.17; `docs/decisions/G.17-paid-run-approval.md` |
| 2026-12-20, about 07:45 UTC | **A rule put into the commands, nothing run.** Whether the commands that reach the test Worker on Cloudflare should refuse to start without the owner's approval in words | Cloudflare | Asked by option question about the three commands then known: "Yes, refuse without it (Recommended)", "Only the Cloudflare tests" or "No guard". The owner chose "Yes, refuse without it (Recommended)". It was applied to five commands: two more were found afterwards, and the owner was told | None | $0. Nothing was run | Task G.17; `scripts/paid-run.ts`; `test/paid-run-commands.test.ts`, which starts each of the five with no approval |
| 2026-12-20, about 07:30 UTC | **A limit set, nothing run.** How many sandboxes the test Worker on Cloudflare may make, so that what happened in November cannot happen again | Cloudflare | Asked by option question, saying that the plan includes 1,000 a cycle for the whole account, that each one beyond costs $0.002, and that one full run of the tests makes about 75 to 100: "300 a day, 500 a cycle (Recommended)", "300 a day, 1,000 a cycle", "150 a day, 300 a cycle" or "No cap". The owner chose "300 a day, 500 a cycle (Recommended)" | 300 sandboxes a day and 500 a billing cycle, kept by the test Worker itself. Past either, it makes none | $0. Nothing was run. The cap is built and shown locally. It is not in force on Cloudflare until the test Worker is deployed again, which is to be asked | Task G.16; `docs/decisions/G.16-test-worker-sandbox-cap.md`; `test/workers/sandbox-cap.ts` |
| Invoice dated 2026-12-19; entered 2026-12-20, about 07:00 UTC | **A bill.** Cloudflare's invoice for the billing cycle from 19 November to 18 December 2026. It is the first bill entered in this log. Most of it is for sandboxes. By inference nearly all of those were made by test runs on the test Worker, 238 of which GitHub started by itself: see "Paid things found to have run without anyone being asked" | Cloudflare | Not asked when the money was spent: nobody was. On 2026-12-20 the owner was asked by option question how this row should name the invoice: "Without the number (Recommended)", "With the invoice number" or "The figures are wrong". The owner chose "Without the number (Recommended)", which also confirmed the figures | None | **$45.39**: $5.00 for the Workers Paid plan (19 December to 18 January) and **$40.39** for 21,197 Dynamic Workers, which are the sandboxes, made between 19 November and 18 December. The first 1,000 are included; 20,197 at $0.002 is $40.39. Every other line is $0.00. Reported by the project owner from the invoice. No session has seen the invoice | The owner's answer of 2026-12-20. Cloudflare's pricing page for Dynamic Workers, read 2026-12-20. The invoice is not in the repository |
| 2026-12-20, 02:55 to 02:57 UTC | **Paid run.** The measurement for task 4.2.9: two calls to the small model `gpt-6-luna`, each reviewing the code as one of the first two reviews saw it, to see whether it finds what the large model found | OpenAI | Asked by option question, naming OpenAI and at most 4 cents: "Run both calls (Recommended)", "Run one call only" or "Bypass". The owner chose "Run both calls (Recommended)" | $0.05 on each call, set in the script. The script sized each at $0.02 at most before sending | **$0.0178**: $0.006947 and $0.010853, the script's own count from the tokens OpenAI reported, at the price list's rate. Not checked against OpenAI's bill | `docs/reviews/4.2.9-small-model-on-1.9.7.json`, `docs/reviews/4.2.9-small-model-on-2.3.3.json`; the result is in `docs/decisions/4.2.9-review-cost.md` |
| 2026-12-20, about 02:35 UTC | Dry runs of the review of our own code, to size what a cheaper review would cost (task 4.2.9). A dry run sends nothing. They were run with the model key taken out of the environment, so that no call could be made by mistake | Nobody: no call was made | Not asked: nothing could bill | None | $0 | `docs/decisions/4.2.9-review-cost.md` |
| 2026-12-20, about 02:30 UTC | A run of the sandbox tests on Cloudflare (16 cases start containers on the test Worker). Pull request 173 changed the `wrangler` and `workerd` versions on 2026-12-19 and no such run has happened since 2026-11-30 | Cloudflare | Asked by option question: "Wait for the kill switch (Recommended)", "Run it now" or "Bypass". The owner chose "Wait for the kill switch (Recommended)". It is to be asked again before the kill switch is cleared | None | $0. Not run. Isolation and limits are not yet proven on Cloudflare for the new versions; the local tests pass | The newest run of "Sandbox on Cloudflare" is still 2026-11-30 |
| 2026-12-20, about 01:35 UTC | Why the kill switch was set on 2026-12-19 at 14:30 UTC. It stops every run, and since that evening the reviewer's daily check and repeated reminders too | None while it is set | Asked by option question what it was for. The owner answered in their own words: "A precaution about spending while I am investigating other means to minimize expenses in running ExecWard. A tool that costs much during execution must be defensible and produce a high ROI" | None | $0 | The audit log on production, row 699; `docs/governance/risk-register-log.md` |
| 2026-12-20, about 00:50 UTC | How often the Worker emails a reminder about an urgent item that stays open, when the kill switch is clear | Cloudflare, for email | Asked by option question: "Hourly for a day, then daily (Recommended)", "Keep hourly" or "First email only". The owner chose "Hourly for a day, then daily (Recommended)" | None | $0. Email stays inside what the plan includes, by the project's own record | The pull request that made the change: `src/console/notify.ts` |
| Asked 2026-12-19, about 17:00 UTC; answered about 00:00 UTC on 2026-12-20 | The reviewer's daily check on production, when the kill switch is clear: whether it should go on running by itself | OpenAI | Asked by option question: "Keep it, logged monthly (Recommended)", "Keep it, lower the cap" or "Bypass". The owner chose "Keep it, logged monthly (Recommended)" | The code's own cap on all verification: $1 a day and $10 a month | About $0.01 a month expected. Entered by counter window in "The reviewer's daily check, window by window" below | That section; `docs/decisions/2.2.4-reviewer-daily-check.md` |
| 2026-12-19, about 17:00 UTC | Whether the kill switch, which the owner had set that day at 14:30 UTC, should also stop the two things the Worker went on doing by itself: the reviewer's daily check, which calls a model, and the hourly reminder email | OpenAI for the check; Cloudflare for email | Asked by option question: "Yes, stop both (Recommended)", "Stop the model call only" or "Leave as is". The owner chose "Yes, stop both (Recommended)" | None | $0. Nothing was run. From then on the check spends nothing while the kill switch is set | The pull request that made the change: `src/maintenance.ts`, `src/console/notify.ts` |
| 2026-12-19, about 16:25 UTC | A live check on production after the deploy of the dependency patch (pull request 173): one run through the sandbox | Cloudflare | Not asked, so not run | None | $0. Nothing was run | The deploy's own check passed (`npm run check:deployed`), which only reads settings from Cloudflare |
| 2026-12-19, about 15:30 and 15:40 UTC | Whether GitHub may go on starting the sandbox tests on Cloudflare by itself, twice for each pull request | Cloudflare | Asked twice by option question. The owner chose none of the options and gave the rule of 2026-12-19 instead. Result: the workflow now starts only by hand, and each start must carry the owner's approval in words | None | $0. Nothing was run | The pull request that started this log; `.github/workflows/deployed.yml` |

## Paid things found to have run without anyone being asked

**The sandbox tests on GitHub.** Until 2026-12-19 the workflow "Sandbox on Cloudflare"
ran `npm run test:deployed` on every pull request and again on every push to `main`.
Counted on GitHub on 2026-12-19 (`gh run list --workflow deployed.yml`):

- 238 runs in all, from 2026-11-23 to 2026-11-30: 119 on pull requests, 119 on pushes.
  Every case that runs a script makes a sandbox on Cloudflare.
- 53 of them came after the cases that start containers were merged
  (2026-11-29 02:21 UTC, pull request 145). Those 16 cases are in
  `test/deployed/checks.deployed.ts`.
- 10 of them came after the rule of 2026-11-30, for pull requests 167 to 171. The
  commit messages and descriptions of those five pull requests say the deployed tests
  were left out. That was true of the check chain on the owner's machine and **wrong
  about GitHub**, which ran them twice each.

**What it cost is not known.** No one has read Cloudflare's bill from a session. The
last run was on 2026-11-30, so nothing has been added since.

**Added 2026-12-20: what it cost is now known, as the owner reported it.** Cloudflare's
invoice of 2026-12-19 charged $40.39 for 21,197 sandboxes made between 19 November and
18 December. See the row for it in the log above.

- **That nearly all of them came from these test runs is an inference, not a reading.**
  It rests on three things read first-hand: 238 test runs in the eight days from
  2026-11-23 to 2026-11-30; production's own log, which holds 59 runs in November;
  and the code, in which production allows a project 500 runs a day while the test
  Worker has no cap at all (`src/limits.ts`, `test/workers/harness.ts`).
- **Added later on 2026-12-20: the test runs were not the only source, and the rest is
  small.** Two scripts run by hand also run their scripts on the test Worker:
  `scripts/eval-suite.ts` with its code or both arm, and `scripts/app-real-run.ts`.
  No record had named them as billing Cloudflare. The eval output kept on the owner's
  machine, which is not in the repository, holds 332 such runs, on 23 and 24
  November. They ran between 619 and 788 scripts: under 4% of the 21,197. Runs whose
  output was not kept, and the runs of `scripts/app-real-run.ts`, at most 48 scripts
  each, are not in that count.
- A draft on lowering costs, written in another session on 2026-12-20, adds figures
  from Cloudflare's analytics. It does not say who read them, and this session has
  not seen them: every one of the sandboxes was made between 23 and 30 November; the
  daily counts add up to 21,254, not the 21,197 billed, and the gap is not explained;
  the analytics do not split the count by Worker.
- One full run of the deployed tests makes about 75 to 100 sandboxes. That is a count
  of the test files on 2026-12-20, not a measurement.
- **Nothing limits how many sandboxes the test Worker makes.** The workflow now starts
  only by hand. That stops GitHub from starting a run; it does not stop a loop.
  Added later on 2026-12-20: a cap is built, 300 a day and 500 a billing cycle (task
  G.16). The sentence above stayed true of the test Worker on Cloudflare until it was
  deployed again, at 08:27 UTC that day. From then it makes none past its cap, and a
  refusal was shown there: see the log.
- Cloudflare offers nothing that would have stopped it (its documentation, read
  2026-12-20). A budget alert only sends an email, the day after. A spending limit
  for Workers counts, by its own list, requests and processor time; the charge for
  sandboxes made is not on that list. And it covers the whole account, so reaching
  it would stop every Worker on the account.

## What can bill, and how each is started

Read from the code and the workflows on 2026-12-19. "Asked first" is the state after the
pull request that started this log.

| What | Billed by | How it starts | Asked first | Where it is recorded |
|---|---|---|---|---|
| The deployed tests (`npm run test:deployed`): the sandbox cases on the test Worker, 16 of which start containers | Cloudflare | By hand, and from the owner's machine only: the command, its smaller form `npm run test:deployed:sandbox` (task G.18), or the check chain in its `deployed` mode. Until 2026-12-20 also by the start button of a GitHub workflow, which task G.17 removed | Yes, from 2026-12-19. From task G.17 the command itself refuses to start without the owner's approval, dated that day, and refuses a test Worker that has no cap | Here. The command prints the approval as it was given and how many sandboxes the run made. Until 2026-12-20 GitHub kept each run with the approval that was typed in |
| Four more commands that call the same test Worker and so make sandboxes on Cloudflare: `npm run measure:latency`, `npm run adversarial:real`, `scripts/app-real-run.ts`, and `scripts/eval-suite.ts` with its code or both arm. Until 2026-12-20 this table named none of them as billing Cloudflare; the last two were found that day | Cloudflare | By hand | Yes. From task G.17 each refuses to start as the deployed tests do | Here |
| Each sandbox run on Cloudflare: a run on production, a live check after a deploy, each deployed test case that runs a script | Cloudflare. The plan includes 1,000 new Dynamic Workers a month; beyond that each is $0.002, and every run counts as one. Until 2026-12-20 this row called that an unconfirmed assumption. Cloudflare's pricing page now says it in so many words for `load()`, which is how ExecWard makes a sandbox, and the invoice of 2026-12-19 bears it out | By use of the service; by a live check; by the deployed tests and the two commands above | **Not settled.** A live check after a deploy has not been asked for one by one. To be put to the owner | The audit log on production records each run's start and end. From task G.16 the test Worker counts the sandboxes it makes, by the day, and gives the count at `/sandbox-count`; in force on Cloudflare since 2026-12-20, 08:27 UTC |
| Review of the code by another model family (`scripts/sandbox-review.ts`) | OpenAI | By hand, with a cap given on the command line | Yes. From task G.22 the script also refuses a run whose cap could take the month past the $5 budget for model spend | Here, the review's own record under `docs/reviews/`, and from task G.22 the ledger `docs/governance/model-spend.json` |
| The reviewer's daily check on production (`src/worker/scheduled.ts`, once a day on the timer) | OpenAI | **By itself**, except while the kill switch is set (from 2026-12-19) | Yes, once: on 2026-12-19 the owner chose to keep it, with its cost entered here window by window. Code holds all verification to 10 cents a day and $1 a month (`VERIFICATION_BUDGET` in `src/limits.ts`; lowered on 2026-12-20 by task G.23, on the owner's choice, from $1 a day and $10 a month) | The audit log on production, and a line `execward_verification` in the platform's log for each call |
| The reviewer on a run (`src/verify/production.ts`) | OpenAI | By use: a run that is reviewed | Under the same budget; not asked run by run | The same two places |
| The eval scripts (`scripts/eval-suite.ts`, `scripts/eval-one.ts`) and `scripts/app-real-run.ts` | OpenRouter, OpenAI or Anthropic, by the route chosen. Two of them bill Cloudflare as well: see the row of four commands above | By hand | Yes. From task G.22 each also refuses a run whose cap could take the month past the $5 budget for model spend. `scripts/eval-one.ts` has no cap of its own: it is counted at $0.05 until it reports | Here, the record of the task they were run for, and from task G.22 the ledger `docs/governance/model-spend.json` |
| The measurement of models hosted by Cloudflare as the reviewer (`scripts/hosted-reviewer.ts`, task 4.2.3) | Cloudflare, for what the account uses beyond 10,000 Neurons a day: $0.011 for each 1,000 | By hand, with a cap given on the command line and a token given for that one command | Yes. The script also refuses a run whose cap could take the month past the $5 budget for model spend | Here, its own record under `docs/research/`, and the ledger `docs/governance/model-spend.json` |
| The check of the reviewer on writes (`scripts/reviewer-writes.ts`, task G.29) | OpenAI | By hand, with a cap given on the command line | Yes. The script also refuses a run whose cap could take the month past the $5 budget for model spend | Here, its own record under `docs/research/`, and the ledger `docs/governance/model-spend.json` |
| Email from the Worker: an urgent item's first email, its reminders while it stays open, and the daily digest | Cloudflare. `docs/decisions/1.6.7-email.md` says the plan includes 3,000 a month, then $0.35 for each 1,000 | **By itself**. While the kill switch is set no reminder is repeated (from 2026-12-19) | Yes, once: on 2026-12-20 the owner chose a reminder every hour for a day, then once a day. An item left open for thirty days sends 54. Until then it was 24 a day with no end | The audit log on production, as the count each round sent |
| The production Worker itself: its plan, requests, the five-minute timer, the database, the daily backup | Cloudflare | It is always on | It is the cost of running the service. The plan and the agreement are not confirmed | Cloudflare's bill |
| GitHub's own workflows: tests, code scanning, the advisory check (daily since 2026-12-20, on the owner's choice; weekly before) | GitHub. It states that standard runners are free for a public repository, which this one is; not checked against a bill | By themselves | No money is expected | GitHub's run list |

Not covered by this log: the cost of the Claude Code sessions that do the work, which is
the owner's own plan with Anthropic; and aramid's scheduled model review.

**aramid's model review, as of 2026-12-20.** aramid reviews this repository's commits
with a model by itself, on a timer, outside this repository's code. Until 2026-12-20 this
log said that which service bills it "cannot be seen from here". Two things are known now,
and they are of different kinds:

- *Read by a session from aramid's own `status` and `doctor`, 2026-12-20:* the review
  tries Ollama Cloud first (a key is set), then the Codex command-line tool, then the
  Claude command-line tool, both signed in on the owner's machine. aramid keeps its own
  count of metered spend through OpenRouter: $0.00 of a $5.00 cap for December. This
  repository's `aramid.toml` sets none of it.
- *Reported by the project owner, not seen by any session:* asked by option question on
  2026-12-20 how those three bill, with no recommendation given ("All flat plans", "Some
  is billed by use", "Not sure" or "Record the facts only"), the owner chose "All flat
  plans". They are subscriptions the owner pays whatever aramid does, so the review adds
  no bill by use.

So aramid's review is outside the $5 a month above, and gets no rows here. If aramid's
`status` ever shows metered spend above $0.00, that is a money event and gets a row.

## Earlier spending, as the repository's records state it

Copied on 2026-12-19 from the records named in the last column, each read at the line
given. **These are the figures the scripts reported or the records state. None has
been checked against a bill.** A model call's figure is the tokens used times the price
list, not what the provider charged.

| When | What | Billed by | Cap the owner approved | Amount, as the record states it | Record |
|---|---|---|---|---|---|
| 2026-11-22 | All eval work of the day: trial runs, the 30-task suite, a golden-task run that ran the whole suite by mistake until its cap stopped it, the tool-search pilots, the 600-run baseline and one re-run | OpenRouter, and Anthropic and OpenAI directly. The records give the split only in part | None stated. Each run had its own cap on the command line | about $2.93 | `docs/research/0.2.5-baseline-report.md` line 177. Its parts are in `docs/decisions/0.2.2-eval-harness-and-routes.md`, `0.2.3-eval-tasks.md`, `0.2.3-fixture-github-backend.md`, `0.2.4-golden-tasks.md` and `0.2.5-tool-search-arm.md`; they are inside this figure and must not be added to it |
| 2026-11-23 | Two real runs of the test app (task 1.9.2) | Anthropic and OpenAI directly | $1 | $0.007 and $0.012 | `docs/decisions/1.9.2-test-app.md` lines 74 and 88 |
| by 2026-11-23 | The code arm of the eval (task 1.9.5) | Anthropic and OpenAI directly | $5 for the eval | $1.55 | `docs/research/1.9.5-code-arm-report.md` line 72 |
| by 2026-11-23 | Trial changes to the tool's description (task 1.9.6) | Not stated in the record | The same $5 | about 11 cents. The record's running total against the $5 is $1.66 | `docs/decisions/1.9.6-description-both-families.md` line 75 |
| 2026-11-23 | Review of the sandbox by another model family (task 1.9.7) | OpenAI | $2 | $0.36 | `docs/reviews/1.9.7-sandbox-review.md` line 16 |
| by 2026-11-25 | Measurements for the Haiku guard (task 2.1.9), three runs | Not stated in the record | about 10 cents, then about 15 more | 26 cents. The record's running total against the $5 is about $1.96 | `docs/decisions/2.1.9-haiku-guard.md` line 47 |
| 2026-11-25 | The reviewer's first three live calls on production (task 2.2.3) | OpenAI, on verification's own key | $0.25 | $0.000216 | `docs/decisions/2.2.3-reviewer.md` line 87 |
| 2026-11-26 | The reviewer's first daily check on production (task 2.2.4), and one reviewed run | OpenAI | Not asked. Verification's budget of $1 a day | $0.000308 and $0.000073. The first record says there was no other use that day; the two are not reconciled | `docs/decisions/2.2.4-reviewer-daily-check.md` line 78; `docs/decisions/2.1.8-live-checks.md` line 43 |
| 2026-11-26 | Second review of the sandbox (task 2.3.3) | OpenAI | $1 | $0.61 | `docs/reviews/2.3.3-sandbox-review.md` line 19 |
| 2026-11-29 | Review of the code for writes, three calls (task G.14) | OpenAI | $5 for the first run, which covered two calls; $2 for the third | $0.95, $1.01 and $0.99 | `docs/reviews/G.10-writes-review.md` lines 34, 95 and 123 |
| 2026-11-29 | Review of the wiring for writes (task 3.1.3) | OpenAI | $2 | $1.16 | `docs/reviews/3.1.3-wiring-review.md` line 28 |
| 2026-11-29 | Review of the door for writes | OpenAI | $2 | $1.22 | `docs/reviews/3.1.3-write-door-review.md` line 26 |
| 2026-11-30 | Review of the fixes to the door for writes | OpenAI | $2 | $1.34 | `docs/reviews/3.1.3-fixes-review.md` line 22 |
| 2026-11-30 | Review of the label tool. **Refused by OpenAI before it ran:** the organization had reached its own spend limit | OpenAI | $2 | $0. Nothing was sent | `docs/decisions/3.1.3-first-write-tool.md` lines 75 and 76 |
| from 2026-11-29 | Containers for the test runner, on the test Worker | Cloudflare | $2 a month, approved 2026-11-29. The rule of 2026-11-30 replaced it | Not known | `docs/decisions/3.2.1-code-writes.md` line 58 |

**Added up, the records come to about $12.51 of model calls between 2026-11-22 and
2026-11-30:** $2.93, $0.019, $1.55, $0.11, $0.36, $0.26, $0.61, and $6.67 for the six
review calls of 29 and 30 November. Read that total with these in mind:

- The running total against the $5 for the eval is $1.66 in one record and "about
  $1.96" in the next, after 26 cents more. Four cents are not explained.
- `docs/decisions/0.2.5-tool-search-arm.md` gives $0.30 for its two pilots in one place
  and $0.115 and $0.053 in its table. Both are inside the day's $2.93.
- A first pilot on 2026-11-22, of a design that was dropped, has no cost in any record.
- The OpenRouter key reached its own limit of $10 on 2026-11-22. The record says the
  eval had used about $0.68 of it and the rest was used before this work began.

**Not in this table:**

- The reviewer's daily check on production from 2026-11-27 on. See the next section.
- Anything Cloudflare billed: the plan, the sandbox runs, the containers, email.
  Added 2026-12-20: Cloudflare's invoice of 2026-12-19 is in the log at the top. As
  the owner reported it, every line but the plan and the sandboxes was $0.00, so the
  containers and the email cost nothing in that cycle.
- Any spending that no record states.

## What production's own counters say

Read from the production database on 2026-12-19 at about 16:15 UTC. Reads only.

- **Verification's spend** in the 30-day window that began on 2026-12-03: 5,733
  millionths of a dollar, which is $0.005733. For 2026-12-19 alone: 332 millionths.
  The audit log has no run on production in December, so all of it is the reviewer's
  daily check: about $0.0003 a day, about one cent a month. This is the code's own
  count at the price list's rate, not a bill from OpenAI.
- **Runs on production:** 59 started in November 2026, 58 of them in project
  `execward`, and none in December. Each one is a sandbox on Cloudflare. Runs on the
  test Worker were not counted; the deployed tests made many more there.
- **Email:** one urgent item has been open in the owner's queue since 2026-11-29 23:06
  UTC, and the Worker has emailed a reminder about it every hour since. 185 are on
  record from 2026-12-12 on, whose records still hold their text; the same count of
  records a day goes back to 2026-11-30, which makes about 470 in all. That is
  inside the 3,000 emails a month that `docs/decisions/1.6.7-email.md` says the plan
  includes. It stops when the owner deals with the item in the console.

## The reviewer's daily check, window by window

The project owner chose on 2026-12-19 to keep the daily check and to have its cost
logged each month. The code counts verification's spend in windows of 30 days, not in
calendar months, so the entries follow the windows.

| Window | Read on | Verification's spend, by production's counter | What it was |
|---|---|---|---|
| 2026-12-03 to 2027-01-01 | 2026-12-20, 00:02 UTC. The window is not over | $0.005733 so far | Seventeen daily checks, from 2026-12-03 to 2026-12-19, and no reviewed run. Nothing since: the kill switch has been set since 2026-12-19 14:30 UTC, and from the deploy of that evening the check does not run while it is set |
| Before 2026-12-03 | Not read. The counter for a window is removed after it ends | Not known. The one day measured, 2026-11-26, was $0.000308 | By its record the check first ran on 2026-11-26. The audit log has one for each day from 2026-12-01 to 2026-12-19 |

How it is read: on production, `select id, total from quota_counters where id like
'verification-spend%'`. The total is in millionths of a dollar, and the last number of
the id is the window's (693 is the window that began on 2026-12-03). **Read each window
before it ends**, since its counter is removed afterwards: the next reading is due by
2027-01-01. It is the code's count at the price list's rate, not a bill from OpenAI.

**Seen on production after the change of 2026-12-19** (read 2026-12-20, 00:02 UTC, with
the kill switch still set): the last reminder email on record went at 2026-12-19 16:10
UTC; the daily round of 2026-12-20 00:00 UTC records the reviewer's check as held and
no reminder repeated; no check was recorded for that day; and the window's counter
still read 5,733 millionths.

## What is not known

- **No model call's amount has been checked against a bill.** Every such figure is what
  a script reported or what a record states. The billing pages of OpenAI and
  OpenRouter have never been read, by a session or for this log.
- **One bill is on record since 2026-12-20:** Cloudflare's invoice of 2026-12-19, as
  the owner reported it. No session has read it or any of Cloudflare's billing pages.
  Until that date this list said that no amount at all had been checked against a
  bill, and that it was not known whether Cloudflare had billed anything for the
  sandbox runs or the containers. It billed $40.39 for the sandboxes and nothing for
  the containers.
- How many of the billed sandboxes each Worker made. Cloudflare's analytics are said
  not to split the count.
- Which agreement the Cloudflare account is under. Its plan is Workers Paid, at $5 a
  month, by the same invoice.
- How aramid's scheduled model review is billed, beyond the owner's word that it runs on
  flat plans (the row of 2026-12-20, answered about 22:35 UTC).
- Each later invoice. No session can read one yet: Cloudflare refused the read (the row
  of 2026-12-21). Until the connection is granted it, the owner gives the figures.
