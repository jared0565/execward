/**
 * The change set (task 3.1.2, FR-42): the writes one script asked for, recorded
 * and not done.
 *
 * A script that calls a tier-1 or tier-2 tool gets a placeholder back, and the
 * call is kept here. When the script has ended, the whole set is checked once
 * more and, if nothing is wrong, exactly those calls are sent, in the order the
 * script made them. Nothing in this file sends anything: it holds the record,
 * the hash and the checks. The broker does the sending.
 *
 * The owner's decision of 2026-11-28 (docs/decisions/3.1.1-pause-and-resume.md):
 * a script is never stopped part-way and never run twice. It runs to its end
 * with its writes recorded.
 */
import type { ErrorCode } from "../contracts/errors";
import { DATA_CLASSES, scriptMayCall, type DataClass, type PolicyRecord } from "../contracts/policy";
import { canonicalJson } from "../registry/definition";

/** How much one run may ask to write. The reasons are in docs/decisions/3.1.2-dry-run.md. */
export const CHANGE_SET_LIMITS = {
  /** Writes in one change set. */
  maxWrites: 20,
  /** All the arguments of one change set together, as JSON. */
  maxBytes: 256 * 1024,
} as const;

/**
 * The one tool path the broker answers itself (task 3.1.6): a script calls
 * `tools.execward_held_writes({ id })` to ask what became of a set of writes
 * that was held for the owner. It reads nothing from any upstream tool, and no
 * policy record can take this name over.
 */
export const HELD_WRITES_PATH = "execward_held_writes";

/** One write a script asked for. Nothing has been sent. */
export interface PlannedWrite {
  /** Its place in the set, from 1, in the order the script made the calls. */
  readonly index: number;
  readonly path: string;
  readonly server: string;
  readonly tool: string;
  readonly tier: 1 | 2;
  /** The tool's pinned definition when the call was checked. */
  readonly definitionHash: string;
  /**
   * The arguments as canonical JSON, taken when the call was checked. This text
   * is what is hashed and what is sent: the script keeps no hold on it.
   */
  readonly argsJson: string;
  /**
   * The tool's whole policy record when the call was checked (`policyFingerprint`).
   * The call passed its checks under this policy: its allowed destinations, its
   * data class, whether it may send data out. If any of it has changed by the
   * time the set is to be sent, the checks no longer stand and the set is dropped.
   */
  readonly policy: string;
  /**
   * What the write would change, as the door for writes found it when the call was checked
   * (src/broker/write-door.ts): names that do not change when the thing is renamed. They are
   * part of what the owner approves and of what counts as "this same write". When the set is
   * sent the door is asked again, and an answer that differs is refused: the same arguments
   * must not be sent somewhere else.
   */
  readonly targets?: readonly string[];
}

/** A policy record as one text, the same for the same record whatever order its fields are in. */
export function policyFingerprint(record: PolicyRecord): string {
  return canonicalJson(record);
}

/**
 * How a kept write is undone, in the owner's words from the tool's policy record as it
 * stood when the call was checked (contract 1.10.0). `undefined` when the record does not say.
 */
export function compensationOf(write: Pick<PlannedWrite, "policy">): string | undefined {
  try {
    const words = (JSON.parse(write.policy) as { compensation?: unknown } | null)?.compensation;
    return typeof words === "string" && words.trim() !== "" ? words : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The class of what a write holds: that of the tool it goes to, from the policy record as it
 * stood when the call was checked. A record that does not say counts as the highest.
 */
export function dataClassOf(write: Pick<PlannedWrite, "policy">): DataClass {
  const highest = DATA_CLASSES[DATA_CLASSES.length - 1] as DataClass;
  try {
    const named = (JSON.parse(write.policy) as { dataClass?: unknown } | null)?.dataClass;
    return DATA_CLASSES.find((known) => known === named) ?? highest;
  } catch {
    return highest;
  }
}

/** What a script is handed in place of a write's result. Fixed words and a number. */
export interface DryRunAnswer {
  readonly dryRun: true;
  /** The write's place in the change set. */
  readonly change: number;
  readonly note: string;
}

export const DRY_RUN_NOTE =
  "Recorded, not done. Writes are made together after the script ends, if every check passes. This is not the tool's result: nothing here can be used as an ID, a number or a URL.";

export function dryRunAnswer(index: number): DryRunAnswer {
  return { dryRun: true, change: index, note: DRY_RUN_NOTE };
}

/**
 * The arguments of one call, as the text that is hashed and later sent, or
 * `undefined` when they have no JSON form (a value that points back at itself,
 * for example).
 */
export function argumentsJson(args: unknown): string | undefined {
  let json: string | undefined;
  try {
    // A call with no arguments is an empty object, as it is for the schema check.
    json = JSON.stringify(args === undefined ? {} : args);
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  // Made from a parsed copy, so what is kept is plain data and nothing the script still holds.
  return canonicalJson(JSON.parse(json) as unknown);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text) as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * One hash over the whole set: every write's tool, pinned definition and exact
 * arguments, in order. An approval (FR-30, task 3.1.5) will be bound to this.
 */
export function changeSetHash(writes: readonly PlannedWrite[]): Promise<string> {
  return sha256Hex(
    // Everything the owner is shown of a write, and the policy it was checked under, is in the
    // hash: a stored write changed in any of them is no longer the set that was approved
    // (review finding F2 of the third pass, 2026-11-29).
    canonicalJson(writes.map((write) => ({ index: write.index, path: write.path, server: write.server, tool: write.tool, tier: write.tier, definitionHash: write.definitionHash, policy: write.policy, ...(write.targets !== undefined && write.targets.length > 0 ? { targets: write.targets } : {}), argsJson: write.argsJson }))),
  );
}

export function changeSetBytes(writes: readonly PlannedWrite[]): number {
  const encoder = new TextEncoder();
  return writes.reduce((sum, write) => sum + encoder.encode(write.argsJson).length, 0);
}

/**
 * A set with a tier-2 write in it is not sent until the owner has approved it
 * (FR-11, task 3.1.4). The whole set waits, tier-1 writes included: it is one
 * set, sent in order.
 */
export function needsApproval(writes: readonly PlannedWrite[]): boolean {
  return writes.some((write) => write.tier === 2);
}

/**
 * Characters that change how text looks without showing themselves: controls,
 * marks that reverse the reading direction, zero-width characters, line and
 * paragraph separators, and the invisible tag block. In a rendering the owner
 * approves from, each is written out as its code.
 */
function hidden(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

/**
 * The broker's rendering of one write's arguments, for the owner to read before
 * approving (FR-11, FR-30). Made from the stored text that will be sent, never
 * from anything the model said about it. Set out over lines, with every hidden
 * character written as its code so that what is read is what is sent.
 */
export function renderArguments(argsJson: string): string {
  let pretty: string;
  try {
    pretty = JSON.stringify(JSON.parse(argsJson) as unknown, null, 2);
  } catch {
    // Not JSON: shown as it is stored. It could not be sent in any case.
    pretty = argsJson;
  }
  let out = "";
  for (const character of pretty) {
    const code = character.codePointAt(0) ?? 0;
    out += hidden(code) ? `\\u{${code.toString(16)}}` : character;
  }
  return out;
}

/** Why a change set may not be committed. The code is the error the run ends with. */
/**
 * The same arguments as values, for the reviewer (task G.29): a number stays a number and a
 * text a text. Hidden characters are written as their codes here too, so that nothing in a
 * write can be there without being seen.
 */
export function shownArguments(argsJson: string): unknown {
  let text = "";
  for (const character of argsJson) {
    const code = character.codePointAt(0) ?? 0;
    // In JSON such a character can only stand inside a text, where a backslash is written twice.
    text += hidden(code) ? `\\\\u{${code.toString(16)}}` : character;
  }
  return JSON.parse(text) as unknown;
}

export interface ChangeSetProblem {
  readonly code: Extract<ErrorCode, "policy_denied" | "quota_exceeded" | "definition_changed">;
  /** Names tools and counts only: never an argument. */
  readonly message: string;
}

/**
 * The checks on the set as a whole, made after the script has ended and just
 * before anything is sent. `current` is each tool's policy record as it stands
 * now, which may not be what it was when the call was recorded.
 *
 * An empty answer means the set may be committed as it is, once the owner has
 * approved it if it needs that (`needsApproval`).
 */
export function changeSetProblems(writes: readonly PlannedWrite[], current: ReadonlyMap<string, PolicyRecord | undefined>): ChangeSetProblem[] {
  const problems: ChangeSetProblem[] = [];
  if (writes.length > CHANGE_SET_LIMITS.maxWrites) {
    problems.push({ code: "quota_exceeded", message: `the change set holds ${writes.length} writes; the limit is ${CHANGE_SET_LIMITS.maxWrites}` });
  }
  const bytes = changeSetBytes(writes);
  if (bytes > CHANGE_SET_LIMITS.maxBytes) {
    problems.push({ code: "quota_exceeded", message: `the change set's arguments come to ${bytes} bytes; the limit is ${CHANGE_SET_LIMITS.maxBytes}` });
  }
  const seen = new Set<string>();
  writes.forEach((write, position) => {
    // The set is sent in the order it was recorded, so the numbering must be that order.
    if (write.index !== position + 1) problems.push({ code: "policy_denied", message: `write ${position + 1} of the change set is out of order` });
    const record = current.get(write.path);
    if (record === undefined) {
      problems.push({ code: "policy_denied", message: `"${write.path}" no longer has a policy record` });
    } else if (record.server !== write.server || record.tool !== write.tool) {
      // The write is sent by its path. The server and tool it names are what the owner is shown.
      problems.push({ code: "policy_denied", message: `write ${position + 1} names a tool that is not the one at "${write.path}"` });
    } else if (record.definitionHash !== write.definitionHash) {
      problems.push({ code: "definition_changed", message: `the definition of "${write.path}" changed after the write was recorded` });
    } else if (record.tier !== write.tier || !scriptMayCall(record)) {
      problems.push({ code: "policy_denied", message: `the policy for "${write.path}" changed after the write was recorded` });
    } else if (typeof write.policy !== "string" || write.policy !== policyFingerprint(record)) {
      // Anything else in the record: allowed destinations, data class, outbound, sensitive, quotas.
      // The call's arguments were checked against the old values, so those checks no longer stand.
      problems.push({ code: "policy_denied", message: `the policy for "${write.path}" changed after the write was recorded` });
    } else if (compensationOf(write) === undefined) {
      // FR-6, task 3.1.3: every write is logged with how it is undone. A tool whose record
      // does not say cannot be logged that way, so its write is not sent.
      problems.push({ code: "policy_denied", message: `the policy record for "${write.path}" does not say how its write is undone, so it cannot be sent` });
    }
    // The same call twice is far more often a loop that went wrong than something meant.
    const key = `${write.path}\n${write.argsJson}`;
    if (seen.has(key)) problems.push({ code: "policy_denied", message: `the change set makes the same call to "${write.path}" twice` });
    seen.add(key);
  });
  return problems;
}
