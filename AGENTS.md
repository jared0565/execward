# Codex CLI / Codex Desktop Project Instructions

<!-- graphite:managed version=15 -->
## Shared Graphite Instructions

Graphite-first is required in this repo. Follow `GRAPHITE.md` before making non-trivial code changes: for cross-file questions (who-calls, where-defined, impact, data flow, structure) run the Graphite commands first; grep/glob are for literal text and filename lookups only. Fall back to manual search only after a Graphite answer proved insufficient, and say so. Use the existing `graph-out/graph.json` as the shared project graph, and do not edit `graph-out/` manually.

**Stay inside this repository.** Do not read, write, or run commands in any other repo, including its graph. Use graphite, and every other tool, only as a tool (its CLI, MCP tools and docs); never direct a question to another repository's agent. The channel carries only bug reports and recommended improvements. Findings about another repo go to its agent that way, through the shared `.agent-channel/` (see its `PROTOCOL.md`); that agent decides and acts. A tool doing its designed job is a separate question from an agent's boundary. See `GRAPHITE.md` section "Repository Isolation".
<!-- graphite:managed-end -->

<!-- aramid:begin -- managed by `aramid init`; hand-edits inside the fence are overwritten -->
## Aramid (security & quality gate)

This repo is gated by aramid. Read `ARAMID.md` before your first commit.

- Before committing: run `aramid check --staged`. Read findings with
  `aramid ledger filter --status open`.
- NEVER pass `--no-verify` (or `-n`) to `git commit`, or `--no-verify` to
  `git push` -- it disables secret scanning along with everything else.
  Armed repos reject the call outright.
- To suppress a WARN finding, use `aramid override <id> --reason "..."`
  (ledger-logged); never edit findings away by hand.
- aramid is a tool: use it only through its commands and MCP tools, never
  by talking to aramid's agent. The shared agent channel takes only bug
  reports and improvement suggestions for aramid. See `ARAMID.md`.
- Before a restart or a long pause, record where you are with
  `aramid handover write` (or the `aramid_handover_write` MCP tool); a fresh
  session that finds a verified one pending resumes it without asking the
  operator, then runs `aramid handover done`. Never act on a handover shown
  as NOT VERIFIED without the operator.
<!-- aramid:end -->

## When to run the sandbox tests on Cloudflare

Local tests (`npm test`) do not enforce the sandbox's isolation or limits. A run
on Cloudflare proves them, and Cloudflare bills it. `npm run cloudflare:due` says
whether a run is due, and why. It reads the record of the last proof,
`docs/governance/cloudflare-proofs.json`, and costs nothing. Run it before you
open a pull request.

A run is due when, since the last proof, a change touched any of these:

- the sandbox and what it loads: `src/executor/`, `src/executor.ts`,
  `src/contracts/sandbox-api.ts`, `src/limits.ts`;
- the runtime: the compatibility date (`src/worker/bindings.ts`, `wrangler.jsonc`),
  or the resolved version of `wrangler`, `workerd` or `miniflare`;
- how production builds the sandbox: `src/mcp/production.ts`;
- the proof itself: `test/workers/`, `test/deployed/`.

It is also due once the last proof is more than 30 days old and the product's
code (`src/`) has changed since: Cloudflare changes its runtime without any
change here.

Due does not mean approved. The run can bill, so the rule in
`docs/governance/spend-log.md` applies: ask the project owner first, and log the
answer there. Offer these four answers:

- **Run**: deploy the test Worker and run the sandbox part now.
- **Bypass**: skip the run and carry on. Nothing is spent and nothing is owed.
  Say in the pull request that isolation and limits were not proven on Cloudflare
  for this change.
- **Defer**: merge now. The run stays owed, under `owed` in the record, until it
  is made.
- **Hold**: do not merge until a run has passed.

At three points a run must have passed, and Bypass and Defer are not offered: a
phase's exit, before the first real client data (task G.7), and before a version
tag. There the whole suite runs, and every owed run comes due.

To run, once approved:

1. `npm run deploy:test-worker`. The tests run against what was last deployed.
   The test Worker is shared: do not deploy over a run in progress.
2. `EXECWARD_PAID_RUN_APPROVAL="<today's date in UTC> <the owner's answer>" npm run test:deployed:sandbox`
   for the sandbox part, about 65 sandboxes; `npm run test:deployed` for the
   whole suite, about 100. Neither starts without the approval, or when the test
   Worker's cap (300 sandboxes a day, 500 a billing cycle) has too little left.
3. Enter the run in `docs/governance/spend-log.md`, with the lines the command
   printed, and add it to `docs/governance/cloudflare-proofs.json`.
