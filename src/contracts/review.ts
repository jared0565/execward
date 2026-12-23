/**
 * The four review levels, and what a run report says about them (contract 1.12.0, FR-39,
 * FR-48, FR-51; tasks 4.2.5 to 4.2.8; docs/decisions/review-levels.md).
 *
 *   1  the fixed checks alone: nobody is asked, and nothing is billed
 *   2  the reviewer on a model Cloudflare hosts
 *   3  the reviewer on the customer's own key
 *   4  the reviewer on ExecWard's key at another company
 */
import { z } from "zod";

export const REVIEW_LEVELS = [1, 2, 3, 4] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

/** A level at which a reviewer is asked. */
export type AskedLevel = Exclude<ReviewLevel, 1>;

export function isReviewLevel(value: unknown): value is ReviewLevel {
  return (REVIEW_LEVELS as readonly unknown[]).includes(value);
}

/** Who is asked at each level, and so whose account is billed. */
export const REVIEW_SERVICES = { 2: "cloudflare", 3: "openai_customer_key", 4: "openai" } as const satisfies Record<AskedLevel, string>;
export type ReviewService = (typeof REVIEW_SERVICES)[AskedLevel];

/** Why a level gave no verdict. Fixed words: nothing a provider wrote. */
export const REVIEW_GAPS = [
  /** ExecWard's own daily or monthly cap for the level is reached. */
  "cap_spent",
  /** Cloudflare's free allowance for the day is spent. */
  "allowance_spent",
  /** What was spent could not be counted, so nothing was sent. */
  "cap_not_counted",
  /** The level's binding is not there. */
  "not_set_up",
  /** The level's key is not stored. */
  "no_key",
  /** The provider did not accept the key. */
  "key_refused",
  /** The result may hold data the service may not be sent. */
  "data_not_allowed_there",
  /** The daily check found the level's model failing. */
  "switched_off",
  /** The result was too long to be sent whole. */
  "result_too_long",
  /** The writes the run asks for were too long to be sent whole, so nobody was asked. */
  "writes_too_long",
  /** Every criterion was blank. */
  "no_criteria",
  /** The service did not answer, or its answer could not be used. */
  "no_usable_answer",
] as const;
export type ReviewGap = (typeof REVIEW_GAPS)[number];

const askedSchema = z.strictObject({
  level: z.union([z.literal(2), z.literal(3), z.literal(4)]),
  service: z.enum(["cloudflare", "openai_customer_key", "openai"]),
  /** `unreviewed`: this level gave no verdict, for the reason beside it. */
  outcome: z.enum(["passed", "blocked", "needs_person", "unreviewed"]),
  reason: z.enum(REVIEW_GAPS).optional(),
});

/** The level a result was due, and every level tried for it, in order. */
export const reviewTrailSchema = z.strictObject({
  /** The project's level, within what its plan allows. */
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  /**
   * Empty at level 1, where nobody is asked. More than one entry means that a level's cap or
   * allowance was spent, so the next level down was tried.
   */
  tried: z.array(askedSchema).max(3),
});
export type ReviewTrail = z.infer<typeof reviewTrailSchema>;
export type ReviewTry = z.infer<typeof askedSchema>;
