# Task G.10: the security review, split in two

Date: 2026-11-29. Requirements: Gate 1; risk: sandbox escape; flag 8. Builds on the
reviews of tasks 1.9.7 and 2.3.3. Status: **decided by the project owner. The
project's own part is filed (`docs/reviews/G.10-writes-review.md`). The paid part is
not commissioned.**

## Why

Task G.10 asked for a paid review by a person, filed with no open critical finding,
"before any tier-1 write or real client data". On 2026-11-26 the owner decided to buy
that review before the first paying client, and not sooner. That left every write
waiting on a purchase that is months away, including writes to the owner's own
projects, where the only data at risk is the owner's.

On 2026-11-29 the owner asked whether the project could make its own reviewer instead,
and was told what such a review is and is not:

- It is a model of another family reading the code its author may have misjudged. It
  has found real faults twice before (nine in task 1.9.7, eleven in task 2.3.3).
- It is not independent in the way a hired person is. The same author decides which
  findings hold and writes the fixes. It reads source and runs nothing. It cannot be
  held to account, and a client or an insurer will not take it as a review.

## What the owner decided

By option question, "Split the gate (Recommended)":

1. **The project's own review.** A model of another family reviews the code for
   writes. If it is filed with no open critical finding, **tier-1 writes may be turned
   on for the owner's own projects only.**
2. **The paid review by a person stays as it was** for everything else: it is required
   before the first paying client and before any real client data. Nothing here opens
   the client-data gate (task G.7).
3. The first run was capped at **$5 of model calls**.

## What "may be turned on" does not mean

- It is not turned on. Doing so is task 3.1.3, which changes what the calling model is
  told and is a separate step with the owner.
- No tool that writes exists on production's tool list, and the GitHub credential
  cannot write. A real write tool needs the owner to give the GitHub App that right.
- It does not cover a tool that writes code. The review left three conditions on that
  (its findings F5, F6 and F10), written in the review record.
- "The owner's own projects" means projects whose data is the owner's alone. A project
  holding a client's data is not one, whoever runs it.

## How the split is kept

- `TASKS.md`: task G.10 is the paid review, unchanged in what it asks, and no longer
  stands in front of tier-1 writes to the owner's own projects. Task G.14 is the
  project's own review. Task 3.1.3 depends on G.14, and its row says whose projects.
- Each later change to the code for writes that matters to security is reviewed the
  same way before it is relied on, with a cap the owner has agreed. A review is of the
  code as it stood that day.

## Limits

- A model's review can miss what a person would find, and the reverse. Two model
  reviews before this one each found faults the one before had not.
- The fixes are checked by tests the author wrote. The review record says which tests
  were shown to fail without their fix.
