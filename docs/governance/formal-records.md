# The Formal profile's records: AI policy, roles, objectives and internal audit plan

Task G.9. **Approved by the project owner on 2026-12-22 and in force from that day. Not legal
advice.** Drafted by AI the same day.

The owner chose the Formal governance profile when setting ExecWard up. The PRD says that
Formal runs the same security controls as the other profile and asks for more paperwork:
these four records, and the three rules in Part 5.

This is not a certificate. The PRD says: "Choosing Formal does not make the system ISO/IEC
42001 certified. It switches on the records such an audit is likely to ask for." Its list
came from ISO's public summary and has not been checked against the standard itself.

## What the owner has decided

Each by option question, on 2026-12-22.

| Question | The owner's answer |
|---|---|
| Whether to approve the policy, the roles, the objectives and the audit plan | "Approve and merge (Recommended)". The question set out the twelve rules in short, and said that one of them, telling clients, is not fully met yet and that this file is public |
| Who does the internal audit, since nobody can independently audit their own work | "You, with my help (Recommended)". A working session gathers the evidence and writes the report. The owner reads it, decides on each finding and signs it. The report says that it is not independent |
| When the next incident drill and the first audit are | "Late February (Recommended)". Both in the last week of February 2027, then every quarter |
| Whether to name a stand-in for when the owner cannot be reached | "None for now (Recommended)". There is none, and the owner accepts that while they are the only user. It is to be settled before the first paying client (task G.31) |

## What only the owner can still decide

| # | Question | What this file assumes until then |
|---|---|---|
| 1 | The business's name | **[your business name]** |
| 2 | Whether to check this file against the text of ISO/IEC 42001 | Not before a client asks for it |

## Part 1: AI policy

**Purpose.** To say how **[your business name]** uses AI through ExecWard, and how each rule
is held to. **Scope.** The ExecWard service, the AI models that run code through it, the
model that reviews results, and the AI sessions that build it.

"In code" means that the system refuses otherwise. "By rule" means that a person or a
working session has to keep to it.

| # | Rule | How it is held to today |
|---|---|---|
| 1 | One person answers for the policy table, the approved servers, the quotas and the kill switch. Nobody else, and no model, changes them without the owner | **In code** for the console, which takes only the owner's sign-in. **By rule** for a working session on the owner's computer, which is signed in to Cloudflare |
| 2 | Code written by AI runs only in a sandbox with no credentials and no open network | **In code** (`src/executor/dynamic-worker.ts`) |
| 3 | No personal data of a client is handled until gate G.7 is opened | **In code** (`CLIENT_DATA_GATE` in `src/broker/exposure.ts`). The gate is closed |
| 4 | A model provider gets only data that its route is approved for | **In code.** ExecWard cannot see how a connected Claude Code is signed in, so it treats every one as not approved |
| 5 | An action with high impact waits for the owner, who is shown the exact call | **In code** (`docs/decisions/3.1.4-approval.md`). Not used yet: no tool that writes is allowed on production |
| 6 | Every result gets fixed checks. A result that came with criteria is also checked by a model from another provider. What was not reviewed says so | **In code.** A caller may leave the criteria out. No check shows that a result is right |
| 7 | Clients are told how AI is used on their work, and may refuse or limit it | **Not yet** for telling them: the notice is a draft. **In code** for refusing or limiting: the owner records the choice in the console and the service keeps to it |
| 8 | Every run is on record. Full text is kept 7 days, and 90 where there was a security concern. The outline is kept 90 days | **In code.** While the kill switch is set nothing is removed, so text is then kept for longer |
| 9 | The owner can stop everything at once, without a model | **In code**, from the console or by `npm run emergency:stop` |
| 10 | Nothing that costs money runs without the owner's approval | **In code** for the paid scripts and the tests on Cloudflare, which refuse to start without it. **By rule** for the rest (`docs/governance/spend-log.md`) |
| 11 | A change reaches `main` only when the tests pass, and says why it was made | **In code** for the tests: GitHub blocks the merge. **By rule** for the reason, and for deploying only from `main` |
| 12 | A new model or provider passes the evaluation and the attack tests before it becomes a default | **By rule** (task G.5). No case is on record yet |

**What the policy does not promise.** That a result is right, that an attack cannot succeed,
or that a person has looked at each run.

**Review.** At each internal audit, and whenever a rule above stops being true. The owner
approves each change to the rules.

## Part 2: Roles

| Who | What they do | What they may not do |
|---|---|---|
| The project owner | Answers for the system. Sets the policy table, servers, quotas and kill switch, approves spending and each merge, signs the re-scores, decides each gate | Nothing in the system stops the owner. The console logs what they change there |
| The AI sessions that build ExecWard | Write and test code and records, and propose. Ask before spending, merging or touching production's settings | Approve their own work, start a paid run unasked, clear the kill switch, skip the checks on a commit or push |
| The models that use ExecWard | Write scripts that call the approved tools | Reach the network, see a credential, call a tool that is not approved, or read above the project's data class |
| The reviewer model | Says whether a result meets its criteria | Change a result, approve an action with high impact, overrule a fixed check |
| aramid, a checking tool | Checks each commit and push, and reviews the code | Decide. Its findings are read, then fixed or left open with a reason |
| The client | Is told how AI is used, and may refuse or limit it, by asking the owner | Sign in. A page of their own is not built (task G.13) |

**The weakness.** One person holds every role that decides, and nobody checks them. There is
no stand-in, which the owner accepts for now (task G.31). If the owner cannot be reached, the system stays safe rather than useful: what
waits for an answer lapses to its safe option, and a project paused by a security failure
stays paused.

## Part 3: Objectives

No target here is new. The first ten were set by the owner on 2026-11-22 and 2026-11-23
(`docs/decisions/0.2.6-success-targets.md`). The rest are rules already in force elsewhere.

| Objective | Target | Last reading on record |
|---|---|---|
| Input tokens on tool-heavy tasks | At least 30% lower than direct calls, on each model | Met, 2026-11-23: 62% lower on Claude Haiku 5.5, 39% on GPT-6 Luna |
| Tasks done right | At most 5 points below direct calls, and no task that always fails | Met on the first part, 2026-11-23: 145 and 150 of 150, against 149. **Not met on the second:** one task always fails on Claude Haiku. The owner accepted it with a guard |
| Added time | 0.5 seconds a run or 10%, whichever is larger | At the edge, 2026-11-23: 0.24 seconds, and 0.52 with 50 tool calls |
| Round trips to the model | Lower on tool-heavy tasks | **More, not fewer**, over all tasks, 2026-11-23: 3.9 a task against 2.1 on Claude Haiku, 4.5 against 2.3 on GPT-6 Luna. Not split out for tool-heavy ones |
| Scripts that fail | At most 10% on each model | Met, 2026-11-23: 4.4% and 0% |
| Side effects nobody approved | Zero | None possible yet: no tool that writes is allowed |
| Escapes from the sandbox, or credentials exposed | Zero known | None known. 2026-11-28: of 40 attacks 35 were stopped and 5 were on parts not built |
| Runs that need a person | At most 5 in 100, after Phase 3 | Not due: Phase 3 is not finished |
| Wrong results nobody noticed | Zero known | None on record. Nothing measures it |
| Net token saving | Above zero on tool-heavy tasks | None for tool-heavy runs. Production has shown it only for two runs that used no tool, 2026-11-25: below zero |
| A critical advisory is patched | Within 72 hours | **Missed** the one time it came up: nine days late, on 2026-12-19. The check has run daily since 2026-12-20 |
| The risk register is re-scored | Every month, signed | December is signed (2026-12-20). Next due by 2027-01-26 |
| An incident drill is held | Every quarter, with a report | One, partial, on 2026-11-24. The next is in the last week of February 2027 |
| Cloudflare's bill | The $5 a month plan and nothing more | **Not met** in the cycle to 2026-12-18: $40.39 for sandboxes on top, as the owner reported it. Next invoice 2027-01-19 |
| Paid runs without approval | Zero | **Not met** before 2026-12-19: 238 test runs on GitHub, and the reviewer's daily check. None found since |

## Part 4: Internal audit plan

**Purpose.** To find out, from evidence and not from memory, whether Part 1 is still true.
**When.** Every quarter, in the same week as the incident drill, the first in the last week
of February 2027. **Who.** The owner. A working session gathers the evidence and writes the
report. **How long.** Not known until the first one is done.

| # | What is checked | Evidence | It fails when |
|---|---|---|---|
| 1 | Only approved tools can be called | Production's policy table beside `docs/governance/upstream-servers.md` | A tool is in one and not the other, or a hash differs |
| 2 | The audit log is whole | `npm run audit:export`, which checks the chain | The chain does not verify |
| 3 | The live service reaches only what is allowed, and both addresses need a sign-in | `npm run check:deployed` | It reports a problem |
| 4 | The sandbox was proven on Cloudflare | `npm run cloudflare:due` | A run is owed or due |
| 5 | The risk register was re-scored each month and signed | `docs/governance/risk-register-log.md` | A month is missing or unsigned |
| 6 | The drill was held and written up | `docs/governance/drills/` | No report this quarter |
| 7 | A backup can be restored | `npm run restore:drill` | It fails, or was last run over three months ago |
| 8 | Every paid run was approved and logged | `docs/governance/spend-log.md` and `model-spend.json`, beside the providers' bills | A charge has no row, or a row no approval |
| 9 | Old records were removed on time | The daily round's entries in the audit log | Text is older than its period, unless the kill switch was set |
| 10 | Advisories were patched in time | The advisory check's runs and its issues on GitHub | A critical one was open for over 72 hours |
| 11 | The checking tool's findings were read | `aramid ledger filter --status open` | A new finding has no decision |
| 12 | What clients are told is still true | The owner's notes at the end of `docs/governance/client-transparency-notice.md` | A statement no longer matches the system |
| 13 | Part 1 is still true | Each row, tried or read in the code. For three rows chosen at random, try to break the rule on a test system | A rule does not hold |

Reads of production are free. Nothing in the plan needs a paid run.

**Report.** One file for each audit under `docs/governance/audits/`, named by its date: who
did it, what was looked at, what was found, what could not be checked, and that it is not
independent. The owner signs it. **A finding**
becomes a task in `TASKS.md`. The owner decides what is done about it, and the next audit
starts with the last one's findings.

## Part 5: the three other rules of Formal, as they stand

| Formal asks for | On record | Missing |
|---|---|---|
| The risk register re-scored every month, with a signed record | December: signed off by the owner, who was shown the one change and its reason, not every row | November: the owner said to carry on without waiting and did not read the scores |
| Each change logged, with a written reason and a review note | A pull request for each change, with its reason and what was checked | A review note by someone other than the author. Tests and tools check a change. No person reads the code |
| An incident drill every quarter, with a written report | One report, 2026-11-24. The drill covered three of the runbook's seven steps | A whole drill |

## Limits

- Written by AI from the repository's records, and checked against the code where Part 1 says
  "In code". That check was a reading, not a test. It was not an audit.
- The readings in Part 3 are the last ones on record. None was taken for this file.
- Some figures come from invented data and one small model from each provider.
- The paid review by a person (task G.10) has not been done. The owner decided on 2026-11-29
  that it comes before the first paying client and before any real client data
  (`docs/decisions/G.10-own-review.md`).
