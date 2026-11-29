/**
 * The door for writes (conditions 1 and 3 of docs/reviews/3.1.3-wiring-review.md).
 *
 * Two things were missing when writes were joined to production, and both had to
 * be in place before any tool that writes exists:
 *
 * 1. **A write goes out by its own door.** The broker has an `upstream` for reads.
 *    A checked set is sent through a `WriteDoor` and through nothing else, and the
 *    code that sends a checked set (src/broker/commit.ts) is the only caller of
 *    `send`. With no door there is no way to write: a run records nothing.
 * 2. **A project is tied to what it may write to.** Being allowed to write says
 *    whose runs may write, not what they may change. A door is made for one
 *    project and asks the connector what a call would change. Every such target
 *    must be in that project's grant, or the write is refused: when it is
 *    recorded, and again just before it is sent.
 *
 * A target is a name that cannot be changed by renaming the thing: for GitHub,
 * `github:repository:<number>`, never `owner/name`.
 */
import type { ExecWardError } from "../contracts/errors";
import type { PolicyRecord } from "../contracts/policy";

export interface WriteCall {
  readonly record: PolicyRecord;
  /** The arguments as they will be sent: parsed from the text that was checked and hashed. */
  readonly args: unknown;
}

export interface WriteDoor {
  /** Sends one checked write. Only src/broker/commit.ts calls it. */
  readonly send: (call: WriteCall) => Promise<unknown>;
  /** Why this call may not change what it would change, or `undefined` when it may. It never throws. */
  readonly allowed: (call: WriteCall) => Promise<ExecWardError | undefined>;
}

/**
 * The connector's own answer to "what would this call change?", worked out from the
 * arguments and never from the policy record's say-so. `undefined`, an empty list or
 * an error all mean it cannot tell, and then the write is refused.
 */
export type TargetsOf = (call: WriteCall) => Promise<readonly string[] | undefined>;

/** What one project's runs may write to. */
export interface WriteGrant {
  readonly targets: readonly string[];
}

const refusal = (why: string): ExecWardError => ({ code: "policy_denied", message: `the write was refused: ${why}` });

/**
 * The door for one project's writes. `grant` is that project's, or `undefined` when
 * it has none, and then every write is refused. The target itself is not repeated in
 * a refusal: it came from the script.
 */
export function grantedDoor(grant: WriteGrant | undefined, send: WriteDoor["send"], targetsOf: TargetsOf): WriteDoor {
  return {
    send,
    async allowed(call) {
      if (grant === undefined || grant.targets.length === 0) return refusal("this project has been given nothing to write to");
      let targets: readonly string[] | undefined;
      try {
        targets = await targetsOf(call);
      } catch {
        targets = undefined;
      }
      if (!Array.isArray(targets) || targets.length === 0 || !targets.every((target) => typeof target === "string" && target !== "")) {
        return refusal("what it would change could not be worked out");
      }
      if (!targets.every((target) => grant.targets.includes(target))) return refusal("it would change something outside what this project may write to");
      return undefined;
    },
  };
}

/** What the connector itself says a tool does, whatever its policy record says. `undefined`: it does not know the tool. */
export type EffectOf = (record: PolicyRecord) => "read" | "write" | undefined;
