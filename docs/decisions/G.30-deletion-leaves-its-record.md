# Task G.30: a deletion says that it starts, and a later one leaves that record alone

**Status: built on 2026-12-22. `npm run project:erase` has not been run on production, and
nothing here was run on Cloudflare or bills.**

## Why

A client can ask for the records of work done for them to be deleted
(`docs/governance/client-transparency-notice.md`). The command that does it writes an
audit log entry, so that it can be shown later what was deleted, when and why. Task G.25
saw that the entry was written last, and left it undecided. Reading it again showed a
second fault, which nobody had named.

| What happened | What the log said before | What it says now |
|---|---|---|
| The deletion was cut off after the text was gone | Nothing. Run again, the command found nothing to delete and wrote nothing | That it started, why, and how much it found |
| The same project was deleted a second time | The first deletion's reason and counts were wiped, and the command said "DELETED" | Both deletions, each with its reason. With nothing new to delete, the command says so and writes nothing |
| The log could not be written | The records were deleted all the same | Nothing is deleted, and the command says so |

The second came from the entry being filed under the project it is about: a deletion
removes the text of every entry of that project, so it took the earlier deletion's too.

No harm is known: no run of the command on production is on record.

## What it does

- **Two entries.** `project_logs_deletion_started` before anything is removed, with the
  reason, who, and how many log entries and queue items were found. `project_logs_deleted`
  after, as before, with how many went. A start with no end after it was cut off.
- **Those two kinds keep their text** when a project's records are deleted
  (`DELETION_KINDS`, `src/audit/log.ts`).
- **A mistyped name still leaves nothing behind.** What there is to delete is counted
  first; if that is nothing, nothing is written.

## Choices

- **Built without asking the project owner first.** It costs nothing, changes no rule of
  theirs and can be undone. They decide at the merge.
- **A cut-off deletion is not carried on by itself.** Running the command again deletes
  whatever is left. If nothing is, the start stays in the log without an end; what it
  found is written in it.

## What was checked

Locally, on a database in memory and on SQLite with this repository's own migrations.

- **Tests first**: four failed on the old code, for the faults above.
- **Each part of the change was then undone by itself**, nine in all. Eight were noticed.
  The ninth, a project whose log text has aged out while a closed queue item is still
  there, had no test; it has one now, and it fails without that part.

## Limits

- **The reason's text goes after 7 days**, like any other text in the log. After that the
  outline still shows that a deletion started and was done, and when, for 90 days. Who
  asked is then no longer in the log: the email that asked is the lasting proof.
- **The reason is free text that a later deletion now leaves in place** for those 7 days.
  It should say who asked and when, and nothing about the client's work. The notice's
  notes for the owner say so.
- `deleteProjectLogs` in `src/audit/log.ts` still writes one entry, last. Only tests use
  it.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
