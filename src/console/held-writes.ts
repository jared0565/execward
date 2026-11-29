/**
 * Asking what became of a held change set (task 3.1.6, FR-26).
 *
 * A run whose writes need the owner's approval ends as `paused`, with the ID of
 * the item in the owner's queue. Later the same caller can ask, from a script,
 * what the owner decided. The ID is the only thing presented, so everything
 * about it matters:
 *
 *   - It is random and long. The queue refuses to hold a set under a short one.
 *   - It answers only the user it was given to, asking for the same project.
 *   - It stops answering a set time after the set was held.
 *   - It never counts as sign-in: the caller is already signed in, and the ID
 *     only chooses which of that caller's own held sets is described.
 *
 * Every way of being wrong gets the same answer, word for word: an ID that
 * never existed, one that belongs to someone else, one for another project and
 * one that has lapsed cannot be told apart, so asking teaches nothing.
 *
 * The answer holds a status and counts. It never holds what was written.
 */
import type { EscalationItem, EscalationStore } from "./escalations";

/** How long after a set was held its ID still answers. */
export const HELD_ID_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** The shortest ID a held set may be kept under: 22 characters, as a random 128-bit value takes in base 64. */
export const HELD_ID_MIN_CHARS = 22;
const HELD_ID_MAX_CHARS = 100;

/** Who a held set was held for. The project is the item's own. */
export interface HeldFor {
  readonly user: string;
}

export type HeldAnswer =
  /** No such held set, for this caller. Deliberately says nothing more. */
  | { readonly status: "unknown"; readonly note: string }
  | { readonly status: "waiting"; readonly planned: number; readonly note: string }
  | { readonly status: "rejected"; readonly planned: number; readonly note: string }
  | { readonly status: "expired"; readonly planned: number; readonly note: string }
  | {
      readonly status: "approved";
      readonly planned: number;
      /** Writes sent and accepted. */
      readonly made: number;
      /** Writes an earlier run had already made, so not sent again. */
      readonly alreadyMade: number;
      /** `all`: every write is made. `some`: sending stopped part-way. `none`: a check failed and nothing was sent. `not_known`: the outcome was not kept. */
      readonly sent: "all" | "some" | "none" | "not_known";
      /** The write sending stopped at. It may or may not have been made. */
      readonly failedAt?: number;
      readonly note: string;
    };

export const UNKNOWN_HELD: HeldAnswer = {
  status: "unknown",
  note: "No held set of writes answers to that ID for this caller and project. An ID answers only the caller it was given to, for the project it was held in, and for seven days.",
};

const NOTES = {
  waiting: "The owner has not decided yet. Nothing has been written. Do not ask for the writes again.",
  rejected: "The owner rejected the set. Nothing was written.",
  expired: "The owner did not answer in time, so the set was closed. Nothing was written.",
  all: "The owner approved the set and every write is made. Read the current state to see the results: this answer does not hold them.",
  some: "The owner approved the set, but sending stopped part-way. The writes before the one named were made; that one may or may not have been; none after it was sent. Read the current state before writing anything more.",
  none: "The owner approved the set, but a check failed when it was read again, so nothing was written.",
  not_known: "The owner approved the set, but what was sent was not recorded here. Read the current state before writing anything more.",
} as const;

function wellFormed(id: unknown): id is string {
  return typeof id === "string" && id.length >= HELD_ID_MIN_CHARS && id.length <= HELD_ID_MAX_CHARS && /^[A-Za-z0-9_-]+$/.test(id);
}

function describe(item: EscalationItem, planned: number): HeldAnswer {
  if (item.status === "open") return { status: "waiting", planned, note: NOTES.waiting };
  if (item.status === "expired") return { status: "expired", planned, note: NOTES.expired };
  if (item.resolution?.optionId === "reject") return { status: "rejected", planned, note: NOTES.rejected };
  const result = item.changeSet?.result;
  // No outcome kept, or one that says the sending broke with no record of what was sent.
  if (result === undefined || result.unknown === true) return { status: "approved", planned, made: 0, alreadyMade: 0, sent: "not_known", note: NOTES.not_known };
  const sent = result.status === "committed" ? "all" : result.status === "stopped" ? "some" : "none";
  return { status: "approved", planned, made: result.made, alreadyMade: result.alreadyMade, sent, ...(result.failedAt === undefined ? {} : { failedAt: result.failedAt }), note: NOTES[sent] };
}

/**
 * Answers one caller's question about one ID. `asker` must come from the
 * caller's sign-in and the run's own project, never from what the script sent.
 * It never throws: a store that cannot be read is answered as `unknown`.
 */
export function heldWritesLookup(store: Pick<EscalationStore, "get">, now: () => number): (id: unknown, asker: { readonly user: string; readonly project: string }) => Promise<HeldAnswer> {
  return async (id, asker) => {
    if (!wellFormed(id)) return UNKNOWN_HELD;
    let item: EscalationItem | undefined;
    try {
      item = await store.get(id);
    } catch {
      return UNKNOWN_HELD;
    }
    const held = item?.changeSet;
    if (item === undefined || held === undefined || item.trigger !== "tier2_action") return UNKNOWN_HELD;
    // Held for nobody is held for nobody: an item with no user on it answers no one.
    if (item.heldFor === undefined || asker.user === "" || item.heldFor.user !== asker.user) return UNKNOWN_HELD;
    if (item.project !== asker.project) return UNKNOWN_HELD;
    const age = now() - item.createdAt;
    if (!(age >= 0 && age <= HELD_ID_LIFETIME_MS)) return UNKNOWN_HELD;
    return describe(item, held.writes.length);
  };
}
