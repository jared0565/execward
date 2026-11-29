/**
 * The write ledger (task 3.1.7, FR-15): what makes a write safe to try again.
 *
 * A model whose run failed will often send the same script again. Without a
 * record, every write the first run made would be made a second time. So each
 * write has a key worked out from the project, the tool and the exact
 * arguments, and before a write is sent the ledger is asked about that key:
 *
 *   - `new`      nobody has sent this write in the last day. This run may.
 *   - `made`     an earlier run sent it and the tool accepted it. It is not
 *                sent again, and the rest of the set carries on.
 *   - `unknown`  an earlier run sent it and never heard back. Whether it was
 *                made is not known, so it is not sent again and the set stops.
 *
 * GitHub's API takes no idempotency key, so the record is kept here and not
 * upstream. That means it stops ExecWard repeating a write; it cannot tell
 * whether a write that got no answer went through.
 */
import { canonicalJson } from "../registry/definition";
import type { PlannedWrite } from "./change-set";
import type { QuotaStore } from "./quotas";

/** How long a write is remembered. After this the same call may be made again. */
export const WRITE_LEDGER_WINDOW_MS = 24 * 60 * 60 * 1000;

export type LedgerState = "new" | "made" | "unknown";

/** The ledger for one run of one project. */
export interface WriteLedger {
  /** Asked just before a write is sent. Answering `new` records that this run is sending it. */
  begin(write: PlannedWrite): Promise<LedgerState>;
  /** Told when the tool accepted the write. */
  made(write: PlannedWrite): Promise<void>;
  /**
   * Told when `begin` answered `new` and the write was then NOT sent (a switch was thrown
   * in between). The record that this run is sending it is taken back, so the same write
   * can be asked for again.
   */
  unsent(write: PlannedWrite): Promise<void>;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text) as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The key of one write: the project, the tool and the exact arguments. Not the
 * run, since a second run is what it guards against; and not the tool's
 * definition hash, since the same action after a re-pin is still the same action.
 */
export function writeKey(project: string, write: Pick<PlannedWrite, "path" | "argsJson" | "targets">): Promise<string> {
  // The same arguments sent somewhere else are another write (review of the door for writes, finding F2).
  return sha256Hex(canonicalJson({ project, path: write.path, argsJson: write.argsJson, ...(write.targets !== undefined && write.targets.length > 0 ? { targets: write.targets } : {}) }));
}

/**
 * A ledger kept in the quota store's slots, which every copy of the Worker
 * shares and which lapse by themselves. One slot says a write was sent, a
 * second that it was accepted.
 */
export function quotaWriteLedger(store: QuotaStore, run: { readonly project: string; readonly runId: string }, now: () => number, windowMs: number = WRITE_LEDGER_WINDOW_MS): WriteLedger {
  const sentSlot = (key: string): string => `write-sent:${key}`;
  const madeSlot = (key: string): string => `write-made:${key}`;
  // When this run took each "sent" record. The "accepted" mark is made to lapse at the same
  // moment as it, never later: a mark that outlived its "sent" record would be read, by a run
  // asking about a LATER sending of the same write, as that later one having been accepted
  // (review finding F9 of the second pass, 2026-11-29).
  const began = new Map<string, number>();
  return {
    async begin(write) {
      const key = await writeKey(run.project, write);
      const at = now();
      // One statement in the store decides who sends: of two runs asking at once, one gets `new`.
      if (await store.acquire(sentSlot(key), run.runId, 1, windowMs, at)) {
        began.set(key, at);
        return "new";
      }
      // Somebody sent it. Whether it was accepted is read, never tried: taking the mark to see
      // if it was free would, for a moment, show every other reader a write as accepted that
      // was not, and could keep the real mark from being set (review finding F3, 2026-11-29).
      return (await store.held(madeSlot(key), now())) > 0 ? "made" : "unknown";
    },
    async made(write) {
      const key = await writeKey(run.project, write);
      const at = now();
      const left = windowMs - (at - (began.get(key) ?? at));
      // Nothing left of the window: the "sent" record has lapsed, and so the mark is not kept.
      if (left > 0) await store.acquire(madeSlot(key), run.runId, 1, left, at);
    },
    async unsent(write) {
      const key = await writeKey(run.project, write);
      // Only this run's own record: `release` names the holder.
      if (began.delete(key)) await store.release(sentSlot(key), run.runId);
    },
  };
}
