# Task G.28: a run that came with criteria writes only when its review took place and passed

**Status: built on 2026-12-22, on the project owner's answer to an option question that
day. No tool that writes can be called on production, so nothing there does this yet.
Nothing was run that bills.**

## The question

A call can come with acceptance criteria. The independent reviewer, a model from another
family, then checks the result against them. If it says no, the result is withheld and
nothing is written. If it could not be asked, because its budget of 10 cents a day or $1 a
month was spent, the provider was down or its answer made no sense, the result was marked
`unreviewed` and handed over, **and the run's writes were made**.

That was by design while nothing could write (task 2.2.3). Task G.23 lowered the budget,
which makes it likelier, and aramid's review raised it (findings `cc83efe2eea1` and
`ae7ec569b0b7`).

## The owner's decision

Asked on 2026-12-22 by option question. The owner chose **"Only if one was due
(Recommended)"**, which said: "When a run came with criteria, its writes go out only if the
review took place and passed. If the reviewer could not answer, nothing is written and the
caller is told why. Runs without criteria work as now. It adds no cost, and a spent review
budget can no longer let an unchecked write through."

The others were "Always" (every run that writes needs criteria and a passed review), "Keep
it as it is" and "Decide later".

## What it does

In `src/code-tool/run.ts`, after the review and before any write is recorded or sent:

| The call | The reviewer | The writes |
|---|---|---|
| Came with criteria | Passed the result | Made, or put to the owner where one needs approval |
| Came with criteria | Said no | None (`review_blocked`, as before) |
| Came with criteria | Did not check it, for any reason | **None (`review_unavailable`, new)** |
| Came without criteria | Not asked | As before |

- **The caller is told why**, in fixed words: the budget is spent or a rule refused the
  call; no usable answer; the result is too long for the reviewer to read whole; it is
  switched off; none is set up; the criteria are blank.
- **The script's result is not handed over**, as with every set of writes that is dropped:
  it was written as if they would be made.
- **A result that only reads is still handed over as `unreviewed`.**

## Choices

- **A new error code**, contract 1.11.0. `review_blocked` says the reviewer found fault,
  which is not so here. `policy_denied` is a security failure, and would close the project
  at once over a spent budget.
- **It may be tried again, and it counts.** Three failures in a row close the project to
  that caller and the owner is told, as for any other failure. A code that may not be
  retried would close it at the first, reads and all.
- **A write that needs the owner's approval is dropped too**, not put to the owner without
  the review it was due.
- **Every reason counts the same**, also "no reviewer is set up". A deployment without one
  writes nothing for a caller that sets criteria.

## What was checked

Locally. Nothing reached a model or Cloudflare.

- **Test first** (`test/write-needs-review.test.ts`, 15 cases). On the old code the write was
  sent in each of the eight cases where the reviewer passed nothing.
- **Each part of the rule was then taken out by itself**, seven in all, and a test noticed
  each.
- The tests of the reviewer, the dry run, held writes, approvals, the contracts, the retry
  limit and the adversarial suite pass.

## What it does not show, and what it does not stop

- **The reviewer is not shown the writes.** It is sent the request, the criteria, the
  script's result and the run report (`reviewMaterial`, `src/verify/reviewer.ts`). No write
  has been made at that point, so the report says none was, and nothing sent to it names
  the tool or what would be written. So a pass speaks for the result, not for the write.
  The reviewer is also told that a criterion it cannot judge is not met, so a criterion
  about the write itself ("the issue is labelled") may well be blocked. Neither was seen:
  the tests here use made-up verdicts. Showing it the writes changes what a model is sent
  and needs a paid check, so it is a task of its own (G.29), to be settled with the owner
  before a tool that writes is allowed on production.
- **A caller can leave the criteria out.** Through the MCP adapter they are the calling
  model's own words, and a run without them writes as before, unreviewed. A model that is
  refused could try again without them. This is the owner's choice above; "Always" would
  have closed it. What stands there are the fixed checks, the limits on writes and the
  owner's approval of tier 2.
- **A reviewer that was talked into a pass lets a write through** that a missing one now
  stops. How often a small model is persuaded is not measured (`2.2.3-reviewer.md`).
- **Nothing on production.** No live check is made while the kill switch is set, and no
  tool there can write. When the first can, the live known-answer calls that
  `3.1.3-first-write-tool.md` asks for should include one with criteria.
- **The PRD** does not say this yet, under FR-42 or FR-48.

What a client is told about the tool is unchanged: the MCP adapter lists no error codes.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
