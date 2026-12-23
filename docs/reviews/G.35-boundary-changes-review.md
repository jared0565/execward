# G.34, G.29 and G.35: a first look by another model family

Date: 2026-12-23. Status: **filed. One finding, medium. It is a limit already on record. No
code was changed for it. It adds one step before the first tool that writes.**

This is a review by a small model, read and acted on by the model that wrote the code. It is a
first pass only: when measured, the same model found 2 of the 20 faults a large one had found
(`docs/decisions/4.2.9-review-cost.md`). Finding little here says little.

## How it was done

- **Reviewer:** `gpt-6-luna` (OpenAI). The code was written by Claude (Anthropic).
- **Given:** what changed since `5b21f32`: three tasks, 20 files, and the place of 5 scanner
  findings. That is G.34 (secrets on the way out) and G.29 (the reviewer is shown the writes),
  both live, and G.35 (nothing goes out with private data), not merged then.
- One call, `npx tsx scripts/sandbox-review.ts --cap 0.03 --model gpt-6-luna --since 5b21f32
  --hints <file> --out docs/reviews/G.35-boundary-changes-review.json`. Its reply is in that
  file, unedited. Cost: $0.0133, approved beforehand (`docs/governance/spend-log.md`).

## The finding

| # | Severity given | Finding | Verdict | What was done |
|---|---|---|---|---|
| F1 | Medium | Text from an attacker, in what a tool returned, can stand in the result the reviewer reads. If it talks the reviewer into a pass, a wrong write is made. Nothing else stops the write | Holds in part. It is limit 6 of `G.29-reviewer-sees-the-writes.md`. The last sentence is wrong: a pass permits nothing. The policy record, the project's grant, the places it may write to, the limits on writes and the secret search come before it, and a run with no criteria is not reviewed at all. The one tool built so far can only add one of ten labels, in one repository | More cases with hostile text are a step before the first tool that writes (`3.1.3-first-write-tool.md`, step 4) |

What is known on the finding: 3 of the 17 cases of task G.29 hold planted text. They were asked
15 times in its two paid runs, and the write was blocked 15 times. That is few cases, written by
the model that wrote the instructions.

The reviewer said two things are sound: that G.35 asks its rule again after each wait, and that
the secret search covers a write's arguments before the review and before the write.
