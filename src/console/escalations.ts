/**
 * The escalation queue (tasks 1.6.6, 1.6.8, 1.6.9; FR-44, FR-46).
 *
 * One queue holds everything that needs a person. Each item carries the run
 * report and up to four options, built here from a fixed menu per trigger and
 * ranked safest first. One is recommended, by a rule that is shown. A model
 * never writes an option.
 *
 * The safe action is taken at once, when the item is raised: a security
 * exception pauses its project there and then. An item nobody answers by its
 * time limit is closed in its safe state. Nothing is ever approved by default.
 */
import type { AuditLog } from "../audit/log";
import type { PlannedWrite } from "../broker/change-set";
import type { CommitOutcome } from "../broker/commit";
import { RETENTION } from "../limits";
import type { Escalation } from "../code-tool/attempts";
import type { RunReport } from "../contracts/code-tool";
import type { ExecWardError } from "../contracts/errors";
import type { CheckedFigure } from "../verify/cross-check";
import { changeControl, ConsoleChangeError, requireOwner, type Principal } from "./console";
import type { ControlStore } from "./control";
import { HELD_ID_MIN_CHARS, type HeldFor } from "./held-writes";

export type Trigger = "security_exception" | "definition_changed" | "tier2_action" | "cross_check_disagreement" | "repeated_failure" | "unusual_values" | "reviewer_check_failed";

export interface EscalationOption {
  readonly id: string;
  readonly label: string;
  /** What choosing it does. */
  readonly effect: string;
  readonly reversible: boolean;
  /** A written reason is required to choose it. */
  readonly needsReason?: boolean;
}

/** Facts the recommendation rules read. All optional; a missing fact gets the cautious answer. */
export interface EscalationContext {
  readonly toolPath?: string;
  readonly taskType?: "bounded_tool_heavy" | "exploratory";
  readonly everyCheckPassed?: boolean;
  readonly destinationKnown?: boolean;
  readonly deterministicResultExists?: boolean;
  readonly wordingOnlyAndScanClean?: boolean;
}

interface TriggerSpec {
  /** Safest first. At most four. */
  readonly options: readonly EscalationOption[];
  readonly safeAction: string;
  /** How long an item waits for an answer. `null`: it never expires. */
  readonly expiresAfterMs: number | null;
  /** Urgent items notify at once and are never batched into the digest. */
  readonly urgent: boolean;
  readonly reminderEveryMs: number | null;
  recommend(context: EscalationContext): { readonly optionId: string; readonly rule: string };
}

const HOUR = 60 * 60 * 1000;

/** An approval of a tier-2 action is valid this long; after that, checks re-run before it is applied (FR-46). */
export const APPROVAL_VALID_MS = 15 * 60 * 1000;

/** The PRD's options table and time-limits table, as data. */
export const ESCALATION_MENU: Readonly<Record<Trigger, TriggerSpec>> = {
  security_exception: {
    options: [
      { id: "keep_paused", label: "Keep paused and open the incident runbook", effect: "The project stays paused.", reversible: true },
      { id: "block_tool", label: "Block the tool or server", effect: "The tool is blocked and the project resumes.", reversible: true },
      { id: "revoke_then_resume", label: "Revoke credentials, then resume", effect: "You revoke the credential yourself; the project then resumes.", reversible: false },
      { id: "false_positive", label: "Mark as a false positive and resume", effect: "The project resumes with nothing changed.", reversible: true, needsReason: true },
    ],
    safeAction: "Project paused at once",
    expiresAfterMs: null,
    urgent: true,
    reminderEveryMs: HOUR,
    recommend: () => ({ optionId: "keep_paused", rule: "Keep paused, always. A false positive is never recommended." }),
  },
  definition_changed: {
    options: [
      { id: "block", label: "Block the tool", effect: "The tool stays blocked.", reversible: true },
      { id: "remove_server", label: "Remove the server", effect: "The tool stays blocked; you remove the server yourself.", reversible: false },
      { id: "keep_old_pin", label: "Keep the old pinned version, if the server supports it", effect: "The tool stays blocked until the server offers the pinned version.", reversible: true },
      { id: "approve_new", label: "Approve the new definition after reading the diff", effect: "The tool is unblocked; you approve the new definition yourself.", reversible: true, needsReason: true },
    ],
    safeAction: "Tool blocked at once",
    expiresAfterMs: null,
    urgent: false,
    reminderEveryMs: 24 * HOUR,
    recommend: (context) =>
      context.wordingOnlyAndScanClean === true
        ? { optionId: "approve_new", rule: "The diff only changes wording and passed the scan." }
        : { optionId: "block", rule: "Block, unless the diff only changes wording and passed the scan." },
  },
  tier2_action: {
    options: [
      { id: "reject", label: "Reject", effect: "The action is not taken.", reversible: true },
      { id: "save_draft", label: "Save as a draft or reversible version instead", effect: "A draft is saved; nothing is sent.", reversible: true },
      { id: "approve_with_edits", label: "Approve with edits, re-checked", effect: "The edited action is checked again, then taken.", reversible: false },
      { id: "approve_as_shown", label: "Approve exactly as shown", effect: "The action is taken as shown.", reversible: false },
    ],
    safeAction: "Action held",
    expiresAfterMs: 24 * HOUR,
    urgent: true,
    reminderEveryMs: null,
    recommend: (context) =>
      context.everyCheckPassed === true && context.destinationKnown === true
        ? { optionId: "approve_as_shown", rule: "Every check passed and the destination is known." }
        : { optionId: "save_draft", rule: "Not every check passed, or the destination is not known, so the draft." },
  },
  cross_check_disagreement: {
    options: [
      { id: "discard_both", label: "Discard both results", effect: "Neither result is used.", reversible: true },
      { id: "show_both", label: "Show both figures with how each was computed", effect: "Both figures are handed over, marked as disagreeing.", reversible: true },
      { id: "rerun_stricter", label: "Re-run both with stricter assertions", effect: "Both are run again.", reversible: true },
      { id: "use_deterministic", label: "Use the deterministic result", effect: "The result computed by code is used.", reversible: true },
    ],
    safeAction: "Result held",
    expiresAfterMs: 24 * HOUR,
    urgent: false,
    reminderEveryMs: null,
    recommend: (context) =>
      context.deterministicResultExists === true
        ? { optionId: "use_deterministic", rule: "A deterministic result exists." }
        : { optionId: "rerun_stricter", rule: "No deterministic result exists, so re-run." },
  },
  repeated_failure: {
    options: [
      { id: "stop", label: "Stop", effect: "The run stays stopped.", reversible: true },
      { id: "skip_item", label: "Skip the failing item and continue", effect: "The rest of the task continues without it.", reversible: true },
      { id: "other_model", label: "Retry with a different model family", effect: "The task is tried again with another model.", reversible: true },
      { id: "direct_calls", label: "Retry with direct calls instead of a script", effect: "The task is tried again without Code Mode.", reversible: true },
    ],
    safeAction: "Run stopped",
    expiresAfterMs: 4 * HOUR,
    urgent: false,
    reminderEveryMs: null,
    recommend: (context) =>
      context.taskType === "exploratory"
        ? { optionId: "direct_calls", rule: "Direct calls for exploratory tasks." }
        : context.taskType === "bounded_tool_heavy"
          ? { optionId: "other_model", rule: "A different model for bounded tasks." }
          : { optionId: "stop", rule: "The kind of task is not known, so stop." },
  },
  unusual_values: {
    options: [
      { id: "reject_result", label: "Reject the result", effect: "The result is not used.", reversible: true },
      { id: "rerun_cross_check", label: "Re-run the cross-check", effect: "The figures are checked again.", reversible: true },
      { id: "accept_noted", label: "Accept, with the value range noted", effect: "The result is used, with a note.", reversible: true, needsReason: true },
    ],
    safeAction: "Result held",
    expiresAfterMs: 24 * HOUR,
    urgent: false,
    reminderEveryMs: null,
    recommend: () => ({ optionId: "rerun_cross_check", rule: "Re-run the cross-check." }),
  },
  // Not in the PRD's table: added with the daily check of the reviewer model (task 2.2.4, FR-45).
  // The safe state needs nothing from the owner and mends itself. The other two options are
  // recorded as the owner's wish and carried out by hand: nothing acts on them yet.
  reviewer_check_failed: {
    options: [
      {
        id: "leave_off",
        label: "Leave the reviewer off until it passes again",
        effect: "Nothing changes. Results are released as unreviewed. The reviewer is checked again each day and comes back by itself after a day that passes.",
        reversible: true,
      },
      {
        id: "other_model",
        label: "Choose a different reviewer model",
        effect: "The reviewer stays off. Your choice is recorded; setting up another model needs a change to the code, which is not automatic.",
        reversible: true,
      },
      {
        id: "back_on_now",
        label: "Switch the reviewer back on before it passes",
        effect: "Your choice is recorded. Switching it on is done by hand and is not automatic. Until then results stay unreviewed.",
        reversible: true,
        needsReason: true,
      },
    ],
    safeAction: "Reviewer switched off",
    expiresAfterMs: 24 * HOUR,
    urgent: false,
    reminderEveryMs: null,
    recommend: () => ({ optionId: "leave_off", rule: "The reviewer model gave wrong verdicts on known cases two days running." }),
  },
};

/** The options offered on a held change set. The other two in the PRD's table are not built: see docs/decisions/3.1.4-approval.md. */
export const HELD_SET_OPTIONS: readonly string[] = ["reject", "approve_as_shown"];

/** What became of a held change set once the owner approved it. Counts and codes: never an argument. */
/** What a changed-definition item says it did when it was not told which tool changed. */
export const NOT_BLOCKED = "Tool not blocked: its name was not passed on. Each call to it is refused while its definition differs";

export interface HeldSetResult {
  readonly status: Exclude<CommitOutcome["status"], "held">;
  readonly at: number;
  /** Writes sent and accepted by this commit. */
  readonly made: number;
  /** Writes an earlier run had already made, so not sent again (FR-15). */
  readonly alreadyMade: number;
  readonly failedAt?: number;
  readonly errorCode?: string;
  /**
   * The code that sends the set broke in a way that left no record of what was sent. Then
   * nothing above says what was written: any of the writes may or may not have been made.
   */
  readonly unknown?: true;
}

/**
 * A change set waiting for the owner (FR-11, task 3.1.4): the writes exactly as
 * they were checked and will be sent, and the hash an approval must name (FR-30).
 */
export interface HeldChangeSet {
  readonly hash: string;
  readonly writes: readonly PlannedWrite[];
  /** The dependencies the set adds or changes, as `npm:name` (FR-37). */
  readonly newDependencies?: readonly string[];
  readonly result?: HeldSetResult;
}

export interface EscalationItem {
  readonly id: string;
  readonly trigger: Trigger;
  readonly project: string;
  readonly createdAt: number;
  readonly urgent: boolean;
  readonly status: "open" | "resolved" | "expired";
  readonly runId?: string;
  readonly error?: ExecWardError;
  readonly report?: RunReport;
  readonly context: EscalationContext;
  /** For a cross-check disagreement: every figure the run declared, with both values (FR-43). */
  readonly figures?: readonly CheckedFigure[];
  /** For a tier-2 action: the writes that wait, and later what became of them. */
  readonly changeSet?: HeldChangeSet;
  /** Whose run the set was held for. Only that user may ask what became of it (FR-26, task 3.1.6). */
  readonly heldFor?: HeldFor;
  readonly options: readonly EscalationOption[];
  readonly recommended: { readonly optionId: string; readonly rule: string };
  readonly safeAction: string;
  readonly expiresAt: number | null;
  /** The owner looked and chose to leave it as it is. The item stays open. */
  readonly acknowledgedAt?: number;
  /**
   * A security item only: the project was already paused, by the owner's own hand, when
   * this item was raised. Closing the item then leaves the project paused.
   */
  readonly ownerPaused?: true;
  readonly resolution?: { readonly optionId: string; readonly by: string; readonly at: number; readonly reason?: string };
}

export interface EscalationStore {
  put(item: EscalationItem): Promise<void>;
  /**
   * Stores `item` in place of the one with its ID, but only if that one is still open, and
   * says whether it did. One statement decides: of two requests closing the same item at
   * once, one gets `true`. Every decision that ends an item goes through here.
   */
  close(item: EscalationItem): Promise<boolean>;
  get(id: string): Promise<EscalationItem | undefined>;
  all(): Promise<EscalationItem[]>;
  /** Removes one item for good: one past its keeping time, or one of a project whose records are being deleted. */
  remove(id: string): Promise<void>;
}

export function memoryEscalationStore(): EscalationStore & { readonly items: Map<string, EscalationItem> } {
  const items = new Map<string, EscalationItem>();
  return {
    items,
    put: async (item) => void items.set(item.id, item),
    close: async (item) => {
      if (items.get(item.id)?.status !== "open") return false;
      items.set(item.id, item);
      return true;
    },
    get: async (id) => items.get(id),
    all: async () => [...items.values()],
    remove: async (id) => void items.delete(id),
  };
}

/**
 * Removes closed items raised more than `keepDays` ago and returns how many (the owner's
 * decision of 2026-11-27). An item can hold an error's words, a run report and figures, so
 * it is kept no longer than the audit log keeps an entry. An open item is never removed:
 * it is still waiting for the owner.
 */
export async function trimEscalations(store: Pick<EscalationStore, "all" | "remove">, now: number, keepDays: number = RETENTION.recordDays): Promise<number> {
  const before = now - keepDays * 24 * HOUR;
  let removed = 0;
  for (const item of await store.all()) {
    if (item.status === "open" || item.createdAt >= before) continue;
    await store.remove(item.id);
    removed += 1;
  }
  return removed;
}

/** A choice made this often is offered back as a rule. It is never adopted on its own (FR-46). */
export const PROPOSAL_AFTER_CHOICES = 3;

export interface RuleProposal {
  readonly trigger: Trigger;
  readonly optionId: string;
  readonly toolPath?: string;
  readonly timesChosen: number;
  readonly proposal: string;
}

export interface RaiseInput {
  readonly trigger: Trigger;
  readonly project: string;
  readonly runId?: string;
  readonly error?: ExecWardError;
  readonly report?: RunReport;
  readonly context?: EscalationContext;
  readonly figures?: readonly CheckedFigure[];
  /** For `tier2_action`: the checked set and its hash. */
  readonly changeSet?: { readonly hash: string; readonly writes: readonly PlannedWrite[]; readonly newDependencies?: readonly string[] };
  /** For a held change set: the signed-in user whose run asked for it. */
  readonly heldFor?: HeldFor;
}

/** Sends a held set the owner approved. It must re-run every check and never throw. */
export type HeldSetCommitter = (held: { readonly project: string; readonly runId: string; readonly hash: string; readonly writes: readonly PlannedWrite[] }) => Promise<CommitOutcome>;

export interface EscalationQueue {
  raise(input: RaiseInput): Promise<EscalationItem>;
  list(principal: Principal): Promise<EscalationItem[]>;
  /**
   * `shownHash`: for approving a held change set, the hash of the set the owner
   * was shown. It must be the stored set's hash (FR-30).
   */
  resolve(principal: Principal, id: string, optionId: string, reason?: string, shownHash?: string): Promise<EscalationItem>;
  /** Closes items past their time limit, in their safe state. Run on a schedule. */
  expire(): Promise<EscalationItem[]>;
  /** Choices repeated often enough to be offered as rules. Listing them changes nothing. */
  proposals(principal: Principal): Promise<RuleProposal[]>;
}

export interface EscalationDeps {
  readonly store: EscalationStore;
  readonly control: ControlStore;
  readonly audit: AuditLog;
  readonly now: () => number;
  /** Must be random: the ID appears in a link sent by email. */
  readonly newId: () => string;
  /** Told about each new item, for notifications. A failure here never loses the item. */
  readonly onRaised?: (item: EscalationItem) => void | Promise<void>;
  /**
   * Sends a held change set once the owner has approved it (task 3.1.4). Without
   * it a held set can be rejected or left to expire, and never approved.
   */
  readonly commitHeldSet?: HeldSetCommitter;
}

/** Which trigger a closed task belongs to. `undefined`: it is not a matter for the queue. */
export function triggerFor(escalation: Escalation): Trigger | undefined {
  if (escalation.error.code === "definition_changed") return "definition_changed";
  if (escalation.reason === "security") return "security_exception";
  // A switch the owner threw is not news to the owner.
  if (escalation.error.code === "code_mode_off") return undefined;
  return "repeated_failure";
}

export function escalationQueue(deps: EscalationDeps): EscalationQueue {
  const log = (kind: string, item: EscalationItem, body: Record<string, unknown>): Promise<unknown> =>
    deps.audit
      .record({ kind, runId: item.runId ?? `escalation-${item.id}`, project: item.project, security: item.trigger === "security_exception", body: { escalation: item.id, trigger: item.trigger, ...body } })
      .catch(() => undefined);
  const system = { control: deps.control, audit: deps.audit };

  return {
    async raise(input) {
      const spec = ESCALATION_MENU[input.trigger];
      // One open item per run and trigger: a run that is reported twice is one matter.
      if (input.runId !== undefined) {
        const existing = (await deps.store.all()).find((item) => item.status === "open" && item.runId === input.runId && item.trigger === input.trigger);
        if (existing) return existing;
      }
      const context = input.context ?? {};
      const now = deps.now();
      const held = input.trigger === "tier2_action" ? input.changeSet : undefined;
      // A held set can be rejected or approved as shown. A draft or an edited version cannot be made yet.
      const options = held === undefined ? spec.options : spec.options.filter((option) => HELD_SET_OPTIONS.includes(option.id));
      const suggested = spec.recommend(context);
      const recommended = options.some((option) => option.id === suggested.optionId)
        ? suggested
        : { optionId: "reject", rule: "Reject, unless you have read every call shown and know where each one goes. ExecWard cannot tell that for you, and cannot save a draft yet." };
      const id = deps.newId();
      // FR-26: the ID of a held set is handed to the model, so it must not be one that can be guessed.
      if (held !== undefined && id.length < HELD_ID_MIN_CHARS) throw new Error("a held change set needs a long random ID");
      const item: EscalationItem = {
        id,
        trigger: input.trigger,
        project: input.project,
        createdAt: now,
        urgent: spec.urgent,
        status: "open",
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.error === undefined ? {} : { error: input.error }),
        ...(input.report === undefined ? {} : { report: input.report }),
        ...(input.figures === undefined ? {} : { figures: input.figures }),
        ...(held === undefined ? {} : { changeSet: { hash: held.hash, writes: held.writes.map((write) => ({ ...write })), ...(held.newDependencies?.length ? { newDependencies: [...held.newDependencies] } : {}) } }),
        ...(held === undefined || input.heldFor === undefined ? {} : { heldFor: { user: input.heldFor.user } }),
        context,
        options,
        recommended,
        // An item must not say a tool was blocked when it was not told which tool
        // (review of the door for writes, finding F8, 2026-11-29).
        safeAction: input.trigger === "definition_changed" && context.toolPath === undefined ? NOT_BLOCKED : spec.safeAction,
        expiresAt: spec.expiresAfterMs === null ? null : now + spec.expiresAfterMs,
      };

      // The safe action comes first, before the item is even stored: it must not depend on the queue working.
      let ownerPaused = false;
      if (input.trigger === "security_exception") {
        let already = false;
        await changeControl(system, { action: "pause_project", by: "execward", reason: `security exception ${item.id}`, project: input.project }, (state) => {
          already = state.pausedProjects.includes(input.project);
          return already ? undefined : { ...state, pausedProjects: [...state.pausedProjects, input.project] };
        });
        // The project was paused before this item paused it. If no open security item accounts
        // for that pause, the owner set it by hand, and closing this item must not end it
        // (review finding F1 of the third pass, 2026-11-29).
        if (already) {
          try {
            const others = (await deps.store.all()).filter((other) => other.status === "open" && other.trigger === "security_exception" && other.project === input.project);
            ownerPaused = others.length === 0 || others.some((other) => other.ownerPaused === true);
          } catch {
            // Not known whose pause it is. Then it is kept: the owner can end it from the switches.
            ownerPaused = true;
          }
        }
      }
      const toolPath = context.toolPath;
      if (input.trigger === "definition_changed" && toolPath !== undefined) {
        await blockChangedTool(system, toolPath, `definition changed, ${item.id}`);
      }

      const kept: EscalationItem = ownerPaused ? { ...item, ownerPaused: true } : item;
      await deps.store.put(kept);
      await log("escalation_raised", kept, { safeAction: kept.safeAction, recommended: kept.recommended.optionId });
      try {
        await deps.onRaised?.(kept);
      } catch {
        // The item is in the queue whether or not anyone could be told.
      }
      return kept;
    },

    async list(principal) {
      requireOwner(principal, deps.now());
      // Urgent first, then oldest first.
      return (await deps.store.all()).filter((item) => item.status === "open").sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt);
    },

    async resolve(principal, id, optionId, reason, shownHash) {
      requireOwner(principal, deps.now());
      const item = await deps.store.get(id);
      if (item === undefined) throw new ConsoleChangeError("there is no such item");
      if (item.status !== "open") throw new ConsoleChangeError(`this item is already ${item.status}`);
      const option = item.options.find((candidate) => candidate.id === optionId);
      // Only the options the server built can be chosen.
      if (option === undefined) throw new ConsoleChangeError("that is not one of this item's options");
      const why = reason?.trim().slice(0, 500);
      if (option.needsReason === true && (why === undefined || why === "")) throw new ConsoleChangeError("this option needs a written reason");
      const by = principal.id;
      const change = { by, reason: `escalation ${item.id}: ${option.id}`, project: item.project };

      if (item.trigger === "security_exception" && option.id === "keep_paused") {
        const acknowledged: EscalationItem = { ...item, acknowledgedAt: deps.now() };
        // Still open after this, so it is stored only if nobody closed it meanwhile.
        if (!(await deps.store.close(acknowledged))) throw new ConsoleChangeError("this item was closed by another request while this one was being made. Reload the page");
        await log("escalation_acknowledged", acknowledged, { by });
        return acknowledged;
      }

      const toolPath = item.context.toolPath;
      if (item.trigger === "security_exception" && option.id === "block_tool" && toolPath === undefined) throw new ConsoleChangeError("this item does not name a tool to block");
      // What the choice does to the owner's switches. Done only AFTER this request has won the
      // closing of the item, so a request that lost changes nothing. As first built the switches
      // were changed first: a request that then lost had already ended a pause (review finding
      // F3 of the second pass, 2026-11-29). If a switch cannot be changed now, the item is closed
      // and the project stays paused or the tool blocked, which is the safe way to be wrong.
      const applySwitches = async (): Promise<void> => {
        if (item.trigger === "security_exception") {
          if (option.id === "block_tool" && toolPath !== undefined) {
            await changeControl(system, { ...change, action: "block_tool" }, (state) => (state.blockedTools.includes(toolPath) ? undefined : { ...state, blockedTools: [...state.blockedTools, toolPath] }));
          }
          // Every remaining choice ends the pause, unless another security exception for the
          // same project is still waiting: the pause is that one's too.
          const others = (await deps.store.all()).some((other) => other.id !== item.id && other.status === "open" && other.trigger === "security_exception" && other.project === item.project);
          // Nor is a pause the owner set by hand before this item was raised ended by closing it.
          if (!others && item.ownerPaused !== true) {
            await changeControl(system, { ...change, action: "resume_project" }, (state) =>
              state.pausedProjects.includes(item.project) ? { ...state, pausedProjects: state.pausedProjects.filter((project) => project !== item.project) } : undefined,
            );
          }
        }
        if (item.trigger === "definition_changed" && option.id === "approve_new" && toolPath !== undefined) {
          await changeControl(system, { ...change, action: "unblock_tool" }, (state) =>
            state.blockedTools.includes(toolPath) ? { ...state, blockedTools: state.blockedTools.filter((path) => path !== toolPath) } : undefined,
          );
        }
      };

      // FR-11, FR-30: approving a held change set. Everything that can refuse it without
      // sending anything is asked first, so a refusal here leaves the item open.
      const approving = item.trigger === "tier2_action" && option.id !== "reject";
      const held = item.changeSet;
      const commit = deps.commitHeldSet;
      if (approving) {
        if (held === undefined) throw new ConsoleChangeError("this item holds no change set, so there is nothing to approve");
        if (commit === undefined) throw new ConsoleChangeError("a change set cannot be sent from here yet; it can be rejected");
        // What the owner read is what is approved. A page showing an older or a different set is refused.
        if (shownHash === undefined || shownHash !== held.hash) throw new ConsoleChangeError("the change set shown is not the one stored. Reload the page and read it again");
        // The time limit is kept here, not only by the job that closes old items: if that job
        // is late or fails, a set past its time is still not sent (review finding F1, 2026-11-29).
        if (item.expiresAt !== null && item.expiresAt <= deps.now()) throw new ConsoleChangeError("this change set's time ran out, so it can no longer be approved. Nothing was sent. It can be rejected, or asked for again");
      }

      const resolved: EscalationItem = { ...item, status: "resolved", resolution: { optionId: option.id, by, at: deps.now(), ...(why ? { reason: why } : {}) } };
      // Closed before anything is sent: an approval is used once, whatever comes of it. And closed
      // only if still open: if a rejection, an expiry or another approval got there first, this
      // one sends nothing (review finding F2, 2026-11-29).
      if (!(await deps.store.close(resolved))) throw new ConsoleChangeError("this item was closed by another request while this one was being made. Nothing was sent by this one. Reload the page");
      const resolution = { optionId: option.id, by, ...(why ? { reason: why } : {}), recommended: item.recommended.optionId, ...(held === undefined ? {} : { changeSetHash: held.hash }) };
      if (!approving || held === undefined || commit === undefined) {
        await log("escalation_resolved", resolved, resolution);
        try {
          await applySwitches();
        } catch {
          throw new ConsoleChangeError("the item was closed, but the switch it should have changed could not be changed. The project is still paused, or the tool still blocked. Change it from the switches above");
        }
        return resolved;
      }

      let outcome: CommitOutcome;
      // The approval is in the audit log before anything is sent, as a run's own set is. If it
      // cannot be written, nothing is sent (review finding F8 of the second pass, 2026-11-29).
      let onRecord = true;
      try {
        await deps.audit.record({ kind: "escalation_resolved", runId: item.runId ?? `escalation-${item.id}`, project: item.project, security: false, body: { escalation: item.id, trigger: item.trigger, ...resolution } });
      } catch {
        onRecord = false;
      }
      if (!onRecord) {
        outcome = { status: "dropped", error: { code: "policy_denied", message: "the change set was dropped and nothing was written: the audit log is unavailable" } };
      } else
      try {
        // The committer reads each tool's policy and definition again and works the hash out
        // again from the stored writes. However old the item is, nothing is sent on the
        // strength of the checks made when it was raised (FR-46).
        outcome = await commit({ project: item.project, runId: item.runId ?? `escalation-${item.id}`, hash: held.hash, writes: held.writes });
      } catch {
        // A committer must not throw. One that did may have sent any number of writes first, so
        // nothing is claimed: not "nothing was written", and not where it stopped (review finding
        // F7 of the third pass, and F7 of the review of task 3.1.3, 2026-11-29).
        const unknown: HeldSetResult = { status: "stopped", at: deps.now(), made: 0, alreadyMade: 0, errorCode: "sandbox_fault", unknown: true };
        const unfinished: EscalationItem = { ...resolved, changeSet: { ...held, result: unknown } };
        await deps.store.put(unfinished).catch(() => undefined);
        await log("change_set_committed", unfinished, { by, changeSetHash: held.hash, planned: held.writes.length, outcome: "not_known", errorCode: "sandbox_fault" });
        return unfinished;
      }
      // An approved set is never handed back as waiting: that would be an approval that did nothing.
      const status: HeldSetResult["status"] = outcome.status === "held" ? "dropped" : outcome.status;
      const done = outcome.status === "committed" || outcome.status === "stopped" ? outcome.done : [];
      const alreadyMade = done.filter((write) => write.alreadyMade === true).length;
      const errorCode = outcome.status === "dropped" || outcome.status === "stopped" ? outcome.error.code : outcome.status === "held" ? "policy_denied" : undefined;
      const result: HeldSetResult = {
        status,
        at: deps.now(),
        made: done.length - alreadyMade,
        alreadyMade,
        ...(outcome.status === "stopped" ? { failedAt: outcome.failedAt } : {}),
        ...(errorCode === undefined ? {} : { errorCode }),
      };
      const finished: EscalationItem = { ...resolved, changeSet: { ...held, result } };
      // If this cannot be kept the audit entry below still says what happened.
      await deps.store.put(finished).catch(() => undefined);
      await log("change_set_committed", finished, {
        by,
        changeSetHash: held.hash,
        planned: held.writes.length,
        outcome: status,
        done: done.map((write) => ({ index: write.index, path: write.path, ...(write.alreadyMade === true ? { alreadyMade: true } : {}) })),
        ...(result.failedAt === undefined ? {} : { failedAt: result.failedAt }),
        ...(errorCode === undefined ? {} : { errorCode }),
      });
      return finished;
    },

    async expire() {
      const now = deps.now();
      const expired: EscalationItem[] = [];
      for (const item of await deps.store.all()) {
        if (item.status !== "open" || item.expiresAt === null || item.expiresAt > now) continue;
        // The safe action was taken when the item was raised. Expiry only closes it, in that state.
        const closed: EscalationItem = { ...item, status: "expired" };
        // Only if still open: an item the owner decided a moment ago is not marked expired over that.
        if (!(await deps.store.close(closed))) continue;
        await log("escalation_expired", closed, { safeAction: item.safeAction });
        expired.push(closed);
      }
      return expired;
    },

    async proposals(principal) {
      requireOwner(principal, deps.now());
      const counts = new Map<string, RuleProposal>();
      for (const item of await deps.store.all()) {
        if (item.status !== "resolved" || item.resolution === undefined) continue;
        // A security exception is judged each time. It is never turned into a rule.
        if (item.trigger === "security_exception") continue;
        // Nor is an approval: each change set is read and approved by a person (FR-30).
        if (item.trigger === "tier2_action") continue;
        const toolPath = item.context.toolPath;
        const key = `${item.trigger}|${item.resolution.optionId}|${toolPath ?? ""}`;
        const label = item.options.find((option) => option.id === item.resolution?.optionId)?.label ?? item.resolution.optionId;
        const seen = counts.get(key);
        const timesChosen = (seen?.timesChosen ?? 0) + 1;
        counts.set(key, {
          trigger: item.trigger,
          optionId: item.resolution.optionId,
          ...(toolPath === undefined ? {} : { toolPath }),
          timesChosen,
          proposal: `You chose "${label}" ${timesChosen} times${toolPath === undefined ? "" : ` for ${toolPath}`}. Make it a rule?`,
        });
      }
      return [...counts.values()].filter((proposal) => proposal.timesChosen >= PROPOSAL_AFTER_CHOICES);
    },
  };
}

/** Sends a task closed by the code tool to the queue. For `attemptGate`'s `onEscalate`. */
/**
 * Blocks a tool whose definition no longer matches its pin, until the owner reviews it.
 * Blocking twice changes nothing. It is its own step, apart from raising an item, because
 * only the first failure in a project raises one: a second tool found changed at the same
 * moment must still be blocked (finding F4 of the review of the fixes, 2026-11-30).
 * `toolPath` must come from the broker or the committer as a field, never from an error's words.
 */
export async function blockChangedTool(deps: Pick<EscalationDeps, "control" | "audit">, toolPath: string, reason: string): Promise<void> {
  await changeControl(deps, { action: "block_tool", by: "execward", reason }, (state) => (state.blockedTools.includes(toolPath) ? undefined : { ...state, blockedTools: [...state.blockedTools, toolPath] }));
}

export function escalationHook(queue: EscalationQueue, project: string, context: EscalationContext = {}): (escalation: Escalation) => Promise<void> {
  return async (escalation) => {
    const trigger = triggerFor(escalation);
    if (trigger === undefined) return;
    // Awaited: the project is paused before the reply that caused it is handed over.
    // The tool a run was refused at comes with the escalation, and is passed on unless the caller named one.
    const named = escalation.tool !== undefined && context.toolPath === undefined ? { ...context, toolPath: escalation.tool } : context;
    await queue.raise({ trigger, project, runId: escalation.runId, error: escalation.error, context: named });
  };
}
