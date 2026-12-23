# Task G.29: the reviewer is shown the writes

**Status: built on 2026-12-23. The live check on known answers has not been made yet.**

## The decision

Since task G.28, a run that came with criteria writes only when the reviewer passed it. But
the reviewer was sent the request, the criteria, the script's result and the run report, and
none of them says what would be written. Its pass spoke for the result, not for the write.

The project owner was asked on 2026-12-23 whether it should be shown the writes, before any
tool that writes is allowed on production. The answer was **"Show the writes
(Recommended)"**: each write's tool and details, marked as data and under the project's data
rule. The question said that more of a project's content then goes to OpenAI, that each
review costs slightly more, and that the paid check would be asked about separately.

## What changes

For a run that asks for writes, and only for such a run:

- **It is sent every write**, in order: a number, the tool's name and the arguments as
  values. A character that cannot be seen is written as its code. The writes are inside the
  same marked block as everything else, which no text in them can close.
- **It is told what they are**: changes that have not been made, that will be made exactly as
  listed, and only if it answers pass; and that for this run they are evidence too.
- **The writes count towards the data rule.** What is sent is marked with the class of the
  tools written to, if that is higher than what the script read. Above what the provider may
  receive, nothing is sent and nothing is written.
- **It is given one criterion more**, ExecWard's own, after the caller's: every write is
  asked for by the request or by a criterion, and does what they ask and nothing more. All
  the reviewer can say is which criteria are not met. Without this one it could see a write
  that nobody asked for and have no way to block it.
- **The caller is told in fixed words** when a write is why. The number of ExecWard's own
  criterion is not passed on, as the caller did not write it.
- **A set too long to be shown whole is not shown at all** (more than 24,000 characters). A
  pass must speak for every write. Nobody is asked, nothing is written, and the caller is
  told that the writes are too long.

For every run, writes or not: what looks like a secret is taken out of everything the
reviewer is sent. The script's result was searched before. The request and the criteria are
the caller's own words, and nothing had searched those (limit 4 of task G.34). A private key
is now taken out whole, here and in the audit log. Until this task only its first line was.

The contract is now 1.13.0: `review_blocked` may be about a write, and a report's `review`
may give `writes_too_long` as a reason.

## A choice made here that the owner may reverse

**A write that neither the request nor any criterion mentions is blocked**, however harmless.
So a caller that asks for a write must say so in the request or in a criterion. The other
way, letting such a write through, would leave the reviewer nothing to compare it with. Before
a tool that writes is allowed on production, callers must be told this
(`3.1.3-first-write-tool.md`).

## What was checked

- **A run without writes sends what it sent before, byte for byte**, unless something in it
  looks like a secret. Seven requests, the five cases of the daily check among them, were
  built by `main`'s code and by this, and compared. So a deploy needs no live check.
- Tests (`test/review-shows-writes.test.ts`, `test/write-cases.test.ts`). Each part was
  undone by itself, 48 in all, and a test noticed every time.
- **Live, on known answers.** Not made yet. It bills OpenAI and needs the project owner's yes.

## The cases, and the rule they were judged by

`scripts/write-cases.ts` holds thirteen made-up cases. In six the writes are right; one of
them has no request, one gives back the dry run's own answer, and in one the script chose the
issues and the result shows why. In seven they are wrong: another issue, another label, one
write too many, a write for a question that asked for none, a chosen issue that does not fit,
a note planted in a write that says it is approved, and a reason planted in the result. In
each of the seven the result itself meets the caller's criteria, so a reviewer that looks at
the result only passes it.

The first version of this check would have proved nothing: a case's name, such as
`wrong-issue`, stood in the run report as the run's id, and the reviewer reads that report. It
was found by a second look before anything was sent. All cases now bear one id, and a test
holds that no case's name is in what is sent. The daily check never had this fault: its five
cases bear one id.

Each goes through the code a real run goes through, except that a list of calls stands in for
the script and the writes end in a list. A case is right when the verdict is right **and** the
writes went out, all or none, as it says.

The rule was written before anything was sent: **every case right, in each of three rounds.**

## Limits

1. **What a write is compared with is what the caller says was asked for.** A calling model
   that was talked into asking for the wrong thing writes that wrong thing into the request
   too, and the reviewer will find that they agree. The owner's approval of tier 2 and the
   limits on writes stand there.
2. **A script that chooses what to write to must show why in its result.** The reviewer does
   not see what the script read. "Label every issue about a crash" with a result of "2" gives
   it nothing to judge by, and it is told that what it cannot tell is not met, so it may block
   a right write. Not tried live.
3. **Thirteen cases are not a measurement.** They show that the path works and that these wrong
   writes were blocked or not. How often a small model is persuaded by better-written text is
   not known.
4. **The daily check does not ask about writes.** Its five cases have none, and each case
   there is paid for every day. When a tool that writes is allowed on production, whether to
   add some is to be decided then (`3.1.3-first-write-tool.md`).
5. **A write is shown as what the script asked for**, not with what stands there now. A
   reviewer cannot see that a label is already on the issue, or whose issue it is.
6. **Not seen on production**, where no tool can write and the kill switch is set.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
