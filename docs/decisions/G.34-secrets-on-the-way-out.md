# Task G.34: secrets on the way out

**Status: fixed on 2026-12-23. Nothing was run that bills. Whether the first gap ever let a
secret through is not known: see "What could have got through".**

Two gaps in the last check before anything leaves a run, both found while preparing task
G.29 (showing the reviewer the writes a run asks for).

## What was wrong

**1. A secret at the start of a line was not seen.** ExecWard searches for the shapes of
ten well-known credentials. Each shape had to start at the start of a word. But the text
that is searched is often in a written form: in JSON, a line break is written `\n`. The
`n` of that code stood right before the secret, and the two were taken for one word.

So the gate would have let through a result that held a token at the start of a line. This
was live in production, in three places that share the shapes:

| Where | What was missed |
|---|---|
| The release gate, on a script's result and log lines | A secret after a line break, a tab or a control character in a result; after a terminal's code for a colour in either |
| The check of a script before it runs | The same, inside a text written in the script |
| The audit log's removal of secrets | The same, in text kept in a written form, such as a script's source |

A secret after `%20` or `%3D` in an address was missed for the same reason.

**2. The writes a script asked for were not searched at all.** The gate looked at what goes
back to the caller. A write goes further: to the tool, and before that to the owner's queue.
No tool in production can write yet, so this one was never live.

## What could have got through

Read on production on 2026-12-23. Both projects there are at class `internal`. So the tools
that return files, issue text and comments, which are `confidential`, are not open to
them. What a run could have handed back with a secret at the start of a line is the text of
commit messages, release notes and the lists of issues and pull requests, from what the
stored GitHub credential can read, and only to the project owner's own session.

59 finished runs are on record, from 2026-11-24 to 2026-11-30. What was handed to a caller
is not kept, so it cannot be searched now. The audit log was asked how many entries hold the
start of any of the shapes: none of the 228 that still have their text, of 709. Only counts
were read, and the same question put to made-up secrets found every one.

## What changes

- **The shapes** (`src/static-check/check.ts`): a secret may start after such a code as
  well: `\n` and its kind, `\u000a`, `\x0a`, `%20`, `[32m`. A letter or digit that is part of a word
  still makes it another word.
- **The gate** (`src/code-tool/release-gate.ts`): it is given the arguments of every write
  that could still go out. If one holds what looks like a secret, the whole set is dropped,
  the result is withheld, and the reply says which kind of secret it was, never the secret.
  The set goes neither to the tool, nor to the reviewer, nor to the owner.
- It is refused as `policy_denied`, as a secret in a result is: that counts as a security
  failure and closes the project until the owner acts.

## What was checked

- Tests (`test/secrets-on-the-way-out.test.ts`, 51 cases): 36 of them fail on the code
  as it was. Every shape is tried in fourteen places, in a result, a log line and the audit log.
- Each part was undone by itself, 20 in all, and a test noticed every time.
- The search takes 28 ms at most on a text of 1 MB made to be slow. A result is 32 KB at most.

## Limits

1. **Only known shapes are found.** A password, or a key of a kind not on the list, is not.
2. **A secret that is cut up or encoded is not found**, in base64 for example.
3. **The arguments of a tool that only reads are not searched.** They go to the tool's own
   service. A tool marked as sending data out has its own rules (FR-29).
4. **What the caller writes for the reviewer was not searched**: the request and the criteria
   of a call went to the reviewer's provider as they came. Closed on 2026-12-23 with task G.29.
5. A write that only looks as if it holds a secret now closes the project too, as a result
   that does already did.
6. A code such as `&#10;` before a secret was never a gap: it ends in a sign, not a letter.
