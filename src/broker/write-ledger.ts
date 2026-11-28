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
export function writeKey(project: string, write: Pick<PlannedWrite, "path" | "argsJson">): Promise<string> {
  return sha256Hex(canonicalJson({ project, path: write.path, argsJson: write.argsJson }));
}

/**
 * A ledger kept in the quota store's slots, which every copy of the Worker
 * shares and which lapse by themselves. One slot says a write was sent, a
 * second that it was accepted.
 */
export function quotaWriteLedger(store: QuotaStore, run: { readonly project: string; readonly runId: string }, now: () => number, windowMs: number = WRITE_LEDGER_WINDOW_MS): WriteLedger {
  const sentSlot = (key: string): string => `write-sent:${key}`;
  const madeSlot = (key: string): string => `write-made:${key}`;
  return {
    async begin(write) {
      const key = await writeKey(run.project, write);
      // One statement in the store decides who sends: of two runs asking at once, one gets `new`.
      if (await store.acquire(sentSlot(key), run.runId, 1, windowMs, now())) return "new";
      // Somebody sent it. If the accepted mark can be taken, nobody had set it.
      if (await store.acquire(madeSlot(key), run.runId, 1, windowMs, now())) {
        await store.release(madeSlot(key), run.runId);
        return "unknown";
      }
      return "made";
    },
    async made(write) {
      const key = await writeKey(run.project, write);
      await store.acquire(madeSlot(key), run.runId, 1, windowMs, now());
    },
  };
}
