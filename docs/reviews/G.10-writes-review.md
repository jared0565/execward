# G.10 (the project's own part): review of the code for writes by another model family

Date: 2026-11-29. Task G.10 as split by the project owner that day
(`docs/decisions/G.10-own-review.md`). Threats: a write the owner's rules do not allow,
and the threats around the sandbox that the first two reviews covered.
Status: **filed. Three passes, no critical finding in any. First pass: twelve
findings, all hold, nine fixed, three made conditions on a tool that writes code (no
such tool exists). Second pass, on the fixes: all nine are present; ten more findings,
all hold, six fixed, four recorded. Third pass, on those: all fifteen fixes are
present; seven more findings, all hold, six fixed, one added to a condition. The third
pass's fixes have not been reviewed by the other family.**

This is a review by a model, read and acted on by the model that wrote the code. It is
not the paid review by a person, which is still owed before the first paying client or
any real client data.

## How it was done

- **Reviewer:** GPT-6.2 Astra (OpenAI). The code was written by Claude (Anthropic).
- **Given:** the threat table; the source of the sandbox, the static check, the broker
  and the code tool, as before; and what was built since so that a script can write:
  the check runner (`src/checks`), the approval queue, the held-set lookup, the
  console's request handling, the dependency list, the GitHub connector and the
  repository reader, the container's runner, the six decision records for those parts,
  and the record of the second review. 36 files. Not given: the database stores, the
  audit log, the registry, the release gate, sign-in, the Worker's entry point, the
  tests.
- **Asked for:** any way a write is sent that was not recorded, checked and approved;
  what a script can learn from the dry run or a held set; a write sent twice or after a
  switch; code reaching the default branch or a protected path; a dependency that is
  not on the list; a way out of the test container; a misdirected repository read;
  and whether the second review's fixes are still there.
- First pass: one call, `npx tsx scripts/sandbox-review.ts --cap 5 --writes`. Its reply
  is in `G.10-writes-review.json`, unedited. Cost: $0.95 of the $5 the project owner
  approved for this review. A second pass followed (below).

Each finding was then checked against the code by the author before anything was
changed. That check is the author judging findings about its own work.

## What the reviewer concluded

In its words: it would keep production writes disabled; it would not call any finding
critical on the evidence given; it found no way out of the sandbox, no theft of the
credential, and no way for a model to pass as the owner. It said this was a reading of
source, not a test of what is deployed.

## Findings

| # | Severity given | Finding | Verdict | What was done |
|---|---|---|---|---|
| F1 | High | A held set's 24-hour limit was kept only by the job that closes old items. If that job was late or failed, the set could still be approved and sent | Holds | **Fixed.** The approval itself refuses a set at or past its time. It can still be rejected |
| F2 | High | An approval, a rejection and the expiry job each read an item as open and then stored over it. A rejection could be recorded while an approval was still sending the set | Holds | **Fixed.** Every decision that ends an item is one statement that changes it only if it is still open. Only the request that wins sends anything |
| F3 | High | To see whether an earlier write had been accepted, the ledger took the "accepted" mark and gave it back. For that moment every other reader saw the write as accepted, and the real mark could fail to be set | Holds | **Fixed.** The mark is read and never taken. The store has a new read-only count |
| F4 | High | A file named `__proto__` passed the path rule but was not among the files handed to the checks, while the write itself still carried it | Holds | **Fixed** twice: the path rule refuses the name as any part of a path, and the files are kept in a table with no built-in names |
| F5 | High | The checks run on the branch as it stood. Nothing makes "the branch is still there" a condition of the write, so the branch can move while the checks run and the files land on a base that was not tested | Holds. Record 3.2.1 knew of this for a set waiting on approval; it is also true while the checks run | **Not fixed.** No tool that writes code exists. Made a condition on building one (below) |
| F6 | High | Running a project's checks reads the repository and tells the model pass or fail. That read does not go through the broker, is not counted as data the run read, and is not held to the project's data class | Holds, on the test Worker, the only place a reader is joined up. Production has no gate | **Not fixed.** Made a condition on joining the gate to production (below) |
| F7 | High | Each tool's record and definition were read before the project's checks, which can take minutes, and not again before sending | Holds | **Fixed** for a set whose checks were run: both are read again and the set checked against them again before anything is sent or held. Not changed: between the writes of one set only the owner's switches are asked again |
| F8 | High, medium confidence | A write's arguments were checked as they arrived, then written as JSON, and the JSON was what was kept and sent. A date, for one, is an object when checked and text when written | Holds at the broker. Whether such a value can reach the broker from the sandbox in production was not tested | **Fixed.** The text that is kept is checked again, against the schema and the allowlists, before it is recorded |
| F9 | High | A run whose result was withheld, because it read data above what its project may handle, still had its writes sent, and a refusal could repeat a branch or file name the script chose | Holds | **Fixed.** Such a run's writes are dropped without being asked for, with fixed words |
| F10 | High | The path in GitHub's file read is not marked as a path, so a path allowlist on that tool's record would not be applied to it | Holds as written. No record has a path allowlist today, so no rule in use is got round | **Not fixed.** Marking it changes a production tool's pinned definition. Recorded as owed before any path allowlist is relied on (below) |
| F11 | Medium | A reply from GitHub was read whole before its size was checked, and the size was counted in characters | Holds | **Fixed.** Read a piece at a time, counted in bytes, dropped as soon as it is over. Not changed: the runner's own 5 MB limit on a project's text still counts characters |
| F12 | Medium | The console replaced a project's whole dependency list. A request built on an older list could put back a name taken off in between, with the log showing nothing added | Holds | **Fixed.** The list is written only if it is still the one the change was worked out from. Otherwise nothing changes and the owner is told to reload |

## What is now a condition, not a fix

These three are open on purpose. None is called critical by the reviewer. Each is about
code that cannot run in production today.

1. **Before any tool that writes code is built (F5).** The gate must hand the sender
   the commit it tested, and the tool must write only if the branch is still at that
   commit (or still absent, for a new branch). If it is not, nothing is written and the
   checks are run again.
2. **Before the code-write gate is joined to production (F6).** A repository read made
   for the checks must be allowed for that project, caller and repository first; must
   count as data the run read, at the repository's class; and must not be made at all
   for a run whose project may not handle that class.
3. **Before a path allowlist is relied on for GitHub's file read (F10).** The path
   argument must be marked as a path and the definition pinned again.

4. **Before the test runner is used on a repository above public, or its pass is
   relied on for a dependency (second pass F4, third pass F5).** Packages are worked
   out and fetched in one step, with no project code, and checked against what was
   approved. The tests then run in a fresh container with no network at all and the
   packages read-only.

Tier-1 tools that do not write code (an issue, a label) do not touch any of the four.

Open and not a condition: 2-F5, 2-F6 and 2-F7 from the second pass, and the unfixed
half of 3-F1 from the third, each recorded in its row.

## The second pass

One more call the same day, `npx tsx scripts/sandbox-review.ts --cap 4 --writes
--recheck`, given everything the first was, this record as it then stood, and the
database stores. Its reply is in `G.10-writes-recheck.json`, unedited. Cost: $1.01.
**The first two passes together: $1.96 of the $5 approved.**

**On the first pass's fixes:** it found each of the nine present. It called F2, F3, F4,
F7, F8, F9 and F11 closed for what was reported, and F1 and F12 present but narrower
than they sound (its F5 and F6 below). It could not check that the piece-at-a-time
reader behind F11 counts bytes, because that file was not given; the tests do.

It again said it would keep writes off, and again called nothing critical.

| # | Severity given | Finding | Verdict | What was done |
|---|---|---|---|---|
| 2-F1 | High | The project's dependency list is read before the checks, which can take minutes, and not again. A name taken off the list in that time was still let through | Holds | **Fixed.** A set that adds a dependency has its dependencies asked about again after the checks |
| 2-F2 | High | The owner's switches are asked, then the ledger, which waits on the database, then the write is sent. A switch thrown during that wait did not stop the write | Holds | **Fixed.** The switches are asked again after the ledger answers. If one is off, the ledger is told the write was not sent, so the same write can be asked for again later |
| 2-F3 | High | For a security item, the pause was ended, or a tool unblocked, before the item was closed, so a request that lost the closing had already changed the switches. "Keep paused" stored over the item without looking. And ending one security item ended the project's pause while another was still open | Holds. **This is code that runs in production today** | **Fixed.** The switches are changed only by the request that closed the item. "Keep paused" is stored only if the item is still open. A pause stays while another security item for the same project is open. If a switch cannot be changed after the item is closed, the project stays paused and the owner is told |
| 2-F4 | High | The test container can read the npm registry all through the run, not only during the install: any package, any address under the registry, five headers the container sets, no count of requests | Holds. Record 3.2.1 knew the registry stays readable; this is wider than it said | **Not fixed.** The runner is on the test Worker only. Added to the conditions: before the runner is used on a repository above public, the install and the tests are separated, with the tests fully offline |
| 2-F5 | Medium | The time limit is checked, and then the item is closed, in two steps. A request checked just before the limit can close the item just after it | Holds. The gap is one database call | **Not fixed.** Recorded: the limit is kept at the moment the request is checked |
| 2-F6 | Medium | The dependency list's check guards the server's own read. A second console page showing an older list can still put a name back; it is now logged as an addition. And an addition is logged before the write, so the log can show one that did not happen | Holds | **Not fixed.** Recorded. The owner is the only user of the page. Closing it means the page sending back the list it showed |
| 2-F7 | Medium | A script is hashed and checked by the host before the run is counted against any limit, so refused requests cost the host work no quota covers | Holds. **Production code.** Only the signed-in owner's own tools can reach it | **Not fixed.** Recorded for the paid review |
| 2-F8 | Medium | A held set was sent after approval even if the approval could not be written to the audit log | Holds | **Fixed.** The approval is written first. If it cannot be, nothing is sent and the approval is used up. A rejection still works without the log |
| 2-F9 | Medium | The "accepted" mark lasted a day from when it was set, so it outlived the "sent" record it belonged to. A later sending of the same write could be read as accepted | Holds | **Fixed.** The mark lapses at the same moment as its "sent" record |
| 2-F10 | Medium | In the sandbox, a failed assertion was recorded only after its message was turned into text, which runs the script's code; a call made from there still went out. And nothing looked for a failed assertion after the last thing written out | Holds. **Production code** | **Fixed.** The failure is recorded before any of the script's code runs, and looked for once more at the end |

## The third pass

The owner chose "One more pass (Recommended)" on 2026-11-29, capped at $2. One call,
`npx tsx scripts/sandbox-review.ts --cap 2 --writes --recheck --out
docs/reviews/G.10-writes-recheck-2.json`, given this record with the second pass in
it. Its reply is in that file, unedited. Cost: $0.99. **All three passes: $2.95.**

**On the earlier fixes:** it found all fifteen present. It again said it would keep
writes off, and again called nothing critical.

| # | Severity given | Finding | Verdict | What was done |
|---|---|---|---|---|
| 3-F1 | High | A project's pause is one switch shared by the owner and every security item. Closing a security item ended a pause the owner had set by hand before it. And an item is raised by pausing first and storing second, so a closing request can miss an item that is being raised | Holds. **Production code** | **Fixed** for the owner's own pause: an item raised on a project that was already paused by hand is marked, and closing it leaves the project paused. **Not fixed:** the moment between pausing and storing. Closing it needs each pause to carry its own reason; recorded |
| 3-F2 | High | The hash an approval is bound to left out the server and tool names the owner is shown and the policy the write was checked under. A stored set changed in those would still match its approval | Holds. Needs someone able to change the stored queue, which a script cannot | **Fixed.** All three are in the hash, and a write naming a server or tool other than the one at its path is refused |
| 3-F3 | High | A refusal for an address or path off the allowlist named the field it was found in. Where a tool lets the script choose field names, that name reached a reply whose content was being withheld | Holds. No production tool has such a schema | **Fixed.** The refusal no longer names the field |
| 3-F4 | Medium | A withheld error still carried its line number, which comes from the script's own error and so is the script's to choose | Holds. **Production code** | **Fixed.** A withheld error has no line |
| 3-F5 | High | The test container: the install's limits end when the install does. The project's own test and lint commands then run with npm and the registry open, so a pass does not show which packages were tested | Holds. Wider again than 2-F4 | **Not fixed.** Condition 4 below now says so: the packages are fetched and fixed before any project code runs, and the tests get them read-only |
| 3-F6 | Medium | The 256 KB limit on a set was applied only when the script had ended, so the host held and hashed an oversized set first | Holds | **Fixed.** The limit is kept as each write is recorded; the write that takes the set over ends the run |
| 3-F7 | Medium | If the code that sends an approved set threw an error, the queue recorded "nothing was written", though it could not know | Holds. No such code is joined up in production | **Fixed.** It is recorded as stopped at the first write, which reads as "may or may not have been made" |

## What the reviewer checked and found sound

The sandbox is still loaded with no network, no settings and a CPU limit. A refused
call cannot be hidden by the script catching it. The hash of a set covers the order,
the tools, the tiers, the definitions and the arguments, and an approval is checked
against it. The held-set lookup needs the same user and project and gives counts, not
arguments. The repository reader stays on GitHub's API, uses GET, refuses redirects and
reads by commit. File names with brackets are passed as data, not put into a command.
The second review's fixes F1, F2, F3, F5, F6, F7, F10 and F11 are still present where
this code touches them.

## Evidence

- `test/review-findings-writes.test.ts`: 30 tests, 21 for the first pass and 9 for the
  second. In `test/d1-stores.test.ts`, run against a local copy of the database: one
  each for F2, F3 and F12. In `test/dependency-list.test.ts`: one for F12. In
  `test/executor-dynamic-worker.test.ts`, run in the local Workers runtime: one for
  2-F10.
- **Second pass, shown to fail without the fixes:** with the fixes for 2-F1, 2-F2,
  2-F8, 2-F9 and the shared-pause part of 2-F3 each switched off, exactly their five
  tests failed. Not shown that way: that a request which lost the closing changes no
  switch (2-F3), the "not sent after all" record (2-F2's second half), and 2-F10; those
  are by reading the code. Nothing tests the second look for a failed assertion at the
  end of a run (2-F10): no script was found that reaches it.
- One existing test held the old order in place (the pause ended before the item was
  closed). It was changed, on purpose.
- **Third pass:** 7 more tests in `test/review-findings-writes.test.ts` (37 in all),
  and two existing tests changed to hold the new behaviour (3-F4 in
  `test/output-hygiene.test.ts`, 3-F7 in `test/approval.test.ts`). **Shown to fail
  without the fixes:** with the third pass's changes to `src` taken out, 8 tests
  failed, at least one for each of the six fixes. Five more existing tests held the
  old wording of an allowlist refusal and were changed, on purpose.
- **Shown to fail without the fixes:** with the fixes taken out of `src` and the tests
  left in, 14 of the 21 failed. The 7 that passed are the ones that check what must
  still work (a set approved in time is sent, an unchanged tool is written to, a plain
  value is recorded, a small reply is read, and so on). The database tests were not
  run that way: without the fixes the store has no such operation to call.

## Limits

- **One model read the source three times.** It did not run anything. It was not given
  the audit log, sign-in or the tests, and the database stores only from the second
  pass on.
- **The third pass's six fixes were not reviewed again.** Every pass found something
  new: twelve findings, then ten, then seven. None was critical. Nothing says a fourth
  would find nothing.
- A change to the set hash (3-F2) makes the hash of any set already held differ from
  the one stored with it, so such a set could not be approved and would have to be
  asked for again. None exists: writes have never been on.
- **No real write tool exists**, so nothing here was reviewed against what GitHub does
  with a write.
- F8 was fixed at the broker without finding out whether the sandbox can hand the
  broker such a value in production.
- The author judged every finding and wrote every fix.
