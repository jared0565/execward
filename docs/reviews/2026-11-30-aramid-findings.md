# Two findings from aramid's scheduled review, checked on 2026-11-30

aramid's scheduled review is a model reading commits. It wrote these two findings. The
project owner asked on 2026-11-30 for both to be checked against the code and for what
is real to be fixed. Closing a finding in aramid's ledger is the project owner's to
decide. On 2026-12-20 the owner decided: the first is closed, the second stays open.
See "In aramid's ledger" at the end.

A third finding from the same review, on the label tool (`39299590f99b`), was real and
is recorded in `docs/decisions/3.1.3-first-write-tool.md`, "Corrected on 2026-11-30".

## 1. `f60d785cf1e1`: list tools that return free text are classed as metadata

**What it says.** The policy for `list_issues`, `list_pull_requests`, `list_releases`
and `list_commits` treats them as returning names, numbers, states and titles. GitHub's
replies also hold issue bodies, descriptions, release notes and whole commit messages.
If the connector passes those on, free text is classed as internal and does not stop a
later outbound call. It asks for the tools to be marked sensitive, or for the connector
to hand over a checked, metadata-only copy.

**What was found: already answered in the code.** The finding was written from the
tool list (`src/tools/github-inventory.ts`) alone and says itself that "the connector is
still pending". The connector exists and does the second thing the finding asks for:

- A reply is never passed on. A copy is built that holds only the fields named for that
  tool (`SHAPES` in `src/connectors/github.ts`).
- Every string in it is cut to its first line and 200 characters.
- A tool that is not marked sensitive and has no list of fields is refused.
- A test holds the two lists together: every tool the policy calls metadata has a list
  of fields, and no other does (`test/github-connector.test.ts`).

**What was changed.** The comment in the tool list now says where the rule is kept.

**What is left, and accepted.** A title is still text another person wrote: one line of
up to 200 characters. A run can read one and then make an outbound call. The only
outbound tool is the label tool, which now takes a label from a fixed list, so there is
nowhere for that text to go. A future outbound tool that carries text must be weighed
against this.

## 2. `0a0a21da547f`: a project is checked to exist, not to be the caller's

**What it says.** The project's name comes from the calling model. Any signed-in caller
can name any project on record. A model following planted text can also move between
projects for a fresh retry limit, pause state and spend cap in each, with no limit
across them.

**First half: not a fault today, a condition for later.** Only the project owner can
sign in: any other caller is refused with `sign_in_required` before a project is looked
at (`mcpResponse` in `src/mcp/production.ts`). The owner owns every project. The day a
second person can sign in, a project must be tied to who may use it. That is now a
condition on the multi-tenant decision (task 4.1.5). Decided on 2026-12-22: each customer
gets a copy of their own, and the condition holds for each copy
(`docs/decisions/4.1.5-one-copy-per-customer.md`).

**Second half: real, and fixed.** A security failure closed one project to the caller.
The model could then name another project and try again there. On the project owner's
choice ("Close all projects (Recommended)", 2026-11-30):

- A run that is let in and then ends on a security failure closes **every project** to
  that caller (`callerAttemptGates`, `withCallerClosure` in
  `src/code-tool/stored-attempts.ts`).
- Both closures hang on the one item in the owner's queue. Dealing with it reopens
  every project together. The owner is told once, however many projects are tried.
- A run refused because every project is closed does not close the project it named,
  and raises nothing more.
- It does not lapse by being left alone while the owner's item is open. If nobody
  could be told, it lapses after thirty minutes with no attempt, so it cannot stay
  closed for ever.

**What counts as a security failure** is the list in `src/contracts/errors.ts`: a
policy refusal, a failed static check, a changed tool definition, a limit reached
(`quota_exceeded`), the circuit breaker, and a suspected injection. **So reaching a
tool's daily limit in one project now stops the caller's work in all of them** until
the owner deals with it. A project closed by the ordinary retry limit, where the model
made mistakes it could fix, does not close the others.

**What is left.**

- The pause of a project is still per project. Only the caller's closure is wide.
- Quotas and spend caps are still counted per project. A model that stays inside each
  project's limits and trips nothing can still use every project's allowance.
- Another caller is not affected. Today there is one.
- Not seen on production. It is covered by local tests, with each part of the rule
  shown to fail a test when taken out.

## In aramid's ledger, 2026-12-20

The project owner was asked what to do with the two findings in the ledger: close the
first and keep the second open (recommended), close both, or leave both open. The
answer, in the owner's words: "If this belong to us here in this repo then do option 1,
otherwise leave a message for Aramid Agent in the channel for it to fix."

Both findings are about this repository's own code: the ledger names
`src/tools/github-inventory.ts` for the first and `src/mcp/production.ts` for the
second. So the first option was carried out, and nothing was sent to aramid.

- **`f60d785cf1e1`: closed, as answered in the code.** Recorded in the ledger with
  `aramid override` and the reason: the connector hands over only named fields, each
  cut to one line of 200 characters, and a test holds the two lists together. Before
  closing it the rule was read again in `src/connectors/github.ts` and
  `test/github-connector.test.ts` was run: 25 tests passed. The risk left and accepted
  is the one in section 1: a title is still one line of text another person wrote.
- **`0a0a21da547f`: left open,** as a reminder of what section 2 leaves to do. A
  project is not tied to a person, which matters on the day a second person can sign
  in. Quotas and spend caps are counted for each project and not across them.

After it the ledger had 186 open findings and one overridden.
