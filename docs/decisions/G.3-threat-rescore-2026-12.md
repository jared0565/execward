# Task G.3: the threat table re-scored, December 2026

Date: 2026-12-20. Traces to: Governance (re-score monthly and after any incident). The first
scores are in `0.1.10-threat-scores.md`. The last re-score is `2.3.3-threat-rescore.md`
(2026-11-26).

**Result: one score changes. Row 19, forced pauses, moves from Low likelihood and Low
impact to Medium and Medium. The other 18 rows keep their scores.**

## Who decided

The scores are judgments proposed by Claude on 2026-12-20. **The project owner signed the
re-score off the same day.** Asked by option question whether to accept it, keep row 19 at
Low and Low, or leave it as a proposal, the owner chose "Accept the re-score
(Recommended)". The owner was shown the one change and the reason for it, not the table
row by row. No outside reviewer has seen the scores. The same change was put to the
owner as a suggestion in the PRD's table on 2026-12-20, to accept there.

## What the scores describe

The system as it runs on 2026-12-20:

- Production is still read-only. Fifteen GitHub tools that read have a policy record on
  production (read from production's policy table on 2026-12-20). One tool that writes
  exists in the code: it adds a label to an issue. It has no policy record on production,
  so a call to it is refused by default. The project's records say the GitHub App's
  permission is read-only. That was not re-checked for this re-score, because it is a
  setting on GitHub that only the owner can see.
- The path for writes is joined for one project, the owner's own. `OWNER_GRANTS` in
  `src/broker/own-projects.ts` names one project and one repository. Nothing can be written
  through it yet.
- One owner, the owner's own repositories, the `code` tool served over MCP behind
  Cloudflare Access, and a reviewer model.
- The kill switch has been set since 2026-12-19 14:30 UTC, by the owner in the console,
  as a precaution about spending. While it is set, no run starts.
- Likelihood and impact mean what they meant in the first record.

## What happened since the last re-score

Four events. None was an attack, and none is recorded as a security incident.

| Date | What happened | What it showed | What was done |
|---|---|---|---|
| 2026-11-29, about 23:06 UTC | A working session's live check on production called a tool that returns data above the project's class. The call was refused as a policy refusal, which counts as a security failure. The project was paused and an urgent item was raised in the owner's queue. A console change is on record at 2026-11-30 01:12 UTC, which the project's notes say was the owner resuming the project; its text has since been removed by retention. No project was paused on 2026-12-19. The queue item itself was still open on 2026-12-20, and the Worker had emailed a reminder about it every hour, about 470 emails. | The control worked as built. One mistaken call stops a project until the owner acts, and an item left open goes on sending email. | A working rule for sessions: a live check uses only tools inside the project's data class. Reminders now come hourly for a day, then daily (pull request 177). No reminder repeats while the kill switch is set (pull request 175). |
| 2026-11-23 to 2026-11-30 | GitHub ran the paid sandbox tests by itself on every pull request and every push: 238 runs, 119 on pull requests and 119 on pushes. Nobody had been asked. | Something that can bill was started by automation outside every cap in ExecWard's own code. Whether anything was billed is not known: no provider's bill has been read. | The workflow now starts only by hand, with the owner's approval recorded (pull request 174). A spend log is kept at `docs/governance/spend-log.md`. |
| 2026-12-07 to 2026-12-19 | The weekly advisory check found five advisories in development tools, one of them critical. The project's rule is to patch a critical advisory within 72 hours, which was 2026-12-10 19:48 UTC. It was patched on 2026-12-19, nine days late (pull request 173). | The check works, but nothing makes anyone act on it when no session is running. The affected packages are development tools: the built Worker's source map names none of them (checked on 2026-12-19). | Patched. The record is in `docs/decisions/1.1.4-advisory-check.md`. Asked on 2026-12-20, the owner chose to run the check every day. |
| 2026-12-19, 14:30 UTC | The owner set the kill switch in the console. No reason was entered there. Asked on 2026-12-20, the owner said it was a precaution about spending, while they look into ways to cut what ExecWard costs to run. It is not a security incident. It is still set. The same day it was found that the switch stopped runs and held deletion, but not the Worker's own daily call to the reviewer model (a paid call) and not the hourly reminder. | The kill switch did not stop everything it should. | On the owner's choice the kill switch now stops both (pull request 175, seen on production on 2026-12-20). |

## What changed, row by row

Only these rows get a table line. Rows with no change are covered in the paragraph after.

| # | Threat | Score | What is new | Why |
|---|---|---|---|---|
| 1 | Prompt injection and goal hijack | High, Medium (kept) | The code for writes now exists: an approval screen, a separate door for writes, and one tool that writes. It was reviewed by another model family. | Production still cannot write, so the harm is still a wrong answer or data shown to the model. Impact becomes High on the day a tool that writes is switched on. |
| 2 | Tool misuse as an exit | Low, Medium (kept) | Writes go through a door of their own, and a project names what it may write to (pull request 159). | No tool that writes is switched on. |
| 6 | Supply chain | Medium, High (kept) | Event 3 above. GitHub code scanning was added (pull request 150). | Medium already says an attempt is to be expected. But the control is weaker than the last re-score assumed: the 72-hour rule is enforced by nothing, and it was missed by nine days the first time it mattered. |
| 8 | Hijacked execution handles | Low, Medium (kept) | A kind of handle now exists in the code. A set of held writes gets an ID that a script can ask about. It is bound to the signed-in user and the project, and stops answering after 7 days (pull request 141). | On production no write can be held, because no tool that writes has a policy record. The first record said likelihood becomes Medium if pause and resume ship. That day is the day the first tool that writes is switched on. One condition is open before a second person may sign in: the ID must be bound to something that differs for each caller. |
| 9 | Approval spoofing | Low, Low (kept) | The approval screen exists (pull request 140). An approval is bound to the exact calls it was shown. | Nothing on production can be approved into a write yet. |
| 10 | Hook and permission bypass | Medium, Medium (kept) | The last re-score left open that a model could move to another project after a security failure. That is closed: a security failure in one project now closes every project to that caller (pull request 171). | A real gap was found and closed, which is what Medium says. Still open, as a condition for the day a second person can sign in: a project is checked to exist, not to belong to the caller. |
| 11 | Denial of service or wallet | Medium, Medium (kept) | Events 2 and 4 above, and the hourly reminder with no end in event 1. Three things were found that spend or send by themselves, outside the caps in ExecWard's code. All three are closed. | The caps did bound what a script can spend, which is what the row is about. The amounts are small or nil by the project's own records. That is not confirmed: no figure has been checked against a provider's bill. |
| 16 | Owner console takeover | Low, High (kept) | The kill switch was set in the console on 2026-12-19. The audit log records it as the owner's own action, and the owner confirmed it on 2026-12-20. | Nothing suggests anyone else. |
| 18 | Verifier manipulation | Medium, Medium (kept) | The reviewer's daily check does not run while the kill switch is set, so those days say nothing about the reviewer. The owner chose on 2026-12-19 to keep the daily check when the switch is clear. | Unchanged since the last re-score. |
| 19 | Forced pauses | **Medium, Medium (was Low, Low)** | It happened (event 1), by a mistake and with no attacker. The same refused call, planted in an issue the model reads, would do it on purpose. Since pull request 171, a security failure closes every project to that caller, not one, until the owner deals with the item in the queue. | The first record's reason for Low impact was "costs availability of one project only". That is no longer true. The reason for Low likelihood was that the attack had to get past a control. Here the control doing its job is the harm. The harm is still availability only: nothing is read or written that should not be. |

Rows 3, 4, 5, 7, 12 to 15 and 17: nothing has changed that bears on them. A project's tests
can now run in a Cloudflare container, on the test Worker only and not on production (pull
requests 145 and 146). There are still no saved scripts and no local listener. The tool
that writes has no policy record on production, which is default deny doing what row 17
relies on.

## When the first tool that writes is switched on

The first record's last column still stands. Nine rows rise: 1, 2, 7, 9, 10, 12, 13, 18,
and 8. Row 8 is now certain to be one of them, because the handle exists in the code. The
table must be re-scored again before that day. That is already written in
`docs/governance/risk-register-log.md`.

## What to take from it

- **Every one of the four events was the project's own automation or its own mistake, not
  an attacker.** Things that run by themselves (a workflow on GitHub, a timer in the
  Worker, a weekly check nobody reads) did what they were built to do with nobody watching.
  The threat table has rows for attackers and none for this. Proposed: the next re-score
  asks, for each thing that runs by itself, who would notice if it went wrong and how soon.
- **A pause is cheap to cause and dear to clear.** One refused call now closes every project
  until the owner acts, and about 470 reminders went out while one item stayed open. That
  is the reason for the one change, row 19.
- **The two to watch are unchanged:** supply chain (Medium, High) and prompt injection
  (High, Medium). Supply chain's control was found weaker than assumed.

Next re-score due by 2027-01-26, or sooner after an incident, and again before the first
tool that writes is switched on.
