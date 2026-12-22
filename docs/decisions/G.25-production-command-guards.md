# Task G.25: the commands that change production's database accept only what they understand

**Status: built on 2026-12-22. Nothing was run on production or on Cloudflare, and nothing
that bills.**

## Why

aramid's mutation check makes one small change to the code at a time and sees whether a
test fails. On 2026-12-22, 191 of its findings were open: changes no test noticed. Sixteen
were in `scripts/erase-project.ts`, the command that deletes a project's records for good.
Its `--yes` could be taken out and every test still passed. They were read under task G.12.

## What was found

Reading the command showed faults that aramid did not name. The command looked each option
up by its word and passed over everything else, and it works on production when no database
is named. So:

| What was typed | What it did |
|---|---|
| `--database=execward-test` | Deleted from **production** |
| `--databse execward-test`, misspelt | Deleted from **production** |
| `--database` with nothing after it | Deleted from **production** |
| `--reason --yes` | Took `--yes` as the reason and as the go-ahead |
| A rehearsal with `--database execward-test` and no `--yes` | Printed a "To go ahead" command without the database, which would have deleted from **production** |

`npm run setup:github` read its options the same way. It adds records and deletes none.

No harm is known. The deletion had not been run on production when its record was written
(`docs/decisions/1.4.4-retention.md`), and no run of it is on record since. The runs of
`setup:github` on record used the form that works.

## What changed

- **Options are read strictly** (`scripts/command-options.ts`). An option that is not
  known, one with no value, one given twice, and a word that belongs to no option all stop
  the command before it reaches any database. It says why, says "Nothing was changed", and
  exits 2. `--database=NAME` now works.
- **The printed command names the database**, also when it is production's.
- **What the deletion does is in a file of its own** (`scripts/erase-command.ts`), which
  takes the database as an argument, so it can be tested. `scripts/erase-project.ts` only
  joins the two. The way to the database is shared with `setup:github`
  (`scripts/d1-command.ts`).
- **Two limits in the broker have the tests they lacked.** The code was right and is
  unchanged. A stored write is refused when any of its targets is not a name, not only the
  first; it may have exactly as many targets as the limit; and a run's writes may take
  exactly the bytes the limit gives.

## Choices

- **The emergency stop is left as it was.** It reads its options in the old way, so a
  misspelt `--database` stops production. That is the safe mistake, and an emergency stop
  that is refused for a misspelt word is not.
- **The other commands are left alone.** `repo:setup`, `audit:export` and `restore:drill`
  read options in the old way too. None deletes anything from production.
- **The findings that do not matter get no test**: the size of a buffer, and changes that
  make no difference to what the code does. They stay open in aramid's ledger.

## What was checked

- **No test can reach production.** Wrangler signs in with a file in the home folder, so
  taking keys out of the environment is not enough. The commands are started in a temporary
  folder with a stand-in where they look for Wrangler, with no home folder, a made-up token
  and an address where nothing listens in place of Cloudflare's.
- **Test first.** Three of the six cases that start the commands failed on the old code,
  each on the name `execward`. The other three are controls, and passed.
- **The deletion is run for real** on a local database with this repository's migrations and
  two projects in it: one project's text and closed items go, the other's stay.
- **Each guard was then taken out by itself**, 14 in all, three of them in the broker. At
  least one test failed each time, and the files were put back as they were.

## Seen, and not changed

The deletion removes first and writes its audit log entry last. If it is cut off between
the two, the records are gone and no entry says so, and running it again finds nothing to
delete and writes none. It is one step in a command run by hand, so whoever runs it sees it
fail. Writing the entry first would need a second one for the outcome. Not decided.

**Changed later the same day** (task G.30, `docs/decisions/G.30-deletion-leaves-its-record.md`): the deletion now writes one entry
before it removes anything and one after.

## On Cloudflare

Nothing here touches the sandbox or what it loads, so this change makes no run due.
