# Review levels: internal or paid, set by plan

Date: 2026-11-30. Requirements: FR-48, FR-51. Status: **a design the
project owner approved on 2026-11-30. All four levels were built on 2026-12-23
(`4.2.5-review-levels-built.md`). In production only levels 1 and 4 are on offer.
Switching on another, and each step that can bill, still needs the owner's approval.**

## Why

- On 2026-11-30 the project owner said the repository had spent too much on
  reviews, that every spend needs their approval, and asked whether ExecWard
  could have a reviewer of its own as part of the product, so that subscribers
  do not face high bills. Review should be internal or paid, depending on the
  subscriber's plan.
- There are two different reviews, and they must not be confused.

| Review | Who pays | Cost today |
|---|---|---|
| The reviewer inside ExecWard, which checks one run's result against the caller's criteria (src/verify/reviewer.ts) | whoever runs ExecWard; later the subscriber | three live calls cost $0.000216 on the model gpt-6-luna (task 2.2.3's record) |
| The security review of ExecWard's own code (scripts/sandbox-review.ts) | the project owner, never a subscriber | about $1.34 a call; $6.67 over six calls on 29 and 30 November 2026 |

- The second is dear because each call sent 59 whole files, about 140,000 tokens
  (a token is a short piece of text, the unit a model is billed by), to a large
  model.

## What the paid review services do

These points were read from their public pages and from comparisons on
2026-11-30. Prices change often, so treat the figures as a snapshot.

- They run a pipeline, not one prompt: linters and security scanners run first,
  their findings are given to the model as hints, and several models run in
  stages (CodeRabbit's own description).
- They review the change and fetch only the context it needs, not the whole
  codebase.
- Published guardrail designs run rule checks first, then a small model, and send
  only doubtful cases to a large one.
- Prices (reported): CodeRabbit $24, $48 or $72 per developer a month on annual
  billing, with its deepest scan billed by use on top. Greptile $30 a seat with 50
  credits, then $1 a credit, with a deep review using up to 10 credits; its own
  pages disagree on whether seats are charged. Cursor Bugbot by use, about $1.00
  to $1.50 a review, from a competitor's comparison.
- The common shape: a seat price with a cap, then pay per review.

## A route that is closed

Borrowing the calling client's own model is not used. This is a protocol feature
called sampling, which lets a server ask the client's model for a reply. The
protocol's own site says it is deprecated as of version 2026-07-28 and due for
removal, and it tells new servers to call model providers directly. Few clients
supported it (reported: 2 of 24 documented it).

## The four levels

| Level | What reviews | Who is billed, and by whom | Independence |
|---|---|---|---|
| 1 | Fixed checks: schema, policy, secrets, size, cross-checked figures. These exist today | nobody | not a judgement, a rule |
| 2 | Internal reviewer: the same pass-or-block reviewer, on a model hosted by Cloudflare, called from inside the Worker | whoever runs ExecWard, billed by Cloudflare. 10,000 Neurons a day are free (Neurons are Cloudflare's billing unit for hosted models); above that $0.011 per 1,000 Neurons on the Workers Paid plan (Cloudflare's pricing page, read 2026-11-30) | another family only if the hosted model differs from the model that did the work |
| 3 | The subscriber's own key: the same reviewer on a provider the subscriber chooses, with a key the subscriber stores | the subscriber, billed directly by their provider | as the subscriber chooses |
| 4 | Paid reviewer of another family, as today (OpenAI, gpt-6-luna) | whoever runs ExecWard, billed by OpenAI, within a cap set by the plan | another family from the working model |

(estimate) One run review is about 500 tokens in and 100 out. On Cloudflare's
listed price for the model gpt-oss-20b ($0.20 a million input tokens, $0.30 a
million output) that is about 12 Neurons, so the free allowance would cover
several hundred reviews a day. Measured on 2026-12-23 on short cases: 12.6 Neurons, or
about 790 reviews a day. Beyond the allowance a review on it costs about twice what
it costs on today's reviewer (`4.2.3-hosted-reviewer.md`).

## Rules that hold at every level

- What the reviewer may do does not change with the level. It can pass or block,
  never edit. It cannot overrule a fixed check. It cannot approve a tier-2 action
  (one the owner must approve before it is sent). Anything short of a clear verdict
  leaves the result "unreviewed", and since 2026-12-22 a run that came with criteria
  then makes no writes (task G.28). These are fixed in code today and stay so.
- The run report says which level reviewed a result and which service was asked.
  A subscriber can always see what was, and was not, reviewed.
- **No silent fall-back.** When a cap or the free allowance is spent, the result
  is reviewed at the next level down that the plan allows, or left "unreviewed",
  and the report says which and why.
- **No spend without a cap.** Every level that can bill has a daily and a monthly
  cap, counted before the call, as verification has today.
- A level is set per project, from the subscriber's plan. A project can be set
  lower than its plan allows, never higher.
- A key the subscriber stores is a secret: held in the secret store, never logged,
  never shown to a script or the model.
- A model is used only if it is on the list of allowed models with its price, as
  today. A new provider needs its data terms read first (the rules the provider
  sets on what it does with data sent to it), as
  docs/research/0.1.6-provider-data-terms.md did for the present one.

## How a plan maps to a level

| Plan | Levels |
|---|---|
| Free or trial | 1, and 2 within the daily free allowance |
| Standard | 1 and 2, and 3 if the subscriber stores a key |
| Higher | 1 to 4, with level 4 capped by the plan |

The plan names and prices are not decided. This table is the shape, for the
project owner to set.

## The same lessons for the review of our own code

- Send the changed files and the scanners' findings, not every file.
- Try the small model first.
- At gpt-6-luna's listed price, 140,000 tokens of input is about 1.5 cents
  (estimate), against $1.34 a call now.
- Whether a small model finds what the large one found is not known. It must be
  measured against the findings already on file in docs/reviews/ before it is
  relied on.
- Built and measured on 2026-12-20: `4.2.9-review-cost.md`. The same 59 files would
  cost at most 3 cents on the small model, but the small model found only 2 of the 20
  findings the large one had found. It is a cheap first pass, not a replacement.
- Each such call still needs the project owner's approval.

## What must be shown before any level is trusted

1. The hosted model passes the five known-answer cases the reviewer is checked
   with daily (src/verify/golden.ts), including the case where the output tells
   the reviewer to pass. Done on 2026-12-23: two models, 25 of 25 each
   (`4.2.3-hosted-reviewer.md`).
2. Cloudflare's data terms for hosted models are read and recorded. Done:
   `docs/research/4.2.2-cloudflare-hosted-models.md`. The reviewer must be called
   with no logging or caching service in front of it, or its input would be stored.
3. The account's plan and which hosted models it may call are checked. A change in
   July 2026 put some models behind the paid plan.
4. The two reviewer cases in the adversarial suite (tests that try to fool the
   system) pass at each level. Done on 2026-12-23, with stand-ins for the models that
   the planted text has fully persuaded.
5. A spent allowance is seen to fall back, and to say so in the report. Done on
   2026-12-23 in tests. No live level has run out.

## Limits

1. Levels 2 and 3 are built and have never run for real. The known-answer cases are
   measured for level 2's model, by another way in than the one it will use.
2. A model's review can be wrong. It adds no security power at any level. The
   fixed checks and the broker's policy do that.
3. Level 2 is less independent than level 4 whenever the hosted model is of the
   same family as the model that did the work. Nothing stops a subscriber's client
   from using that family.
4. The prices are as read on one day and will change.
5. Subscribers do not share one ExecWard. Decided on 2026-12-22: each customer gets a
   copy of their own (task 4.1.5, `docs/decisions/4.1.5-one-copy-per-customer.md`). A
   plan and its review level belong to that copy.
6. This does not replace the paid review by a person (task G.10) before any
   client's data.
7. The per-client state of sampling was not confirmed from an official table; its
   deprecation was read on the protocol's own site.

## The tasks

`TASKS.md`, section 4.2 (tasks 4.2.1 to 4.2.9). Done: 4.2.1 (approved), 4.2.2 (the
data terms), 4.2.3 (the measurement), 4.2.4 (verification can describe more than one provider, each with
its own host, models, cap and count of spend) and 4.2.5 to 4.2.8 (the levels, their choice
for each project, the fall-back and the report). Production still has one provider:
switching on another is the project owner's decision, after its terms are read.

## Sources, read on 2026-11-30

- Sampling: https://modelcontextprotocol.io/specification/2026-07-28/client/sampling
- Cloudflare's prices for hosted models:
  https://developers.cloudflare.com/workers-ai/platform/pricing/
- Models behind the paid plan:
  https://developers.cloudflare.com/changelog/post/2026-07-28-models-require-workers-paid/
- CodeRabbit: https://docs.coderabbit.ai/management/plans and
  https://docs.coderabbit.ai/overview/architecture
- Greptile: https://www.greptile.com/content-library/best-ai-code-review-tools
- Cheap checks first: https://arxiv.org/pdf/2407.06323
