/**
 * Setting a project's review level from the owner's console (task 4.2.7, FR-48;
 * docs/decisions/review-levels.md).
 *
 * The plan says which levels this copy of ExecWard offers (src/verify/levels.ts). It is in
 * code, and nothing here can change it: a project can be set to a level the plan offers,
 * and to no other. The service uses the level (src/service.ts); this file only writes it
 * down, for the signed-in owner, with a reason, and puts the change in the audit log.
 */
import type { AuditLog } from "../audit/log";
import { without, type ProjectRecord } from "../broker/exposure";
import type { ReviewLevel } from "../contracts/review";
import { levelFor, type ReviewPlan } from "../verify/levels";
import { ConsoleChangeError, requireOwner, type Principal } from "./console";
import type { LevelChoice } from "./page";

/** Who checks a result at each review level, for the owner to read. */
const LEVEL_WORDS: Readonly<Record<ReviewLevel, string>> = {
  1: "1: fixed checks only, no model is asked",
  2: "2: a model hosted by Cloudflare",
  3: "3: OpenAI, with the customer's own key",
  4: "4: OpenAI, on ExecWard's account",
};

export interface ReviewLevelStore {
  get(project: string): Promise<ProjectRecord | undefined>;
  /** Writes the level, or clears it when `undefined`. `false` when the project has no record. */
  setReviewLevel(project: string, level: ReviewLevel | undefined): Promise<boolean>;
}

export interface ReviewLevels {
  /** What the page lets the owner choose: the levels the plan offers, and no level of the project's own. */
  readonly choices: readonly LevelChoice[];
  /** The level a project's results are reviewed at, within the plan. */
  levelOf(record: ProjectRecord): ReviewLevel;
  /** Sets a level the plan offers, for a project that has a record. `undefined` goes back to the plan's standard level. */
  set(principal: Principal, project: string, level: ReviewLevel | undefined, reason: string): Promise<ProjectRecord>;
}

const GONE = "that project has no record here, so nothing was changed. Use the project's exact name";

export function reviewLevels(deps: { readonly store: ReviewLevelStore; readonly plan: ReviewPlan; readonly audit: AuditLog; readonly now: () => number; readonly twoFactorMaxAgeMs?: number }): ReviewLevels {
  const { store, plan } = deps;
  return {
    choices: [{ value: "", words: `The plan's standard level (${plan.standard})` }, ...[...plan.levels].sort().map((level) => ({ value: String(level), words: LEVEL_WORDS[level] }))],
    levelOf: (record) => levelFor(plan, record.reviewLevel),

    async set(principal, project, level, reason) {
      requireOwner(principal, deps.now(), deps.twoFactorMaxAgeMs);
      const why = reason.trim().slice(0, 500);
      if (why === "") throw new ConsoleChangeError("a reason is required: say why this level");
      if (level !== undefined && !plan.levels.includes(level)) {
        const offered = [...plan.levels].sort();
        throw new ConsoleChangeError(`this plan offers ${offered.length === 1 ? "level 1 alone" : `levels ${offered.slice(0, -1).join(", ")} and ${offered.at(-1)}`}, so nothing was changed`);
      }
      const before = await store.get(project);
      // The name is the owner's own typing. It is not repeated, in case it was typed into the wrong field.
      if (before === undefined) throw new ConsoleChangeError(GONE);
      // Nothing to change: no write, no log entry.
      if (before.reviewLevel === level) return before;
      // On record first, whichever way it goes: a lower level reviews less, and a higher one can bill.
      try {
        await deps.audit.record({ kind: "console_change", runId: "none", project, body: { action: "set_review_level", by: principal.id, reason: why, before: before.reviewLevel ?? null, after: level ?? null } });
      } catch {
        throw new ConsoleChangeError("nothing was changed: the audit log could not be written, and a review level is not changed without a record");
      }
      if (!(await store.setReviewLevel(project, level))) throw new ConsoleChangeError(GONE);
      return { ...without(before, "reviewLevel"), ...(level === undefined ? {} : { reviewLevel: level }) };
    },
  };
}
