/**
 * Committing a change set (tasks 3.1.2, 3.1.4, 3.1.5; FR-42, FR-11, FR-30).
 *
 * One function sends a set, whoever asks: the run that recorded it, straight
 * after its script ended, or the owner console, after the owner approved a set
 * that was held. Both come here so that the same checks are made, in the same
 * order, every time. Nothing is taken on trust from when the set was recorded:
 * each tool's policy record and definition are read again just before sending.
 *
 * A set with a tier-2 write in it is not sent without an approval. The approval
 * names the hash of the set the owner was shown. The hash is worked out again
 * here from the writes about to be sent, so a set that changed after it was
 * shown is refused (FR-30).
 */
import type { ExecWardError } from "../contracts/errors";
import type { PolicyRecord } from "../contracts/policy";
import { DefinitionChangedError } from "../registry/definition";
import { changeSetHash, changeSetProblems, needsApproval, type PlannedWrite } from "./change-set";
import { checkCodeWrites, type CodeWriteGate } from "./code-writes";
import { MAX_WRITE_TARGETS, sameTargets, type WriteDoor } from "./write-door";
import type { WriteLedger } from "./write-ledger";

/** One write that was sent and accepted. Nothing of the tool's answer is kept but its size. */
export interface CommittedWrite {
  readonly index: number;
  readonly path: string;
  readonly resultBytes: number;
  /** True when an earlier run had already made this exact write, so it was not sent again (FR-15). */
  readonly alreadyMade?: true;
}

export type CommitOutcome =
  /** The script asked for no writes. */
  | { readonly status: "nothing" }
  /** Every write was sent and accepted, in order. */
  | { readonly status: "committed"; readonly hash: string; readonly done: readonly CommittedWrite[] }
  /**
   * A check failed before anything was sent. Nothing was written. `tool` is the path of a
   * tool whose definition no longer matches its pin, when that is why.
   */
  | { readonly status: "dropped"; readonly error: ExecWardError; readonly tool?: string }
  /**
   * Every check passed, and the set needs the owner's approval before it is sent
   * (FR-11). Nothing was written. `writes` is the set as it was checked and hashed.
   */
  | {
      readonly status: "held";
      readonly hash: string;
      readonly writes: readonly PlannedWrite[];
      /** The dependencies the set adds or changes, as `npm:name` (FR-37). */
      readonly newDependencies?: readonly string[];
    }
  /**
   * Sending stopped at write `failedAt`. Those in `done` were made and stand; that
   * one may or may not have been made; none after it was sent.
   */
  | { readonly status: "stopped"; readonly hash: string; readonly done: readonly CommittedWrite[]; readonly failedAt: number; readonly error: ExecWardError; readonly tool?: string };

export interface CommitDeps {
  /** Each tool's policy record as it stands now. */
  readonly store: { get(path: string): Promise<PolicyRecord | undefined> };
  /**
   * The door for writes: the one way a write is sent, and the check of what each write would
   * change against what the project may write to (src/broker/write-door.ts). It is never the
   * `upstream` a read goes through.
   */
  readonly door: WriteDoor;
  /** The tool's definition, or `undefined` when there is none. No definition, no write. */
  readonly definitionFor: (record: PolicyRecord) => Promise<unknown>;
  /** The owner's switches, and anything else that must stop a write, asked before each one (FR-17). */
  readonly control?: (path: string) => Promise<ExecWardError | undefined>;
  /** The record of writes already sent (FR-15). Without it nothing is committed. */
  readonly ledger?: WriteLedger;
  /**
   * The gate on writes that change code (FR-37, task 3.2.1). Without it a set with a
   * code write in it is dropped.
   */
  readonly codeWrites?: CodeWriteGate;
}

/** The owner's approval of one set: the hash of the set they were shown (FR-30). */
export interface Approval {
  readonly hash: string;
}

/** The words a set dropped whole begins with. They are true only when nothing was sent. */
const DROPPED_WHOLE = "the change set was dropped and nothing was written: ";

function dropped(code: ExecWardError["code"], why: string): CommitOutcome {
  return { status: "dropped", error: { code, message: `${DROPPED_WHOLE}${why}` } };
}

/**
 * Checks `writes` as one set and, if nothing is wrong, sends exactly those calls
 * in order. A set that needs approval and has none is checked, hashed and handed
 * back as `held`, with nothing sent. It never throws.
 */
export async function commitChangeSet(writes: readonly PlannedWrite[], deps: CommitDeps, approval?: Approval): Promise<CommitOutcome> {
  if (writes.length === 0) return { status: "nothing" };
  // FR-15: with no record of what was already sent, a second run would repeat every write.
  const ledger = deps.ledger;
  if (!ledger) return dropped("policy_denied", "no record of earlier writes is kept, so a write could be repeated");

  // Each tool's record and definition as they stand now, not as they stood when the call was recorded.
  let current = new Map<string, PolicyRecord | undefined>();
  /** Reads every record and definition afresh and checks the set against them. A dropped outcome, or nothing. */
  const readPolicy = async (): Promise<CommitOutcome | undefined> => {
    const read = new Map<string, PolicyRecord | undefined>();
    try {
      for (const path of new Set(writes.map((write) => write.path))) read.set(path, await deps.store.get(path));
    } catch {
      return dropped("policy_denied", "the policy table is unavailable");
    }
    const problems = changeSetProblems(writes, read);
    const first = problems[0];
    if (first) return dropped(first.code, problems.slice(0, 3).map((problem) => problem.message).join("; "));
    for (const [path, record] of read) {
      if (record === undefined) return dropped("policy_denied", `"${path}" no longer has a policy record`);
      try {
        if ((await deps.definitionFor(record)) === undefined) return dropped("policy_denied", `"${path}" has no definition`);
      } catch (cause) {
        // The tool is named as a field, for the owner's queue to block it by (finding F5 of the review of the fixes).
        if (cause instanceof DefinitionChangedError) return { status: "dropped", error: { code: "definition_changed", message: `${DROPPED_WHOLE}the definition of "${path}" no longer matches its pin` }, tool: path };
        return dropped("policy_denied", `the definition of "${path}" is unavailable`);
      }
    }
    current = read;
    return undefined;
  };
  const refusedFirst = await readPolicy();
  if (refusedFirst) return refusedFirst;
  let hash: string;
  try {
    hash = await changeSetHash(writes);
  } catch {
    return dropped("policy_denied", "the change set could not be hashed");
  }

  // FR-30: only the set the owner was shown is sent. This is settled before anything else is
  // done with a set that was approved: before a connector is asked about it, and before any
  // of a project's code is run on it (review of the door for writes, finding F4, 2026-11-29).
  if (approval !== undefined && approval.hash !== hash) return dropped("policy_denied", "it is not the change set that was approved");

  /**
   * Why this write may not change what it would change, asked of the door. A door that breaks
   * refuses. So does an answer that differs from the targets kept with the write when it was
   * recorded: the owner approved, and the ledger counts, this write to those targets (F2).
   */
  const outsideGrant = async (write: PlannedWrite, record: PolicyRecord): Promise<ExecWardError | undefined> => {
    const kept = write.targets ?? [];
    // A full list of names, each place looked at by its number: `every` passes over an empty
    // place, and a stored set is not taken on trust (a note in the review of the fixes).
    let full = Array.isArray(kept) && kept.length <= MAX_WRITE_TARGETS;
    for (let at = 0; full && at < kept.length; at += 1) full = Object.hasOwn(kept, at) && typeof kept[at] === "string" && kept[at] !== "";
    if (!full) return { code: "policy_denied", message: "the write was refused: what it would change was not kept with it" };
    try {
      const answer = await deps.door.check({ record, args: JSON.parse(write.argsJson) as unknown });
      if ("refused" in answer) return answer.refused;
      if (!sameTargets(kept, answer.targets)) return { code: "policy_denied", message: "the write was refused: it would not change what it would have changed when it was recorded" };
      return undefined;
    } catch {
      return { code: "policy_denied", message: "the write was refused: what it would change could not be checked" };
    }
  };
  // Every write's target is checked before anything is sent or held, so the owner is never
  // shown a set with a write in it that the project may not make.
  for (const write of writes) {
    const record = current.get(write.path);
    const refused = record === undefined ? undefined : await outsideGrant(write, record);
    if (refused) return dropped("policy_denied", `write ${write.index} of ${writes.length}: ${refused.message}`);
  }

  // FR-37: a set that changes code is sent, or held for the owner, only once its branch is
  // one ExecWard may write and the project's tests and linters have passed on the change.
  const code = await checkCodeWrites(writes, deps.codeWrites);
  if (code.problem) return { status: "dropped", error: code.problem };
  // Running a project's tests can take minutes. A tool's record or definition changed in that
  // time must not be missed, so both are read again before anything is sent or held
  // (review finding F7, 2026-11-29).
  if (code.checked) {
    const refusedLater = await readPolicy();
    if (refusedLater) return refusedLater;
  }

  if (approval !== undefined) {
    // FR-30: only the set the owner was shown is sent. Anything else, however alike, is not.
    if (approval.hash !== hash) return dropped("policy_denied", "it is not the change set that was approved");
  } else if (needsApproval(writes) || code.newDependencies.length > 0) {
    // FR-37: a new dependency is the owner's to approve, whatever tier its tool is.
    return { status: "held", hash, writes: [...writes], ...(code.newDependencies.length > 0 ? { newDependencies: code.newDependencies } : {}) };
  }

  const done: CommittedWrite[] = [];
  for (const write of writes) {
    // Nothing made by this commit and nothing sent that might have been: that is a set dropped whole.
    const stopped = (error: ExecWardError, sent = false): CommitOutcome =>
      !sent && done.every((made) => made.alreadyMade) ? { status: "dropped", error } : { status: "stopped", hash, done, failedAt: write.index, error };
    // FR-17: a switch thrown while the set is being committed stops it before the next write.
    if (deps.control) {
      let off: ExecWardError | undefined;
      try {
        off = await deps.control(write.path);
      } catch {
        off = { code: "code_mode_off", message: "the control state is unavailable, so nothing more is written" };
      }
      if (off) return stopped({ code: off.code === "code_mode_off" ? "code_mode_off" : "policy_denied", message: `write ${write.index} of ${writes.length} was not made: ${off.message}` });
    }
    const record = current.get(write.path);
    if (record === undefined) return stopped({ code: "policy_denied", message: `write ${write.index} of ${writes.length} was not made: its tool has no policy record` });
    // And again now, at the moment of sending: a held set may be days old, and a name in its
    // arguments may point somewhere else by now.
    const refused = await outsideGrant(write, record);
    if (refused) return stopped({ code: "policy_denied", message: `write ${write.index} of ${writes.length} was not made: ${refused.message}` });
    // FR-15: has this exact write been sent before, by this project, in the last day?
    let state: Awaited<ReturnType<WriteLedger["begin"]>>;
    try {
      state = await ledger.begin(write);
    } catch {
      return stopped({ code: "policy_denied", message: `write ${write.index} of ${writes.length} was not made: the record of earlier writes is unavailable` });
    }
    if (state === "made") {
      // An earlier run made it. It is not made twice, and the rest of the set carries on.
      done.push({ index: write.index, path: write.path, resultBytes: 0, alreadyMade: true });
      continue;
    }
    if (state === "unknown") {
      return stopped({
        code: "upstream_error",
        message: `write ${write.index} of ${writes.length}, to "${write.path}", was not sent: an earlier run sent this same write and got no answer, so it may already have been made. It is not sent again for a day. Read the current state before deciding what to write`,
      });
    }
    // Asking the ledger waits on the database. A switch thrown during that wait must still stop
    // this write, so the switches are asked again at the last moment, and the ledger is told
    // the write was not sent after all (review finding F2 of the second pass, 2026-11-29).
    if (deps.control) {
      let off: ExecWardError | undefined;
      try {
        off = await deps.control(write.path);
      } catch {
        off = { code: "code_mode_off", message: "the control state is unavailable, so nothing more is written" };
      }
      if (off) {
        await ledger.unsent(write).catch(() => undefined);
        return stopped({ code: off.code === "code_mode_off" ? "code_mode_off" : "policy_denied", message: `write ${write.index} of ${writes.length} was not made: ${off.message}` });
      }
    }
    // The door and the ledger were waited on, and an earlier write may have taken its time. A
    // tool's record taken away or changed meanwhile must stop this write, as a thrown switch
    // does: the policy and the definitions are read once more, now (finding F3).
    const stale = await readPolicy();
    const fresh = current.get(write.path);
    if ((stale && stale.status === "dropped") || fresh === undefined) {
      await ledger.unsent(write).catch(() => undefined);
      const why = stale && stale.status === "dropped" ? stale.error : ({ code: "policy_denied", message: "its tool has no policy record" } as const);
      // Earlier writes of this set may have been made, so the words for a set dropped whole are
      // not repeated here (finding F7 of the review of the fixes).
      const ended = stopped({ code: why.code, message: `write ${write.index} of ${writes.length} was not made: ${why.message.replace(DROPPED_WHOLE, "")}` });
      return stale && stale.status === "dropped" && stale.tool !== undefined ? ({ ...ended, tool: stale.tool } as CommitOutcome) : ended;
    }
    // That reading waited on the database. A switch thrown meanwhile must still stop this write,
    // so the switches are the last thing asked: nothing is awaited between this and the send
    // (finding F1 of the review of the fixes, 2026-11-30).
    if (deps.control) {
      let off: ExecWardError | undefined;
      try {
        off = await deps.control(write.path);
      } catch {
        off = { code: "code_mode_off", message: "the control state is unavailable, so nothing more is written" };
      }
      if (off) {
        await ledger.unsent(write).catch(() => undefined);
        return stopped({ code: off.code === "code_mode_off" ? "code_mode_off" : "policy_denied", message: `write ${write.index} of ${writes.length} was not made: ${off.message}` });
      }
    }
    let result: unknown;
    try {
      // Exactly the text that was checked and hashed, and nothing the script can still reach.
      result = await deps.door.send({ record: fresh, args: JSON.parse(write.argsJson) as unknown, targets: write.targets ?? [] });
    } catch {
      // The upstream's own words are untrusted and are not passed on. Whether the write was
      // made is not known: a call can fail after the other side has acted on it.
      return stopped({ code: "upstream_error", message: `write ${write.index} of ${writes.length}, to "${write.path}", failed; it may or may not have been made, and no later write was sent` }, true);
    }
    // If this mark cannot be kept, a later run finds the write sent and unanswered, and does not repeat it.
    await ledger.made(write).catch(() => undefined);
    let resultBytes: number;
    try {
      resultBytes = new TextEncoder().encode(JSON.stringify(result) ?? "").length;
    } catch {
      resultBytes = 0;
    }
    done.push({ index: write.index, path: write.path, resultBytes });
  }
  return { status: "committed", hash, done };
}
