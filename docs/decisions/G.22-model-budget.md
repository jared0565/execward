# Task G.22: a monthly budget for model spend while developing, and its ledger

**Status: built on 2026-12-20, on the project owner's answers to three option questions
that day. Nothing was run that bills. The part of a script that enters a run and reports
it has not been taken through a paid call: see "What it does not show". Five faults found
in it since were fixed on 2026-12-22 (task G.24,
`docs/decisions/G.24-spending-guard-findings.md`); the places below that they change say so.**

## Why

Model calls made while developing ExecWard are paid by use: reviews of our own code by
another model, evaluations, measurements. The repository's records come to about $12.51
of them between 22 and 30 November 2026, $6.67 of it six review calls on two days
(`docs/governance/spend-log.md`, "Earlier spending").

Two things already stood between a session and that spend. The owner is asked before
each paid run, with Bypass as one option. Three of the four scripts cap one run. Nothing
added the runs up: each question was put, and answered, without the month's total beside
it.

## What the owner chose

Three questions, each by option question, one at a time, on 2026-12-20 between about
12:05 and 12:40 UTC.

| Question | Options offered | The owner chose |
|---|---|---|
| Does model spend while developing get a monthly budget? | "$5 a month, in a ledger (Recommended)"; "$10 a month, in a ledger"; "$2 a month, in a ledger"; "No monthly budget" | "$5 a month, in a ledger (Recommended)" |
| When is our own code reviewed by another model? | "Boundary changes only, small first (Recommended)"; "Large model on every boundary change"; "Only where a gate requires it"; "No written rule" | "Boundary changes only, small first (Recommended)" |
| When are the paid evaluations run again? | "On a change, small set first (Recommended)"; "Full suite on every such change"; "Only before a new default model"; "No written rule" | "On a change, small set first (Recommended)" |

What each answer means is written where the rule on spending is written:
`docs/governance/spend-log.md`, "Model spend while developing". The two rules about when
to spend are kept by the people and sessions who propose a run. Only the budget is kept
by code.

One thing the owner was told with the first question was wrong, and is corrected here.
The question said "each paid script caps one call". Three of the four do. The fourth,
`scripts/eval-one.ts`, has no cap: it runs one small task on two models and stops. It cost
about $0.0005 when it was last run, on 2026-11-22.

## What was built

**The ledger**, `docs/governance/model-spend.json`: a list of paid runs. Each has when it
was entered, what was run, the service that bills, its cap, what it spent, whether it has
reported, and where its result is. It starts with December 2026 and holds that month's
one paid run so far, $0.0178, entered by hand from the spend log.

**The budget**, `scripts/model-budget.ts`: $5 for a month, counted by UTC month. A script
that can make a paid model call uses it in three steps.

1. Before anything else, it asks whether a run with its cap fits in what the month has
   left. If not, it stops and says so: what is on record, what the run could add, what is
   left. Nothing is written.
2. Just before its first paid call, it enters the run in the ledger at its whole cap.
3. When the run has reported, what it spent takes the cap's place.

So a run that is cut short between steps 2 and 3 is still counted, at the most it was
allowed to spend.

**The four scripts.** The code graph and a search of `scripts/` for the model clients
gave the same four as the only ones that can call a paid model.

| Script | Its cap | Billed by |
|---|---|---|
| `scripts/sandbox-review.ts`, the review of our own code | `--cap`, required | OpenAI |
| `scripts/eval-suite.ts`, the evaluations | `--cap`, required. A run carried on with `--resume` is entered for what it has left to spend | OpenRouter; Anthropic or OpenAI where a run falls back, or with `--direct-route` |
| `scripts/app-real-run.ts`, the test app with real models | `--cap`, $1 at most | OpenRouter, or Anthropic and OpenAI with `--direct` |
| `scripts/eval-one.ts`, a one-task trial | $0.05, since task G.24. Until then it had none, and was only counted at that | OpenRouter, Anthropic, OpenAI |

A dry run sends nothing and is not checked. In the two scripts that also reach
Cloudflare, the budget is looked at before the approval for the Cloudflare run is: it
is a file read, and it costs nothing to refuse early.

**For the tests only:** `EXECWARD_MODEL_LEDGER` names another ledger to read and write,
so that no test writes the repository's. Since task G.24 it is refused when a model key is
set, so a run that can pay is always counted here. A script that is given it says so in its first
line: `MODEL LEDGER: <the file> (not the repository's, by EXECWARD_MODEL_LEDGER)`.

## What was checked

All of it locally, with no model key in reach of any script that was started.

- **Test first.** `test/model-budget.test.ts` was written before the code and failed
  because the module was not there. With the module written and the scripts untouched,
  25 cases passed and 6 failed: the four that start a script against a spent month, the
  one that reads which ledger a script uses, and the one that reads the rule in the spend
  log. Each script went on to its next refusal, a missing key or a missing approval. That
  is what "starts without looking at any budget" looks like. With the scripts and the
  spend log changed, and two cases added, all 33 pass.
- **Each script is started for real**, twice, with no key, no approval and an address
  where nothing listens. Against a ledger whose month is spent, each refuses with the
  budget's words and enters nothing. Against an empty ledger, the control, each goes on
  to the refusal it gave before this task, and still enters nothing.
- **The entry and the report**, as a script calls them: a run is entered at its cap in
  the ledger the variable names, then reported. With the report left out of the code on
  purpose, the case failed; the code was put back.
- **By hand, against the repository's own ledger**, with the model keys taken out of the
  environment. With the ledger changed for a moment to show the month spent, the review
  script said "model spend on record for 2026-12 is $5.0178 of the $5.00 a month the
  project owner set, and this run could spend up to $2.00 more. $0.00 is left. Nothing
  was sent." and a dry run still printed its sizes. With the ledger put back, a cap of $2
  went on to "OPENAI_API_KEY is not set", and a cap of $5 was refused with "$4.9822 is
  left". The ledger was the same afterwards.
- **Arithmetic.** Money is added up in millionths of a dollar. Forty-nine runs of ten
  cents leave room for one more of ten cents and none for $0.1001.

## Two faults found on the way

**The new test could fail by chance.** It starts nine commands in one step before its
cases, and a step like that is given ten seconds unless told otherwise. Alone it took
six. Run beside two other test files it timed out, which is how it was found, before any
pull request. The step now has four minutes, as the older test of the same kind has.
Run beside four other files, all 138 cases pass.

**An older test would have come to depend on the ledger.**
`test/paid-run-commands.test.ts` starts three of these scripts to show that they refuse
without the approval for a Cloudflare run. With the budget looked at first, that test
would have begun to fail in any month whose budget was spent, for a reason that has
nothing to do with what it tests. Shown: with the repository's ledger set to a spent
month, three of its cases failed. The test now gives the scripts an empty ledger of its
own; with the same spent ledger, all 17 pass.

## What it does not show

- **No script has entered and reported a real run.** That takes a paid call. The two
  functions a script calls for it are tested; the four places that call them are read,
  not run. The first paid run is the first real proof, and its entry is to be read
  before it is committed.
- **It is a count, not a lock.** Anyone who can edit the file can get past it. It keeps a session from spending past the budget by not noticing.
- **Amounts are a script's own count** from the tokens the provider reported, at list
  price or as the route reported its cost. They are not checked against a bill.
- **A run that does not report stays at its whole cap.** That includes a call the
  provider refuses outright and does not bill, as OpenAI did on 2026-11-30. A person
  enters what was spent, from the run's own output, and says so in the spend log.
- **The cap of the evaluations and of the test app is looked at between runs**, not
  inside one, as before this task. A run can end a little past its cap. What it spent is
  entered as it was.
- Two limits written here on 2026-12-20 are gone since task G.24: `scripts/eval-one.ts`
  now stops at $0.05, and two scripts can no longer write the ledger at the same time.
- **The reviewer on production is not in this ledger.** It keeps its own caps in code
  (`VERIFICATION_BUDGET` in `src/limits.ts`: $1 a day and $10 a month when this was
  written, lowered the same day by task G.23), and its use is read from production's own
  counters.
- **Spend outside this repository's scripts** is not in it either: the sessions that do
  the work, and aramid's own model review.

## On Cloudflare

Nothing here touches the sandbox, the runtime, how production builds the sandbox, or the
tests on Cloudflare, so this change makes no run due. `npm run cloudflare:due` still says
a run is due, for the two that are owed: the owner put both off, and they are to be asked
again before the kill switch is cleared. (Both were made on 2026-12-22, as one run that
passed: `docs/decisions/G.18-cloudflare-run-rule.md`.)
