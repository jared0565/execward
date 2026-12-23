/**
 * The reviewer as production builds it (tasks 2.2.3, 2.2.4 and 4.2.5 to 4.2.8): at each
 * review level on that level's own key or binding, host list and cap, with its usage on
 * its own log line, and switched off while that level's daily check says it is failing.
 *
 * Built in one place because two parts of the Worker use it: the run path,
 * and the daily check on the timer. They must be the same reviewer.
 */
import type { QuotaStore } from "../broker/quotas";
import type { AskedLevel, ReviewLevel } from "../contracts/review";
import { outboundFetch } from "../net/outbound";
import { quotaGoldenStore, reviewerIsOff, type GoldenStore } from "./golden";
import { hostedModels, type AiBinding } from "./hosted";
import { LEVEL_MODELS, LEVEL_PROVIDERS, levelledReviewer, REVIEW_PLAN, type LevelledReviewer, type ReviewPlan } from "./levels";
import { verificationAccess, type AnyVerificationProvider, type VerificationDeps, type VerificationSink } from "./model-access";
import { reviewer, type Reviewer } from "./reviewer";

/** Each verification call's measured usage, as its own line in the platform's log: never mixed into the meter's (FR-51). */
export const logVerificationSink: VerificationSink = {
  async write(record) {
    console.log({ event: "execward_verification", ...record });
  },
};

/** What the Worker's environment gives the reviewer. Each is read when a call is made, and used for its own level only. */
export interface ReviewerEnv {
  /** ExecWard's own key (level 4). */
  readonly VERIFY_OPENAI_API_KEY?: string;
  /** The customer's key (level 3). Not set anywhere today: level 3 is in no plan. */
  readonly REVIEW_CUSTOMER_OPENAI_API_KEY?: string;
  /** The binding to the models Cloudflare hosts (level 2). Not set anywhere today: level 2 is in no plan. */
  readonly AI?: unknown;
}

/** One level's reviewer for the daily check, with what that level's check remembers. */
export interface LevelCheck {
  readonly level: AskedLevel;
  /** Always asks the model, so a reviewer that is off can show it has recovered. */
  readonly reviewer: Reviewer;
  readonly golden: GoldenStore;
}

export interface ProductionReviewer {
  /** For the run path: gives no verdict at a level whose daily check has it switched off. */
  readonly forRuns: LevelledReviewer;
  /** For the daily check: every level the plan offers that asks a model, the highest first. */
  readonly checks: readonly LevelCheck[];
}

/** A key goes to the one provider it is for. Any other is given none, and so is refused before anything is sent. */
export function keyOnlyFor(provider: AnyVerificationProvider, key: () => string | undefined): VerificationDeps["credential"] {
  return (asked) => (asked.id === provider.id ? key() : undefined);
}

export function productionReviewer(deps: { readonly env: ReviewerEnv; readonly quotas: QuotaStore; readonly now: () => number; readonly sink?: VerificationSink; readonly fetch?: typeof fetch; readonly plan?: ReviewPlan }): ProductionReviewer {
  const { env, quotas, now } = deps;
  const plan = deps.plan ?? REVIEW_PLAN;
  const keys = { 3: () => env.REVIEW_CUSTOMER_OPENAI_API_KEY, 4: () => env.VERIFY_OPENAI_API_KEY } as const;

  // Each level has an access of its own, which knows one provider and can be given one key.
  const checks = plan.levels
    .filter((level): level is AskedLevel => level !== 1)
    .sort((a, b) => b - a)
    .map((level): LevelCheck => {
      const provider: AnyVerificationProvider = LEVEL_PROVIDERS[level];
      const access = verificationAccess({
        credential: keyOnlyFor(provider, level === 2 ? () => undefined : keys[level]),
        fetch: outboundFetch("host" in provider ? [provider.host] : [], deps.fetch),
        ...(level === 2 && env.AI !== undefined ? { hosted: hostedModels(env.AI as AiBinding) } : {}),
        quotas,
        sink: deps.sink ?? logVerificationSink,
        now,
        providers: [provider],
      });
      return { level, reviewer: reviewer({ access, model: LEVEL_MODELS[level] }), golden: quotaGoldenStore(quotas, level) };
    });

  const at = Object.fromEntries(
    checks.map(({ level, reviewer: asked, golden }): [ReviewLevel, Reviewer] => [
      level,
      {
        async review(input) {
          if (await reviewerIsOff(golden, now())) return { outcome: "unreviewed", reason: "reviewer_off" };
          return asked.review(input);
        },
      },
    ]),
  ) as Partial<Record<AskedLevel, Reviewer>>;
  return { checks, forRuns: levelledReviewer({ plan, at }) };
}
