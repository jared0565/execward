/**
 * The four review levels: which is used, who is asked at each, and what happens when an
 * allowance runs out (tasks 4.2.5 to 4.2.8, docs/decisions/review-levels.md). Every model
 * and provider here is a stand-in. Nothing is called and nothing is billed.
 */
import { describe, expect, it } from "vitest";
import { HOSTED_MODELS } from "../scripts/hosted-models";
import { memoryQuotaStore, type QuotaStore } from "../src/broker/quotas";
import type { RunReport } from "../src/contracts/code-tool";
import { REVIEW_LEVELS, REVIEW_SERVICES, reviewTrailSchema, type AskedLevel, type ReviewLevel } from "../src/contracts/review";
import { CUSTOMER_KEY_BUDGET, HOSTED_REVIEW_BUDGET, VERIFICATION_BUDGET } from "../src/limits";
import { quotaGoldenStore } from "../src/verify/golden";
import { LEVEL_MODELS, LEVEL_PROVIDERS, levelFor, levelledReviewer, levelsProblem, planProblem, REVIEW_PLAN, type ReviewPlan } from "../src/verify/levels";
import { costMicros, memoryVerificationSink, VERIFICATION_LIMITS, type AnyVerificationProvider, type VerificationSink } from "../src/verify/model-access";
import { productionReviewer } from "../src/verify/production";
import { REVIEWER_LIMITS, type ReviewInput, type Reviewer, type ReviewVerdict } from "../src/verify/reviewer";
import { ALLOWED_BINDINGS, ALLOWED_SECRETS } from "../src/worker/bindings";

const DAY = 24 * 60 * 60_000;
const NOW = 20_000 * DAY + 3_600_000;
const EVERY: ReviewPlan = { levels: [1, 2, 3, 4], standard: 4 };
const REPORT: RunReport = { runId: "run-1", scriptHash: "0".repeat(64), callsByTool: {}, recordsRead: 0, recordsWritten: 0, errors: [], retries: 0, assertions: { passed: 0, failed: 0 }, sideEffects: [], verification: "unreviewed", durationMs: 0 };
const INPUT: ReviewInput = { runId: "run-1", project: "work", criteria: ["The result is 5."], output: 5, report: REPORT, dataClass: "internal", deterministicCheckPassed: true, tier: 0 };

const CAP: ReviewVerdict = { outcome: "unreviewed", reason: "reviewer_refused", detail: "budget_exceeded" };
const PASS: ReviewVerdict = { outcome: "passed" };

/** The router with a scripted verdict at each level, and the levels asked, in order. */
function routed(verdicts: Partial<Record<AskedLevel, ReviewVerdict | Error>>, plan: ReviewPlan = EVERY) {
  const asked: number[] = [];
  const at = Object.fromEntries(
    Object.entries(verdicts).map(([level, verdict]) => [
      level,
      {
        async review() {
          asked.push(Number(level));
          if (verdict instanceof Error) throw verdict;
          return verdict;
        },
      } satisfies Reviewer,
    ]),
  ) as Partial<Record<AskedLevel, Reviewer>>;
  const { review } = levelledReviewer({ plan, at });
  return { asked, review: (level?: ReviewLevel, input: Partial<ReviewInput> = {}) => review({ ...INPUT, ...input }, level) };
}

describe("the plan of this copy of ExecWard (task 4.2.7)", () => {
  it("offers today's level and the fixed checks, and a project with no level of its own keeps today's", () => {
    expect(REVIEW_PLAN).toEqual({ levels: [1, 4], standard: 4 });
    expect(planProblem(REVIEW_PLAN)).toBeUndefined();
    expect(levelFor(REVIEW_PLAN, undefined)).toBe(4);
  });

  it("names no level that the Worker is not set up for: adding one to the plan is not enough", () => {
    // The binding and the secret are each a security decision of their own (src/worker/bindings.ts).
    expect(ALLOWED_BINDINGS.some((allowed) => allowed.section === "ai" && allowed.binding === "AI")).toBe(REVIEW_PLAN.levels.includes(2));
    expect(ALLOWED_SECRETS.includes(LEVEL_PROVIDERS[3].secret)).toBe(REVIEW_PLAN.levels.includes(3));
    expect(ALLOWED_SECRETS.includes(LEVEL_PROVIDERS[4].secret)).toBe(REVIEW_PLAN.levels.includes(4));
  });

  it("never gives a project more than the plan: a level above it, or not in it, becomes the next one down", () => {
    const two: ReviewPlan = { levels: [1, 2], standard: 2 };
    expect(REVIEW_LEVELS.map((level) => levelFor(two, level))).toEqual([1, 2, 2, 2]);
    expect(REVIEW_LEVELS.map((level) => levelFor(REVIEW_PLAN, level))).toEqual([1, 1, 1, 4]);
    expect(REVIEW_LEVELS.map((level) => levelFor(EVERY, level))).toEqual([1, 2, 3, 4]);
    expect(levelFor(two, undefined)).toBe(2);
  });

  it("is refused when it does not hold together", () => {
    expect(planProblem({ levels: [2, 4], standard: 4 })).toMatch(/level 1/);
    expect(planProblem({ levels: [1, 2], standard: 4 })).toMatch(/standard/);
    expect(planProblem({ levels: [1, 5 as ReviewLevel], standard: 1 })).toMatch(/no review level/);
    expect(() => levelledReviewer({ plan: { levels: [1, 2], standard: 4 }, at: {} })).toThrow(/standard/);
  });
});

describe("who is asked at each level", () => {
  const levels: readonly AskedLevel[] = [2, 3, 4];

  it("is another company or another account each time, with its own cap, count and key", () => {
    expect(levelsProblem(LEVEL_PROVIDERS)).toBeUndefined();
    expect(levelsProblem({ ...LEVEL_PROVIDERS, 3: { ...LEVEL_PROVIDERS[3], spendKey: LEVEL_PROVIDERS[4].spendKey } })).toMatch(/count of spend/);
    expect(levelsProblem({ ...LEVEL_PROVIDERS, 3: { ...LEVEL_PROVIDERS[3], id: LEVEL_PROVIDERS[4].id } })).toMatch(/named/);
    expect(levelsProblem({ ...LEVEL_PROVIDERS, 3: { ...LEVEL_PROVIDERS[3], secret: LEVEL_PROVIDERS[4].secret } })).toMatch(/key/);
    expect(levelsProblem({ ...LEVEL_PROVIDERS, 4: { ...LEVEL_PROVIDERS[4], endpoint: "https://elsewhere.example/" } })).toMatch(/not on its own host/);
  });

  it("is named in the report as it is in the plan's description", () => {
    expect(REVIEW_SERVICES).toEqual({ 2: "cloudflare", 3: "openai_customer_key", 4: "openai" });
    for (const level of levels) expect(LEVEL_PROVIDERS[level].id).toBe(REVIEW_SERVICES[level]);
  });

  it("may be sent internal data at most, where which agreement holds is not confirmed", () => {
    expect(LEVEL_PROVIDERS[2].route).toBe("cloudflare_hosted_models");
    expect(LEVEL_PROVIDERS[3].route).toBe("openai_api_customer_key");
    expect(LEVEL_PROVIDERS[4].route).toBe("openai_api_business");
  });

  it("uses a model that is on the provider's list, at the price it was measured at", () => {
    for (const level of levels) expect(Object.keys(LEVEL_PROVIDERS[level].models)).toContain(LEVEL_MODELS[level]);
    expect(LEVEL_PROVIDERS[2].models[LEVEL_MODELS[2]]).toEqual(HOSTED_MODELS[LEVEL_MODELS[2]]);
  });

  it("has a day's cap that lets the largest call through", () => {
    for (const level of levels) {
      const provider: AnyVerificationProvider = LEVEL_PROVIDERS[level];
      const most = costMicros(provider.models[LEVEL_MODELS[level]] as never, VERIFICATION_LIMITS.maxRequestBytes + 64, REVIEWER_LIMITS.maxOutputTokens);
      expect(most).toBeLessThan(provider.budget.usdPerDay * 1_000_000);
      expect(provider.budget.usdPerMonth).toBeGreaterThanOrEqual(provider.budget.usdPerDay);
    }
    expect([LEVEL_PROVIDERS[2].budget, LEVEL_PROVIDERS[3].budget, LEVEL_PROVIDERS[4].budget]).toEqual([HOSTED_REVIEW_BUDGET, CUSTOMER_KEY_BUDGET, VERIFICATION_BUDGET]);
  });

  it("keeps the hosted model inside Cloudflare's free allowance: 10,000 Neurons a day at $0.011 a thousand", () => {
    expect((HOSTED_REVIEW_BUDGET.usdPerDay / 0.011) * 1_000).toBeLessThan(10_000);
  });
});

describe("a result at the level its project is set to", () => {
  it.each([2, 3, 4] as const)("is reviewed at level %i alone, and the trail names the level and the service", async (level) => {
    const { asked, review } = routed({ 2: PASS, 3: PASS, 4: PASS });
    const verdict = await review(level);
    expect(verdict.outcome).toBe("passed");
    expect(asked).toEqual([level]);
    expect(verdict.trail).toEqual({ level, tried: [{ level, service: REVIEW_SERVICES[level], outcome: "passed" }] });
  });

  it("is reviewed at the plan's standard level when the project has none of its own", async () => {
    const { asked, review } = routed({ 2: PASS, 4: PASS });
    expect((await review(undefined)).trail?.level).toBe(4);
    expect(asked).toEqual([4]);
  });

  it("is reviewed by nobody at level 1: unreviewed, never passed", async () => {
    const { asked, review } = routed({ 2: PASS, 3: PASS, 4: PASS });
    expect(await review(1)).toEqual({ outcome: "unreviewed", reason: "fixed_checks_only", trail: { level: 1, tried: [] } });
    expect(asked).toEqual([]);
  });

  it("stays failed when a fixed check failed, at every level, and nobody is asked", async () => {
    const { asked, review } = routed({ 2: PASS, 3: PASS, 4: PASS });
    for (const level of REVIEW_LEVELS) expect(await review(level, { deterministicCheckPassed: false })).toEqual({ outcome: "failed", trail: { level, tried: [] } });
    expect(asked).toEqual([]);
  });
});

describe("when a cap or an allowance is spent (task 4.2.8)", () => {
  it("goes one level down, and says which was spent and which reviewed", async () => {
    const { asked, review } = routed({ 3: PASS, 4: CAP });
    const verdict = await review(4);
    expect(verdict).toMatchObject({ outcome: "passed", trail: { level: 4, tried: [{ level: 4, service: "openai", outcome: "unreviewed", reason: "cap_spent" }, { level: 3, service: "openai_customer_key", outcome: "passed" }] } });
    expect(asked).toEqual([4, 3]);
  });

  it("goes on down while each next one is spent too, to the end, and leaves the result unreviewed", async () => {
    const { asked, review } = routed({ 2: { outcome: "unreviewed", reason: "allowance_spent" }, 3: CAP, 4: CAP });
    const verdict = await review(4);
    expect(verdict.outcome).toBe("unreviewed");
    expect(asked).toEqual([4, 3, 2]);
    expect(verdict.trail?.tried.map((one) => one.reason)).toEqual(["cap_spent", "cap_spent", "allowance_spent"]);
  });

  it("takes a service's own word that an allowance is spent as it takes its own cap, at whatever level", async () => {
    const { asked, review } = routed({ 3: PASS, 4: { outcome: "unreviewed", reason: "allowance_spent" } });
    expect(await review(4)).toMatchObject({ outcome: "passed", trail: { tried: [{ level: 4, reason: "allowance_spent" }, { level: 3, outcome: "passed" }] } });
    expect(asked).toEqual([4, 3]);
  });

  it("goes to no level the plan does not offer, and never up", async () => {
    const above = routed({ 2: CAP, 3: PASS, 4: PASS });
    expect((await above.review(2)).outcome).toBe("unreviewed");
    expect(above.asked).toEqual([2]);
    const without = routed({ 2: PASS, 3: PASS, 4: CAP }, { levels: [1, 2, 4], standard: 4 });
    expect((await without.review(4)).trail?.tried.map((one) => one.level)).toEqual([4, 2]);
    const today = routed({ 2: PASS, 3: PASS, 4: CAP }, REVIEW_PLAN);
    expect(await today.review()).toMatchObject({ outcome: "unreviewed", trail: { level: 4, tried: [{ level: 4, reason: "cap_spent" }] } });
    expect(today.asked).toEqual([4]);
  });

  it("goes past a level with nothing set up, and says so; a project set to that level stays unreviewed", async () => {
    const missing: ReviewVerdict = { outcome: "unreviewed", reason: "reviewer_refused", detail: "no_credential" };
    const past = routed({ 2: PASS, 3: missing, 4: CAP });
    const verdict = await past.review(4);
    expect(verdict.outcome).toBe("passed");
    expect(verdict.trail?.tried.map((one) => [one.level, one.reason])).toEqual([[4, "cap_spent"], [3, "no_key"], [2, undefined]]);
    const own = routed({ 2: PASS, 3: missing });
    expect(await own.review(3)).toMatchObject({ outcome: "unreviewed", trail: { level: 3, tried: [{ level: 3, reason: "no_key" }] } });
    expect(own.asked).toEqual([3]);
    // Offered by the plan, with no reviewer built for it at all.
    expect((await routed({ 2: PASS }).review(3)).trail).toEqual({ level: 3, tried: [{ level: 3, service: "openai_customer_key", outcome: "unreviewed", reason: "not_set_up" }] });
  });

  const stays: [string, ReviewVerdict, string | undefined][] = [
    ["a verdict against the result", { outcome: "blocked", unmet: [1] }, undefined],
    ["a tier-2 action that needs a person", { outcome: "needs_person" }, undefined],
    ["an answer that could not be read", { outcome: "unreviewed", reason: "unreadable_verdict" }, "no_usable_answer"],
    ["a provider that is down", { outcome: "unreviewed", reason: "reviewer_failed" }, "no_usable_answer"],
    ["a key that was refused", { outcome: "unreviewed", reason: "key_refused" }, "key_refused"],
    ["a model the daily check switched off", { outcome: "unreviewed", reason: "reviewer_off" }, "switched_off"],
    ["a result too long to read whole", { outcome: "unreviewed", reason: "output_cut" }, "result_too_long"],
    ["criteria that are blank", { outcome: "unreviewed", reason: "no_criteria" }, "no_criteria"],
    ["data the service may not be sent", { outcome: "unreviewed", reason: "reviewer_refused", detail: "provider_not_approved_for_data" }, "data_not_allowed_there"],
    ["a cap that could not be counted", { outcome: "unreviewed", reason: "reviewer_refused", detail: "budget_unavailable" }, "cap_not_counted"],
    ["a request verification does not send", { outcome: "unreviewed", reason: "reviewer_refused", detail: "bad_request" }, "no_usable_answer"],
  ];
  it.each(stays)("does not go down for %s: a script could otherwise look for a weaker reviewer", async (_what, first, reason) => {
    const { asked, review } = routed({ 2: PASS, 3: PASS, 4: first });
    const verdict = await review(4);
    expect(verdict.outcome).toBe(first.outcome);
    expect(asked).toEqual([4]);
    expect(verdict.trail?.tried).toEqual([{ level: 4, service: "openai", outcome: first.outcome, ...(reason === undefined ? {} : { reason }) }]);
    expect(reviewTrailSchema.safeParse(verdict.trail).success).toBe(true);
  });

  it("takes a reviewer that breaks for one that gave no answer, and does not go down", async () => {
    const { asked, review } = routed({ 3: PASS, 4: new Error("PRIVATE") });
    const verdict = await review(4);
    expect(verdict).toMatchObject({ outcome: "unreviewed", trail: { tried: [{ level: 4, reason: "no_usable_answer" }] } });
    expect(asked).toEqual([4]);
    expect(JSON.stringify(verdict)).not.toContain("PRIVATE");
  });

  it("obeys the verdict of the level it went down to, a block too", async () => {
    const { review } = routed({ 3: { outcome: "blocked", unmet: [1] }, 4: CAP });
    expect(await review(4)).toMatchObject({ outcome: "blocked", unmet: [1] });
  });
});

/** Production's own reviewer at every level, with a stand-in behind each service. */
function whole(options: { readonly keys?: { readonly own?: string; readonly customer?: string }; readonly hosted?: boolean; readonly plan?: ReviewPlan; readonly quotas?: QuotaStore; readonly answer?: string; readonly status?: { readonly openai?: number; readonly hosted?: Response } } = {}) {
  const sent: { service: string; key?: string; body: string }[] = [];
  const quotas = options.quotas ?? memoryQuotaStore();
  const sink: VerificationSink & { records: unknown[] } = memoryVerificationSink();
  const answer = options.answer ?? '{"verdict":"pass","unmet":[]}';
  const keys = options.keys ?? { own: "fake-key-of-execward", customer: "fake-key-of-the-customer" };
  const reviewing = productionReviewer({
    env: {
      ...(keys.own === undefined ? {} : { VERIFY_OPENAI_API_KEY: keys.own }),
      ...(keys.customer === undefined ? {} : { REVIEW_CUSTOMER_OPENAI_API_KEY: keys.customer }),
      ...(options.hosted === false
        ? {}
        : {
            AI: {
              run: async (model: string, inputs: unknown) => {
                expect(model).toBe(LEVEL_MODELS[2]);
                sent.push({ service: "cloudflare", body: JSON.stringify(inputs) });
                return options.status?.hosted?.clone() ?? Response.json({ choices: [{ message: { content: answer }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
              },
            },
          }),
    },
    quotas,
    now: () => NOW,
    sink,
    plan: options.plan ?? EVERY,
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push({ service: new URL(url).host, key: (init?.headers as Record<string, string>).authorization ?? "", body: String(init?.body) });
      if (options.status?.openai !== undefined) return new Response("{}", { status: options.status.openai });
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: answer }] }], usage: { input_tokens: 100, output_tokens: 10 } });
    }) as typeof fetch,
  });
  /** Uses up a level's whole day. */
  const spend = (level: AskedLevel) => quotas.add(LEVEL_PROVIDERS[level].spendKey, DAY, LEVEL_PROVIDERS[level].budget.usdPerDay * 1_000_000, NOW);
  return { sent, quotas, sink, reviewing, spend, review: (level?: ReviewLevel, input: Partial<ReviewInput> = {}) => reviewing.forRuns.review({ ...INPUT, ...input }, level) };
}

describe("production's reviewer at each level", () => {
  it("sends level 4 to ExecWard's account, level 3 to the customer's and level 2 through the binding, each with its own key and count", async () => {
    const { review, sent, sink, quotas } = whole();
    for (const level of [4, 3, 2] as const) expect((await review(level)).outcome).toBe("passed");
    expect(sent.map(({ service, key }) => [service, key])).toEqual([
      ["api.openai.com", "Bearer fake-key-of-execward"],
      ["api.openai.com", "Bearer fake-key-of-the-customer"],
      ["cloudflare", undefined],
    ]);
    expect(sink.records).toMatchObject([{ provider: "openai" }, { provider: "openai_customer_key" }, { provider: "cloudflare" }]);
    for (const level of [2, 3, 4] as const) expect(await quotas.add(LEVEL_PROVIDERS[level].spendKey, DAY, 0, NOW)).toBeGreaterThan(0);
  });

  it("uses no other key when the customer's is missing: the result is unreviewed and says so (task 4.2.6)", async () => {
    const { review, sent } = whole({ keys: { own: "fake-key-of-execward" } });
    expect(await review(3)).toMatchObject({ outcome: "unreviewed", trail: { level: 3, tried: [{ level: 3, service: "openai_customer_key", outcome: "unreviewed", reason: "no_key" }] } });
    expect(sent).toEqual([]);
  });

  it("does not bill the customer for ExecWard's level: with ExecWard's key missing, level 4 is unreviewed", async () => {
    const { review, sent } = whole({ keys: { customer: "fake-key-of-the-customer" } });
    expect((await review(4)).trail?.tried).toEqual([{ level: 4, service: "openai", outcome: "unreviewed", reason: "no_key" }]);
    expect(sent).toEqual([]);
  });

  it.each([401, 403])("leaves the result unreviewed, and says so, when the customer's key is refused with %i", async (status) => {
    const { review, sent } = whole({ status: { openai: status } });
    expect((await review(3)).trail?.tried).toEqual([{ level: 3, service: "openai_customer_key", outcome: "unreviewed", reason: "key_refused" }]);
    expect(sent).toHaveLength(1);
  });

  it("asks each level's own model, with the reviewer's own instructions and limits at every level", async () => {
    const { review, sent } = whole();
    for (const level of [4, 3, 2] as const) await review(level);
    const [four, three, two] = sent.map((one) => JSON.parse(one.body) as Record<string, unknown>);
    expect(three).toEqual(four);
    expect(four).toMatchObject({ model: "gpt-6-luna", max_output_tokens: REVIEWER_LIMITS.maxOutputTokens });
    expect(two).toEqual({ messages: [{ role: "system", content: four?.instructions }, { role: "user", content: four?.input }], max_tokens: REVIEWER_LIMITS.maxOutputTokens });
  });

  it("puts no key in a verdict, in the record of use or in what the model is sent", async () => {
    const { review, sent, sink } = whole({ answer: "the key is fake-key-of-the-customer" });
    const verdict = await review(3);
    expect(JSON.stringify([verdict, sink.records, sent.map((one) => one.body)])).not.toContain("fake-key");
  });

  it("falls from a spent level 4 to the customer's key, then to the hosted model, then to no review", async () => {
    const { review, spend, sent } = whole();
    await spend(4);
    expect((await review(4)).trail?.tried.map((one) => [one.level, one.outcome, one.reason])).toEqual([[4, "unreviewed", "cap_spent"], [3, "passed", undefined]]);
    await spend(3);
    expect((await review(4)).trail?.tried.map((one) => [one.level, one.outcome, one.reason])).toEqual([[4, "unreviewed", "cap_spent"], [3, "unreviewed", "cap_spent"], [2, "passed", undefined]]);
    await spend(2);
    const before = sent.length;
    const last = await review(4);
    expect(last.outcome).toBe("unreviewed");
    expect(last.trail?.tried.map((one) => one.reason)).toEqual(["cap_spent", "cap_spent", "cap_spent"]);
    expect(sent).toHaveLength(before);
  });

  it("says that level 2 is not set up where the plan offers it and the binding is not there", async () => {
    const { review, sent } = whole({ hosted: false });
    expect(await review(2)).toMatchObject({ outcome: "unreviewed", trail: { level: 2, tried: [{ level: 2, service: "cloudflare", outcome: "unreviewed", reason: "not_set_up" }] } });
    expect(sent).toEqual([]);
  });

  it("knows Cloudflare's own word that the free allowance is spent, and says that", async () => {
    const spent = Response.json({ internalCode: 3036, message: "m", name: "n", description: "d" }, { status: 429 });
    const { review } = whole({ status: { hosted: spent } });
    expect((await review(2)).trail).toEqual({ level: 2, tried: [{ level: 2, service: "cloudflare", outcome: "unreviewed", reason: "allowance_spent" }] });
  });

  it("sends confidential data to no level that may not have it, also on the way down", async () => {
    const { review, spend, sent } = whole({ keys: { own: "fake-key-of-execward" } });
    await spend(4);
    const verdict = await review(4, { dataClass: "confidential" });
    expect(verdict.outcome).toBe("unreviewed");
    expect(sent).toEqual([]);
    expect(verdict.trail?.tried.map((one) => [one.level, one.reason])).toEqual([[4, "cap_spent"], [3, "data_not_allowed_there"]]);
    expect((await review(2, { dataClass: "confidential" })).trail?.tried).toMatchObject([{ level: 2, reason: "data_not_allowed_there" }]);
    expect(sent).toEqual([]);
  });

  it("asks today's level alone under today's plan, whatever else is there", async () => {
    const { review, spend, sent } = whole({ plan: REVIEW_PLAN });
    expect((await review()).trail).toEqual({ level: 4, tried: [{ level: 4, service: "openai", outcome: "passed" }] });
    for (const level of [2, 3] as const) expect(await review(level)).toMatchObject({ outcome: "unreviewed", trail: { level: 1, tried: [] } });
    await spend(4);
    expect((await review()).outcome).toBe("unreviewed");
    expect(sent.map((one) => one.service)).toEqual(["api.openai.com"]);
  });

  it("switches off the level whose own daily check fails, and no other", async () => {
    const { review, quotas, sent } = whole();
    const store = quotaGoldenStore(quotas, 2);
    await store.recordFailedDay(NOW);
    await store.recordFailedDay(NOW);
    expect((await review(2)).trail?.tried).toEqual([{ level: 2, service: "cloudflare", outcome: "unreviewed", reason: "switched_off" }]);
    expect(sent).toEqual([]);
    for (const level of [3, 4] as const) expect((await review(level)).outcome).toBe("passed");
  });
});
