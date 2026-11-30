/**
 * Asks a model from another family to review the sandbox against the threat
 * table (task 1.9.7). One paid call.
 *
 *   npx tsx scripts/sandbox-review.ts --cap 2 [--model gpt-6.2-astra] [--out docs/reviews/1.9.7-sandbox-review.json]
 *   npx tsx scripts/sandbox-review.ts --cap 1 --gate2      the second review (task 2.3.3)
 *
 * --cap      US dollars. Required. The call is sized so that it cannot cost more.
 * --gate2    Adds verification, the MCP server and the first review's record.
 * --writes   The third review (task G.10, the project's own part): adds the code for
 *            writes, the test runner, the repository reader and their records.
 * --recheck  With --writes: a second pass, also given the first pass's record and the
 *            database stores. Its reply goes to G.10-writes-recheck.json.
 * --wiring   With --writes --recheck: also the files that join writes to production
 *            (task 3.1.3) and what to look for there.
 * --dry-run  Prints the size and the most it could cost, and makes no call.
 *
 * Sends source files from this repository and the threat table. Nothing else.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import OpenAI from "openai";

/** US dollars per million tokens, from the provider's price page on 2026-11-23. */
const PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  "gpt-6.2-astra": { input: 8, output: 40 },
  "gpt-6.2-sol": { input: 2, output: 10 },
};

const FOLDERS = ["src/executor", "src/static-check", "src/broker"];
const FILES = ["src/code-tool/run.ts", "src/code-tool/present.ts", "src/code-tool/attempts.ts", "docs/decisions/1.2.2-limits-on-cloudflare.md"];
const THREATS = "docs/decisions/0.1.10-threat-scores.md";

/**
 * The second review, at Gate 2 (task 2.3.3): `--gate2`. It adds what was built
 * since the first one, and the first review's record, so that its fixes are
 * looked at too.
 */
const GATE2_FOLDERS = ["src/verify", "src/mcp"];
const GATE2_FILES = ["docs/reviews/1.9.7-sandbox-review.md"];
const GATE2_INSTRUCTIONS = `

This is a second review. Three things have changed since the first.

1. The first review's record is included (docs/reviews/1.9.7-sandbox-review.md). Check that each fix it describes is present in the source and closes the finding. Report a fix that is missing, partial, or opens something new.
2. The tool is now served to outside clients by an MCP server (src/mcp). A signed-in caller's model sends the script and names the project. Look for: ways one caller or project affects another; ways to get past the limit on failed attempts; anything the model sends that is trusted when it should not be.
3. Results are now verified (src/verify). A script declares critical figures that the host recomputes; a second model (the reviewer) reads the criteria and the output and can block a result; a daily check with known-answer cases can switch the reviewer off. The reviewer's key is the only model credential the host holds. Look for: ways a script or its output makes a wrong result count as verified; ways text in the output steers the reviewer; ways to spend the verification budget or exhaust it for others; ways to switch the reviewer off or keep it off; ways the key or another caller's data reaches a script, a result or a log; error paths that mark a result as passed.

Tools are still read-only.`;

/**
 * The third review (task G.10, the project's own part): `--writes`. Everything
 * the first two reviews read still only read. This one is given what was built
 * since so that a script can write, all of it off in production.
 */
const WRITES_FOLDERS = ["src/checks"];
const WRITES_FILES = [
  "src/console/escalations.ts",
  "src/console/held-writes.ts",
  "src/console/http.ts",
  "src/console/dependency-list.ts",
  "src/connectors/github.ts",
  "src/connectors/github-repository.ts",
  "test/workers/check-runner.ts",
  "docs/decisions/3.1.2-dry-run.md",
  "docs/decisions/3.1.4-approval.md",
  "docs/decisions/3.1.6-held-write-ids.md",
  "docs/decisions/3.1.7-retry-safe-writes.md",
  "docs/decisions/3.2.1-code-writes.md",
  "docs/decisions/3.2.2-dependencies.md",
  "docs/reviews/2.3.3-sandbox-review.md",
];
const WRITES_INSTRUCTIONS = `

This is a third review. The first two looked at a system whose tools only read. Since then the code that lets a script WRITE has been built. It is switched off in production and no real write tool exists yet; you are reviewing it before it is switched on. Treat "all tools are read-only today" above as true of production and not of this code.

How writes work. A script's write calls are not sent. The broker records each one (a planned write) and answers the script with a dry-run marker. When the script has ended, the whole set is checked again, hashed, and only then sent, in order (src/broker/change-set.ts, src/broker/commit.ts). A write ledger stops a re-run sending the same write twice (src/broker/write-ledger.ts). A set with a tier-2 write, or one that adds a dependency, is held for the owner, who sees each call and approves the set by its hash (src/console/escalations.ts, src/console/http.ts). A later script can ask what became of a held set by its ID (src/console/held-writes.ts). A write to code goes only to a branch named execward/..., never the default branch, and only after the project's tests pass in a container; a new dependency must be on the project's list (src/broker/code-writes.ts, src/broker/dependency-list.ts, src/console/dependency-list.ts, src/checks, test/workers/check-runner.ts). The project as it stands is read from GitHub (src/connectors/github-repository.ts). The decision records for each part are included; each lists the limits its author already knows. Do not report a listed limit unless it is worse than the record says.

Look hardest for:
1. Any way a write is sent that was not recorded, checked and (where needed) approved: a write that skips the dry run, a set that changes between check, hash, approval and send, an approval that can be reused or applied to a different set, a held set approved by someone other than the owner.
2. Any way a script learns from the dry-run answers, the held-set lookup or error text something it should not, or uses a held ID that is not its own.
3. Any way a write is sent twice, or sent after the kill switch, a pause or a tool block.
4. Any way code reaches the default branch, a protected file or folder, or a branch not named execward/...; any path, branch or repository name that is read one way by the gate and another way by GitHub or by the container (encoding, case, Unicode, brackets, which were added to the path rule most recently).
5. Any way a dependency gets installed or added that is not on the list: names, versions, aliases, other manifest fields, files the gate does not know decide what is installed.
6. The container that runs a project's tests: any way out other than reads of the npm registry, any way its result can be forged, any way one run sees another's files, any way untrusted test code reaches the host Worker, the credential or the gate's decision.
7. The repository reader: any way a script-chosen repository, branch or path makes the credentialed request go somewhere unintended, or makes the checks run on files other than the ones the write will land on.
8. Whether each fix described in the second review's record (docs/reviews/2.3.3-sandbox-review.md) is still present where this code touches it.

9. If docs/reviews/G.10-writes-review.md is included, this is a second pass. That record lists what a first pass found and what was changed. For each finding it calls fixed, say whether the fix is present in the source and whether it closes the finding; report a fix that is wrong, partial or that opened something new as a finding of its own. Do not report again the three findings the record lists as conditions, unless a condition as written would not close its finding.

Say plainly, in the summary, whether you found any way for a write to happen that the owner's rules do not allow, and whether you would call any finding critical.`;

/** `--writes --recheck --wiring`: task 3.1.3, where the code for writes is joined to production. */
const WIRING_FILES = ["src/connectors/github-writes.ts", "src/code-tool/description.ts", "src/console/http.ts", "docs/decisions/3.1.3-first-write-tool.md", "docs/reviews/3.1.3-fixes-review.md", "docs/reviews/3.1.3-write-door-review.md", "src/code-tool/attempts.ts", "src/code-tool/stored-attempts.ts", "src/broker/quotas.ts", "docs/reviews/3.1.3-wiring-review.md", "src/connectors/github.ts", "src/service.ts", "src/mcp/production.ts", "src/mcp/adapter.ts", "src/worker.ts", "src/broker/own-projects.ts", "src/broker/write-door.ts", "docs/decisions/3.1.3-write-door.md", "src/contracts/policy.ts", "src/console/control.ts", "docs/decisions/3.1.3-tier1-writes.md", "docs/decisions/G.10-own-review.md"];
const WIRING_INSTRUCTIONS = `

10. This pass also covers task 3.1.3, which has NOT been deployed: the code for writes is now joined to the production service (docs/decisions/3.1.3-tier1-writes.md, src/service.ts, src/mcp/production.ts, src/worker.ts, src/broker/own-projects.ts). Review that joining hardest of all. The owner's rule is that only a project named in OWNER_PROJECTS may write, and only for a signed-in user; every other project and caller must behave exactly as before, with a write refused. Look for: any way a run in a project that is not on the list records, holds, sends or approves a write, or reaches the held-set lookup; any way the project named for a run, a held set or an approval differs between the check and the send; any way the user a set is held for is not the signed-in one; anything productionHeldSetCommitter trusts from the stored item that it should read again; any difference between what a run's own commit checks and what an approval in the console checks; whether the new policy field "compensation" can be absent, empty or changed for a write that is sent; and anything the record's own list of limits understates. For the third pass's findings (3-F1 to 3-F7 in the review record), say whether each fix is present and closes its finding.

11. Since that pass, task 3.1.3 was deployed and two things were added (docs/decisions/3.1.3-write-door.md, src/broker/write-door.ts, src/broker/own-projects.ts, and their use in src/broker/broker.ts, src/broker/commit.ts, src/service.ts, src/mcp/production.ts, src/connectors/github.ts). They are meant to meet conditions 1 and 3 of docs/reviews/3.1.3-wiring-review.md and neither has been reviewed. Look for: any path by which a write is sent other than WriteDoor.send, or by which the door for reads is used for a tool that writes; any way a write reaches a target outside its project's grant, when recorded, when held, when approved or when sent; any way the grant check can be skipped, fail open, or be answered from something the script controls; whether asking the door again at sending really closes the gap for an old held set; whether effectOf can be absent or wrong in production; and what the first real tool that writes must do that this code cannot enforce. Say also whether the three fixes recorded in that review (its F5, F7 and F8) are present and close their findings.

12. Since then the door for writes was itself reviewed (docs/reviews/3.1.3-write-door-review.md) and all eight of its findings were answered with code that has NOT been reviewed. For each of F1 to F8 there, say whether the fix is present, whether it closes the finding, and whether it introduced a new fault. Look hardest at: the targets kept with a planned write (PlannedWrite.targets, changeSetHash, writeKey, sameTargets, the comparison in commitChangeSet and what is handed to WriteDoor.send), including a stored set whose targets were altered and a write kept with no targets; the second reading of policy before each send and what happens to the ledger when it refuses; the order of the approval-hash comparison; the day kept with calls counted ahead in brokerHost.checkQuotas and close, including calls made at the same moment across midnight; the tool name carried from BrokerHost.refusedTool through runCodeTool and AttemptGate.settle to the owner's queue, and whether a script can make the queue block a tool of its choosing or avoid a block; and the requirement in checkCodeWrites that a check named tests passed.

13. Since then the fixes were reviewed again (docs/reviews/3.1.3-fixes-review.md) and the FIRST TOOL THAT WRITES was built: github_add_issue_label (docs/decisions/3.1.3-first-write-tool.md, src/connectors/github-writes.ts). None of it has been reviewed. It is deployed but not callable: the production policy table has no record for it and the GitHub App cannot write. Review it as if the record were added and the App could write to issues, in the one PUBLIC repository the project is granted. Assume the script is written by an attacker who has read internal (not sensitive) data in the same run. Say: (a) whether a script can make the write land anywhere but the granted repository, including by a renamed or transferred repository, a redirect, the owner and repo arguments, or the issue number; (b) what a script can publish through a label name, a label that GitHub creates, or the choice of issue, and whether LABEL_PATTERN and the limits bound it; (c) whether the tool can be reached as a read, as a direct call, or with a policy record that differs from the draft; (d) whether anything of GitHub's reply or the credential can reach the script; (e) whether githubToolEffect, githubAllPins and the registry can disagree in a way that lets a call through; (f) whether the read-only marker and description in src/mcp/adapter.ts (writesListed, writeToolListed in src/mcp/production.ts, WRITES_GUIDANCE in src/code-tool/description.ts) can tell a client the tool is read-only while a write is possible; (g) whether shownTargets in src/console/http.ts can show the owner something other than what will be changed; (h) whether the stricter check of kept targets in commitChangeSet is right. Also name anything that must be true of the policy record or the GitHub App's permission before the first real write.`;

const INSTRUCTIONS = `You are reviewing the security of a sandbox, written by another AI model, for flaws its author missed.

The system: an AI model writes a short JavaScript script. The script runs in a Cloudflare Dynamic Worker isolate with no network. Its only way out is a broker in the host, which checks every tool call against a policy table before calling the tool. All tools are read-only today. The script is untrusted: assume it is written by an attacker, or by a model following text an attacker planted in tool results.

You are given the threat table and the source. Review the source against the threats that code can address: sandbox escape, tool misuse as an exit, tool poisoning, hook and permission bypass, denial of service, unclassified tools, credential exposure, and leaking data across data classes.

Look for: ways a script reaches anything other than the broker; ways to call a tool the policy does not allow; ways to make the host run or evaluate script-controlled text; prototype pollution and property-name tricks across the boundary; ways to exhaust the host; ways to get past the static check that matter given the runtime checks; error paths that fail open; secrets or other tenants' data reaching a script or a result.

Be concrete. Cite the file and the function. Give a script or input that would show the flaw where you can. Do not report style. Do not report a missing feature as a flaw unless its absence breaks a control that exists. If you are not sure something is exploitable, say so and say what would settle it.

Reply with JSON only, no code fence:
{"summary": string, "findings": [{"id": "F1", "severity": "critical"|"high"|"medium"|"low"|"info", "threat": number or null, "file": string, "where": string, "title": string, "detail": string, "proof": string, "fix": string, "confidence": "high"|"medium"|"low"}], "checked_and_sound": [string], "not_reviewable_from_source": [string]}`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const cap = Number(option("cap"));
  if (!Number.isFinite(cap) || cap <= 0) throw new Error("Cannot start: give a spend cap in US dollars, for example --cap 2");
  const model = option("model") ?? "gpt-6.2-astra";
  const price = PRICES[model];
  if (!price) throw new Error(`Cannot start: no price is recorded for ${model}`);
  const gate2 = process.argv.includes("--gate2");
  const writes = process.argv.includes("--writes");
  if (gate2 && writes) throw new Error("Cannot start: give --gate2 or --writes, not both");
  const out = option("out") ?? (writes && process.argv.includes("--recheck") ? "docs/reviews/G.10-writes-recheck.json" : writes ? "docs/reviews/G.10-writes-review.json" : gate2 ? "docs/reviews/2.3.3-sandbox-review.json" : "docs/reviews/1.9.7-sandbox-review.json");
  const dryRun = process.argv.includes("--dry-run");
  if (!dryRun && !process.env.OPENAI_API_KEY) throw new Error("Cannot start: OPENAI_API_KEY is not set");

  const folders = writes ? [...FOLDERS, ...WRITES_FOLDERS] : gate2 ? [...FOLDERS, ...GATE2_FOLDERS] : FOLDERS;
  // The second pass of the writes review is given the first pass's record, and the stores its fixes changed.
  const recheck = writes && process.argv.includes("--recheck");
  // And, from task 3.1.3 on, the place where all of it is joined to production.
  const wiring = recheck && process.argv.includes("--wiring");
  const listed = writes
    ? [...FILES, ...WRITES_FILES, ...(recheck ? ["src/storage/d1-stores.ts", "docs/reviews/G.10-writes-review.md"] : []), ...(wiring ? WIRING_FILES : [])]
    : gate2
      ? [...FILES, ...GATE2_FILES]
      : FILES;
  // A file named twice is sent once.
  const files = [...new Set(listed)];
  const extra = writes ? `${WRITES_INSTRUCTIONS}${wiring ? WIRING_INSTRUCTIONS : ""}` : gate2 ? GATE2_INSTRUCTIONS : "";
  const instructions = extra === "" ? INSTRUCTIONS : INSTRUCTIONS.replace("\n\nReply with JSON only", `${extra}\n\nReply with JSON only`);
  const paths = [...folders.flatMap((folder) => readdirSync(folder).filter((name) => name.endsWith(".ts")).sort().map((name) => join(folder, name).replaceAll("\\", "/"))), ...files];
  const input = [`# Threat table\n\n${readFileSync(THREATS, "utf8")}`, ...paths.map((path) => `# File: ${path}\n\n${readFileSync(path, "utf8")}`)].join("\n\n---\n\n");

  // Sized before the call: three characters a token is a high estimate for source code.
  const inputEstimate = Math.ceil((input.length + instructions.length) / 3);
  const maxOutputTokens = Math.floor(((cap - (inputEstimate * price.input) / 1e6) * 1e6) / price.output);
  if (maxOutputTokens < 4000) throw new Error(`Cannot start: the cap leaves room for only ${maxOutputTokens} output tokens`);
  const outputLimit = Math.min(maxOutputTokens, 24_000);
  console.log(`${model}: ${paths.length} files, about ${inputEstimate} input tokens, at most ${outputLimit} output tokens, at most $${((inputEstimate * price.input + outputLimit * price.output) / 1e6).toFixed(2)}`);
  if (dryRun) return;

  const response = await new OpenAI().responses.create({ model, instructions, input, max_output_tokens: outputLimit });
  const usage = response.usage;
  const costUsd = ((usage?.input_tokens ?? 0) * price.input + (usage?.output_tokens ?? 0) * price.output) / 1e6;
  const text = response.output_text;
  let review: unknown;
  try {
    review = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    review = { unparsed: text };
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ model: response.model, status: response.status, files: paths, inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, costUsd, review }, null, 2)}\n`);
  console.log(`status ${response.status}; ${usage?.input_tokens} input and ${usage?.output_tokens} output tokens; $${costUsd.toFixed(4)}; written to ${out}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
