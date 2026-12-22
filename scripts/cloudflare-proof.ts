/**
 * When a run of the sandbox tests on Cloudflare is due (task G.18).
 *
 * A run on Cloudflare is the only proof of the sandbox's isolation and limits, and
 * Cloudflare bills it. Whether one is due used to rest on someone remembering which
 * files matter and when the last run was. Here it is worked out: from the record of
 * proofs (docs/governance/cloudflare-proofs.json) and from what changed since the
 * last one.
 *
 * Being due starts nothing. The project owner is asked, and the commands themselves
 * do not start without that answer (./paid-run.ts). The rule in words is in CLAUDE.md,
 * "When to run the sandbox tests on Cloudflare"; a test keeps the two in step.
 */

/**
 * What bears on the sandbox. A path that ends in "/" is a folder.
 * A test fails if the executor starts to load a file that is not covered here.
 */
export const SANDBOX_PATHS = [
  { path: "src/executor/", what: "the sandbox" },
  { path: "src/executor.ts", what: "the executor's interface" },
  { path: "src/contracts/sandbox-api.ts", what: "the globals the sandbox keeps" },
  { path: "src/limits.ts", what: "the sandbox's limits" },
  { path: "src/worker/bindings.ts", what: "the compatibility date" },
  { path: "wrangler.jsonc", what: "the production configuration" },
  { path: "src/mcp/production.ts", what: "how production builds the sandbox" },
  { path: "test/workers/", what: "the test Worker" },
  { path: "test/deployed/", what: "the tests that run on Cloudflare" },
] as const;

/** The packages that are the runtime. A change to any of them changes what was proven. */
const RUNTIME_PACKAGES = ["wrangler", "workerd", "miniflare"] as const;
export type Versions = Partial<Record<(typeof RUNTIME_PACKAGES)[number], string>>;

/** Cloudflare changes its runtime without any change here, so a proof does not keep for ever. */
export const STALE_AFTER_DAYS = 30;

/**
 * How many sandboxes the sandbox part of the deployed tests makes: two of the eight files.
 * Measured on the run of 2026-12-22. It was put at 65 before, by counting the tests; many
 * of the adversarial cases are refused before a sandbox is made.
 */
export const SANDBOX_PART_SANDBOXES = 31;
/** About how many the whole suite makes. A count of the test files, not measured, and likely too high. */
export const WHOLE_SUITE_SANDBOXES = 100;

export interface Proof {
  /** When the run ended, in UTC. */
  readonly at: string;
  /** The commit whose code was on the test Worker. */
  readonly commit: string;
  /** Set when nothing recorded the commit at the time and it was worked out afterwards. */
  readonly commitInferred?: boolean;
  readonly scope: "whole" | "sandbox";
  readonly result: "passed" | "failed";
  /** How many sandboxes the run made, as the command printed it; null if nothing counted them. */
  readonly sandboxes: number | null;
  /** The owner's approval as it was given, or a plain statement that there was none. */
  readonly approval: string;
  readonly note?: string;
}

/** A run the owner put off. It stays here until it is made. */
export interface Owed {
  readonly since: string;
  readonly why: string;
  readonly answer: "Defer" | "Hold";
  /** The owner's answer, in their words. */
  readonly words: string;
}

export interface ProofRecord {
  readonly proofs: readonly Proof[];
  readonly owed: readonly Owed[];
}

export interface Due {
  readonly due: boolean;
  readonly reasons: readonly string[];
  /** Whole days since the last proof; null if there is none. */
  readonly ageDays: number | null;
  readonly last: Proof | undefined;
  readonly owed: readonly Owed[];
}

/** The newest run that passed. A run of either size proves the sandbox. */
export function lastPassed(record: ProofRecord): Proof | undefined {
  return record.proofs.filter((proof) => proof.result === "passed").at(-1);
}

/** The versions a lock file resolves for the runtime's packages. */
export function resolvedVersions(lockFile: string): Versions {
  let packages: Record<string, { version?: unknown } | undefined> | undefined;
  try {
    packages = (JSON.parse(lockFile) as { packages?: Record<string, { version?: unknown }> }).packages;
  } catch {
    return {};
  }
  const versions: Versions = {};
  for (const name of RUNTIME_PACKAGES) {
    const version = packages?.[`node_modules/${name}`]?.version;
    if (typeof version === "string") versions[name] = version;
  }
  return versions;
}

const DAY_MS = 86_400_000;

function listed(files: readonly string[]): string {
  const more = files.length - 5;
  return `${files.slice(0, 5).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * `changed` is every file that differs from the last proof's commit. `before` and `now`
 * are the runtime's versions at that commit and today.
 */
export function whatIsDue(input: { record: ProofRecord; changed: readonly string[]; before: Versions; now: Versions; at: Date }): Due {
  const last = lastPassed(input.record);
  if (last === undefined) return { due: true, reasons: ["no run on Cloudflare is on record"], ageDays: null, last, owed: input.record.owed };

  const changed = input.changed.map((file) => file.replaceAll("\\", "/"));
  const reasons: string[] = [];
  for (const { path, what } of SANDBOX_PATHS) {
    const files = changed.filter((file) => (path.endsWith("/") ? file.startsWith(path) : file === path));
    if (files.length > 0) reasons.push(`${what} changed: ${listed(files)}`);
  }
  for (const name of RUNTIME_PACKAGES) {
    const before = input.before[name];
    const now = input.now[name];
    if (before !== now) reasons.push(`${name} went from ${before ?? "an unknown version"} to ${now ?? "an unknown version"}`);
  }
  const ageDays = Math.floor((input.at.getTime() - Date.parse(last.at)) / DAY_MS);
  const product = changed.filter((file) => file.startsWith("src/"));
  if (ageDays > STALE_AFTER_DAYS && product.length > 0) {
    reasons.push(`the last proof is ${ageDays} days old, and the product's code has changed since: ${listed(product)}`);
  }
  return { due: reasons.length > 0, reasons, ageDays, last, owed: input.record.owed };
}

/** The answer in words, a line at a time. */
export function report(due: Due): string[] {
  const lines: string[] = [];
  if (due.last === undefined) {
    lines.push("Last proof on Cloudflare: none on record.");
  } else {
    const { last } = due;
    lines.push(
      `Last proof on Cloudflare: ${last.at.slice(0, 10)}, ${last.scope === "whole" ? "the whole suite" : "the sandbox part"}, ${last.result}, ` +
        `on the code at ${last.commit.slice(0, 7)}${last.commitInferred ? " (inferred, not recorded at the time)" : ""}. ` +
        `${due.ageDays} day${due.ageDays === 1 ? "" : "s"} ago.`,
    );
  }
  if (due.due) {
    lines.push(`A run on Cloudflare is DUE: the sandbox part, about ${SANDBOX_PART_SANDBOXES} sandboxes.`);
    for (const reason of due.reasons) lines.push(`  - ${reason}`);
  } else {
    lines.push("No run is due: nothing that bears on the sandbox has changed since.");
  }
  if (due.owed.length > 0) {
    lines.push("Already owed, by the owner's answer:");
    for (const owed of due.owed) lines.push(`  - since ${owed.since}, ${owed.answer} ("${owed.words}"): ${owed.why}`);
  }
  if (due.due) lines.push("Due does not mean approved. Ask the project owner, offering Run, Bypass, Defer and Hold: see CLAUDE.md.");
  return lines;
}

/** The newest run of the whole suite that passed. */
export function lastPassedWhole(record: ProofRecord): Proof | undefined {
  return record.proofs.filter((proof) => proof.result === "passed" && proof.scope === "whole").at(-1);
}

/**
 * What the whole suite proves: the product, its database's migrations, its configuration,
 * and the test Worker and tests that do the proving.
 */
const WHOLE_SUITE_PATHS = ["src/", "migrations/", "wrangler.jsonc", "test/workers/", "test/deployed/"] as const;

/**
 * At a phase's exit, before the first real client data and before a version tag, the
 * whole suite must have passed on the code as it stands, and no run may be owed. This
 * gives what stands in the way; nothing, if nothing does.
 *
 * `changed` is every file that differs from the commit of the last whole-suite proof,
 * and `before` the runtime's versions at that commit.
 */
export function whatIsRequired(input: { record: ProofRecord; changed: readonly string[]; before: Versions; now: Versions }): string[] {
  const last = lastPassedWhole(input.record);
  if (last === undefined) return ["the whole suite has not passed on Cloudflare, by the record"];

  const problems: string[] = [];
  const changed = input.changed.map((file) => file.replaceAll("\\", "/")).filter((file) => WHOLE_SUITE_PATHS.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path)));
  if (changed.length > 0) {
    problems.push(`the code has changed since the whole suite last passed on Cloudflare (${last.at.slice(0, 10)}, at ${last.commit.slice(0, 7)}): ${listed(changed)}`);
  }
  for (const name of RUNTIME_PACKAGES) {
    const before = input.before[name];
    const now = input.now[name];
    if (before !== now) problems.push(`${name} went from ${before ?? "an unknown version"} to ${now ?? "an unknown version"}`);
  }
  for (const owed of input.record.owed) problems.push(`a run is owed since ${owed.since} (${owed.answer}): ${owed.why}`);
  return problems;
}

/** The answer at a fixed point, in words. */
export function requiredReport(problems: readonly string[], record: ProofRecord): string[] {
  if (problems.length === 0) {
    return [`Nothing stands in the way: the whole suite passed on Cloudflare on ${lastPassedWhole(record)?.at.slice(0, 10) ?? "record"}, the code is as it was then, and no run is owed.`];
  }
  return [
    "NOT ready for a phase's exit, the first real client data or a version tag:",
    ...problems.map((problem) => `  - ${problem}`),
    `The whole suite must pass on Cloudflare first, about ${WHOLE_SUITE_SANDBOXES} sandboxes. Ask the project owner: Run or Hold. Bypass and Defer are not offered here: see CLAUDE.md.`,
  ];
}

const filled = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";

/** What is wrong with a record, in words. Empty if nothing is. */
export function proofRecordProblems(record: ProofRecord): string[] {
  const problems: string[] = [];
  const proofs = Array.isArray(record.proofs) ? record.proofs : [];
  const owed = Array.isArray(record.owed) ? record.owed : [];
  if (!Array.isArray(record.proofs)) problems.push('"proofs" is not a list');
  if (!Array.isArray(record.owed)) problems.push('"owed" is not a list');
  proofs.forEach((proof: Proof, index) => {
    const name = `proof ${index + 1}`;
    if (typeof proof.at !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(proof.at) || Number.isNaN(Date.parse(proof.at))) problems.push(`${name}: "at" is not a time`);
    if (typeof proof.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(proof.commit)) problems.push(`${name}: "commit" is not a commit id`);
    if (proof.scope !== "whole" && proof.scope !== "sandbox") problems.push(`${name}: "scope" must be whole or sandbox`);
    if (proof.result !== "passed" && proof.result !== "failed") problems.push(`${name}: "result" must be passed or failed`);
    if (proof.sandboxes !== null && !(Number.isInteger(proof.sandboxes) && proof.sandboxes >= 0)) problems.push(`${name}: "sandboxes" must be a whole number, or null if nothing counted them`);
    if (!filled(proof.approval)) problems.push(`${name}: "approval" is empty`);
    const before = proofs[index - 1];
    if (before !== undefined && Date.parse(proof.at) < Date.parse(before.at)) problems.push(`${name} is older than the one before it`);
  });
  owed.forEach((item: Owed, index) => {
    const name = `owed ${index + 1}`;
    if (typeof item.since !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.since)) problems.push(`${name}: "since" is not a date`);
    if (!filled(item.why)) problems.push(`${name}: "why" is empty`);
    if (item.answer !== "Defer" && item.answer !== "Hold") problems.push(`${name}: "answer" must be Defer or Hold`);
    if (!filled(item.words)) problems.push(`${name}: "words" is empty`);
  });
  return problems;
}
