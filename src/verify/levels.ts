/**
 * The review levels: which one a project's results are reviewed at, who is asked there,
 * and what happens when an allowance runs out (tasks 4.2.5 to 4.2.8, FR-48, FR-51;
 * docs/decisions/review-levels.md).
 *
 * What the reviewer may do is the same at every level, and is fixed in ./reviewer.ts: it
 * can pass or block, it cannot overrule a fixed check, and it cannot approve tier 2. A
 * level decides only which model is asked, at which company, on whose account.
 *
 * Three rules are held here:
 *
 *   - a project is never reviewed at a level its plan does not offer. The plan is in code:
 *     no setting in the console changes it;
 *   - only a spent cap or a spent allowance moves a result to another level, and only
 *     downwards. Nothing a result says can cause it. (Its length counts, as every review
 *     does: near the end of a cap a long result reaches it sooner.) A provider that is down,
 *     a key that is refused or an answer that cannot be read leaves the result unreviewed;
 *   - it is never silent. The trail names every level tried, the service asked and why it
 *     gave no verdict, and goes into the run report.
 */
import { REVIEW_SERVICES, isReviewLevel, type AskedLevel, type ReviewGap, type ReviewLevel, type ReviewTry } from "../contracts/review";
import { CUSTOMER_KEY_BUDGET, HOSTED_REVIEW_BUDGET } from "../limits";
import { providersProblem, VERIFICATION_PROVIDER, VERIFICATION_PROVIDERS, type AnyVerificationProvider, type BoundProvider, type VerificationProvider } from "./model-access";
import { REVIEWER_MODEL, type Reviewer, type ReviewInput, type ReviewVerdict } from "./reviewer";

/** What this copy of ExecWard offers. Each customer has a copy of their own (task 4.1.5), so a plan belongs to a copy. */
export interface ReviewPlan {
  /** Every level that may be used. Level 1 is always among them. */
  readonly levels: readonly ReviewLevel[];
  /** The level of a project that has none of its own. */
  readonly standard: ReviewLevel;
}

/**
 * The plan of this copy: the reviewer ExecWard has had since 2026-11-25, and the fixed
 * checks alone for a project the owner sets lower.
 *
 * Levels 2 and 3 are built and are **not in the plan**. Adding one is the project owner's
 * decision: it is a new service in production, and one of them bills. It takes this line
 * and the binding or secret in src/worker/bindings.ts and wrangler.jsonc; a test fails if
 * only one of them is changed.
 */
export const REVIEW_PLAN: ReviewPlan = { levels: [1, 4], standard: 4 };

/** Why a plan must not be used, or `undefined` when it holds together. */
export function planProblem(plan: ReviewPlan): string | undefined {
  if (!plan.levels.every(isReviewLevel)) return "the plan names something that is no review level";
  if (!plan.levels.includes(1)) return "the plan leaves out level 1, the fixed checks, which every plan has";
  if (!plan.levels.includes(plan.standard)) return "the plan's standard level is not one it offers";
  return undefined;
}

/**
 * The level a project's results are reviewed at. A level the plan does not offer becomes
 * the next one down that it does: also when the plan was lowered after the level was set.
 */
export function levelFor(plan: ReviewPlan, set: ReviewLevel | undefined): ReviewLevel {
  if (set === undefined) return plan.standard;
  return plan.levels.reduce<ReviewLevel>((best, level) => (level <= set && level > best ? level : best), 1);
}

/**
 * The model asked at each level.
 *
 * Level 2: of the two models measured on 2026-12-23, each right 25 times of 25, this is
 * the cheaper one, and it is of neither family that does the work here, Claude or GPT
 * (docs/decisions/4.2.3-hosted-reviewer.md). Level 3 has the model of level 4, the only one
 * at that company whose score is on record.
 */
export const LEVEL_MODELS = { 2: "@cf/google/gemma-4-26b-a4b-it", 3: REVIEWER_MODEL, 4: REVIEWER_MODEL } as const satisfies Record<AskedLevel, string>;

/** Who is asked at each level. Each has its own cap, its own count of spend and, where it has one, its own key. */
export const LEVEL_PROVIDERS: { readonly 2: BoundProvider; readonly 3: VerificationProvider; readonly 4: VerificationProvider } = {
  2: {
    id: REVIEW_SERVICES[2],
    route: "cloudflare_hosted_models",
    binding: "AI",
    /** Cloudflare's price, read on 2026-12-23. Its own count of the measuring run came out 8% lower. */
    models: { [LEVEL_MODELS[2]]: { usdPerMillionInputTokens: 0.1, usdPerMillionOutputTokens: 0.3 } },
    budget: HOSTED_REVIEW_BUDGET,
    spendKey: "review-spend-hosted",
  },
  3: {
    ...VERIFICATION_PROVIDER,
    id: REVIEW_SERVICES[3],
    route: "openai_api_customer_key",
    /** A secret of the customer's own copy. It is set like any other secret, never typed into the console. */
    secret: "REVIEW_CUSTOMER_OPENAI_API_KEY",
    models: (VERIFICATION_PROVIDERS[0] as VerificationProvider).models,
    budget: CUSTOMER_KEY_BUDGET,
    spendKey: "review-spend-customer-key",
  },
  4: VERIFICATION_PROVIDERS[0] as VerificationProvider,
};

/**
 * Why these providers must not stand at the levels, or `undefined` when they may. Levels 3
 * and 4 may be at one company; they may never share a key, a count of spend or a name, or
 * one account would pay for the other.
 */
export function levelsProblem(at: Readonly<Record<AskedLevel, AnyVerificationProvider>>): string | undefined {
  const providers = Object.values(at);
  const twice = (values: readonly string[]): string | undefined => values.find((value, index) => values.indexOf(value) !== index);
  const id = twice(providers.map((provider) => provider.id));
  if (id !== undefined) return `two levels are named "${id}"`;
  const spendKey = twice(providers.map((provider) => provider.spendKey));
  if (spendKey !== undefined) return `two levels share a count of spend, "${spendKey}"`;
  if (twice(providers.flatMap((provider) => ("secret" in provider ? [provider.secret] : []))) !== undefined) return "two levels share a key";
  for (const provider of providers) {
    const problem = providersProblem([provider]);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** Why a verdict is none, in the report's fixed words. `undefined` when it is a verdict. */
function gapOf(verdict: ReviewVerdict): ReviewGap | undefined {
  if (verdict.outcome !== "unreviewed") return undefined;
  switch (verdict.reason) {
    case "reviewer_refused":
      switch (verdict.detail) {
        case "budget_exceeded":
          return "cap_spent";
        case "budget_unavailable":
          return "cap_not_counted";
        case "no_credential":
          return "no_key";
        case "not_set_up":
          return "not_set_up";
        case "provider_not_approved_for_data":
          return "data_not_allowed_there";
        default:
          return "no_usable_answer";
      }
    case "allowance_spent":
      return "allowance_spent";
    case "key_refused":
      return "key_refused";
    case "reviewer_off":
      return "switched_off";
    case "output_cut":
      return "result_too_long";
    case "writes_too_long":
      return "writes_too_long";
    case "no_criteria":
      return "no_criteria";
    default:
      return "no_usable_answer";
  }
}

/** The only two that move a result to the next level down. */
const SPENT: readonly (ReviewGap | undefined)[] = ["cap_spent", "allowance_spent"];
/** On the way down, a level that was never set up is gone past: nobody was asked there. */
const NOT_THERE: readonly (ReviewGap | undefined)[] = ["not_set_up", "no_key"];

export interface LevelledReviewer {
  /** `set` is the project's own level, if it has one. Never throws. The verdict carries its trail. */
  review(input: ReviewInput, set?: ReviewLevel): Promise<ReviewVerdict>;
}

/** Reviews a result at its project's level, and at the next one down when what that level may spend is spent. */
export function levelledReviewer(deps: { readonly plan: ReviewPlan; readonly at: Partial<Readonly<Record<AskedLevel, Reviewer>>> }): LevelledReviewer {
  const { plan, at } = deps;
  const unsound = planProblem(plan) ?? levelsProblem(LEVEL_PROVIDERS);
  if (unsound !== undefined) throw new Error(`the review levels are not set up soundly: ${unsound}`);

  async function ask(level: AskedLevel, input: ReviewInput): Promise<ReviewVerdict> {
    try {
      return (await at[level]?.review(input)) ?? { outcome: "unreviewed", reason: "reviewer_refused", detail: "not_set_up" };
    } catch {
      return { outcome: "unreviewed", reason: "reviewer_failed" };
    }
  }

  return {
    async review(input, set) {
      const level = levelFor(plan, set);
      // A failed fixed check stands at every level, also where no reviewer would say so.
      if (!input.deterministicCheckPassed) return { outcome: "failed", trail: { level, tried: [] } };
      const tried: ReviewTry[] = [];
      let last: ReviewVerdict = { outcome: "unreviewed", reason: "fixed_checks_only" };
      const down = plan.levels.filter((one): one is AskedLevel => one !== 1 && one <= level).sort((a, b) => b - a);
      for (const one of down) {
        const verdict = await ask(one, input);
        const reason = gapOf(verdict);
        // `failed` cannot come here: the check above is the same one the reviewer makes.
        const outcome = verdict.outcome === "failed" ? "unreviewed" : verdict.outcome;
        tried.push({ level: one, service: REVIEW_SERVICES[one], outcome, ...(reason === undefined ? {} : { reason }) });
        // On the way down, a level that was never set up is gone past, and what was spent stays the reason.
        if (tried.length > 1 && NOT_THERE.includes(reason)) continue;
        last = verdict;
        if (!SPENT.includes(reason)) break;
      }
      return { ...last, trail: { level, tried } };
    },
  };
}
