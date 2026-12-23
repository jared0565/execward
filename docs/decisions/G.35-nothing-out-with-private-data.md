# Task G.35: a run that asks for sensitive data sends nothing out

**Status: built and tested on 2026-12-23. It is no way out on production today: read that day,
none of the 15 tools in its policy table sends data out, and 8 are sensitive.**

The data-flow rule (FR-29, `1.3.5-data-flow-rule.md`) keeps what a run reads from a sensitive
tool from leaving through a tool that sends data out. The first tool that writes, which puts a
label on a GitHub issue, sends data out: anyone who can see the repository can see the label.
So the rule was read again before that tool is allowed. It was open on two sides.

## What was wrong

Both were shown on the code as it was, in memory, with made-up tools.

**1. A sensitive read that failed did not count.** The script was told only that it failed, and
the status code. That is still an answer: 404 says that a private file is not there. The next
call could write it into a public place. The same went for an answer the broker turned away
as too large or badly formed. aramid's model review had raised that half (`ef7e6be88484`); it
was left open as small, while no tool sends data out.

**2. A write could be asked for first.** The rule stopped a write after a sensitive read and let
the other order through, which is right for a call that has already gone. But a write goes out
only after the script has ended, and only if it ended well. So a script could ask for a write,
read something sensitive, and then finish or fail by what it had read. Whether the label turned
up told one thing about private data, in each run.

## What changes

In `src/broker/broker.ts`:

- **A sensitive tool counts from the moment it is asked**, whatever it answers and also while the
  answer is on its way. A call turned back before it reached the tool does not count.
- **Once a write that can send data out has been asked for, no sensitive tool is asked** in that
  run. The question is not sent, so there is nothing to tell.
- **The rule is asked once more after a write's last wait**, just before the write is kept.
- A destination the owner has listed for a tool is let through as before. None is listed.

Each is refused as `policy_denied`, as the rule always was: the run ends, nothing it asked for
is written, and the project is closed until the owner acts.

What a client is told when a tool that writes is listed now says so, and also says what the
reviewer blocks (task G.29). **No client is told this today:** while no such tool is listed, the
description of the `code` tool is the same, word for word.

## What was checked

- Tests first (`test/nothing-out-with-private-data.test.ts`, 15 cases): 11 failed on the code
  as it was, one of them for its wording only.
- One earlier test said the opposite, that a failed read does not count. It is changed, and so
  is the line of `1.3.5-data-flow-rule.md` it came from.
- Each part was undone by itself, 13 in all, and a test noticed every time.
- A small model of another family looked at this change and the two before it, for $0.0133. It
  found nothing in this one (`docs/reviews/G.35-boundary-changes-review.md`). It is a first
  pass, and finds little.

## Limits

1. **The rule is about one run.** A calling model that was handed something sensitive by one run
   can still choose what the next run writes.
2. **A tool must be marked rightly.** The rule knows a sensitive tool, and one that sends data
   out, by its policy record only.
3. **A script that asks in the wrong order by mistake closes its project**, as one that breaks the
   rule on purpose does. "Add the label, then read the issue to check" is such a script, as
   `get_issue` is sensitive. To refuse only that call, and let the run go on, would leak nothing
   either, since the tool is never asked. That is milder and is the owner's to choose, before
   the first tool that writes is allowed.
4. **A client is told which tools the rule is about only once it can break it.** Since later the
   same day `describe` marks a sensitive tool (`sensitive: true`) and one that sends data out
   (`sendsDataOut: true`), but only in a run that could call a tool of the second kind. No run
   can today, so its answers are what they were (`test/describe-says-what-leaves.test.ts`). A
   script that never asks `describe` learns of the rule by breaking it. What the marks mean is
   told only once a tool that writes is listed. A tool that reads and sends data out would
   bring the marks without that text; whoever lists the first one must add it. The same small
   model looked at the marks before they were merged, for $0.0030, and found nothing
   (`docs/reviews/3.1.3-describe-marks-review.json`).
5. **A listed destination need not be where the data goes** (finding F4 of
   `docs/reviews/3.1.3-wiring-review.md`). The exception for listed destinations now works in
   both orders and has the same hole in both. It cannot be reached while every list is empty.
6. **A failed sensitive read is still not tagged with the tool's data class.** It counts for this
   rule only.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
