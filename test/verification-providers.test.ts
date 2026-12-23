/**
 * Verification may have more than one provider (task 4.2.4, docs/decisions/review-levels.md).
 * Each has its own host, models, price, cap and count of spend. The second provider here
 * is made up: production has one, and adding another is the project owner's decision.
 */
import { describe, expect, it } from "vitest";
import { memoryQuotaStore } from "../src/broker/quotas";
import type { RunReport } from "../src/contracts/code-tool";
import { VERIFICATION_BUDGET } from "../src/limits";
import { outboundFetch } from "../src/net/outbound";
import { memoryVerificationSink, providersProblem, verificationAccess, VERIFICATION_HOSTS, VERIFICATION_MODELS, VERIFICATION_PROVIDER, VERIFICATION_PROVIDERS, VerificationRefused, type VerificationProvider, type VerificationRequest } from "../src/verify/model-access";
import { keyOnlyFor, productionReviewer } from "../src/verify/production";

const DAY = 24 * 60 * 60_000;
const FIRST: VerificationProvider = {
  id: "first",
  route: "openai_api_business",
  host: "first.example",
  endpoint: "https://first.example/v1/answers",
  secret: "FIRST_KEY",
  models: { "first-small": { usdPerMillionInputTokens: 2, usdPerMillionOutputTokens: 8 } },
  budget: { usdPerDay: 1, usdPerMonth: 10 },
  spendKey: "spend-first",
};
const SECOND: VerificationProvider = {
  id: "second",
  route: "anthropic_api_commercial",
  host: "second.example",
  endpoint: "https://second.example/run",
  secret: "SECOND_KEY",
  models: { "second-small": { usdPerMillionInputTokens: 1, usdPerMillionOutputTokens: 1 } },
  budget: { usdPerDay: 0.001, usdPerMonth: 0.01 },
  spendKey: "spend-second",
};
const KEYS: Record<string, string> = { first: "fake-key-of-the-first", second: "fake-key-of-the-second" };

function request(model: string, more: Partial<VerificationRequest> = {}): VerificationRequest {
  return { purpose: "reviewer", project: "work", dataClass: "internal", model, instructions: "Answer.", input: "x".repeat(40), maxOutputTokens: 50, ...more };
}

function setup(providers: readonly VerificationProvider[] = [FIRST, SECOND], hosts: readonly string[] = providers.map((provider) => provider.host)) {
  const sent: { url: string; key: string }[] = [];
  const asked: string[] = [];
  const sink = memoryVerificationSink();
  const quotas = memoryQuotaStore();
  const inner = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), key: (init?.headers as Record<string, string>).authorization ?? "" });
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "agreed" }] }], usage: { input_tokens: 100, output_tokens: 20 } });
  }) as typeof fetch;
  const access = verificationAccess({
    credential: (provider) => {
      asked.push(provider.id);
      return KEYS[provider.id];
    },
    fetch: outboundFetch(hosts, inner),
    quotas,
    sink,
    now: () => 10 * DAY,
    providers,
  });
  const spent = (key: string) => quotas.add(key, DAY, 0, 10 * DAY);
  return { access, sent, asked, sink, spent };
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => (error instanceof VerificationRefused ? error.reason : `other: ${String(error)}`),
  );

describe("which provider a call goes to", () => {
  it("is decided by the model: each goes to its own address with its own key, and the record names the provider", async () => {
    const { access, sent, asked, sink } = setup();
    await access.call(request("first-small"));
    await access.call(request("second-small"));
    expect(sent).toEqual([
      { url: "https://first.example/v1/answers", key: "Bearer fake-key-of-the-first" },
      { url: "https://second.example/run", key: "Bearer fake-key-of-the-second" },
    ]);
    expect(asked).toEqual(["first", "second"]);
    expect(sink.records.map((record) => [record.provider, record.route, record.model])).toEqual([
      ["first", "openai_api_business", "first-small"],
      ["second", "anthropic_api_commercial", "second-small"],
    ]);
  });

  it("refuses a model no provider lists, and a provider that is not among those given", async () => {
    const { access, sent } = setup();
    expect(await refusal(access.call(request("gpt-6-luna")))).toBe("model_not_approved");
    expect(await refusal(access.call(request("constructor")))).toBe("model_not_approved");
    const onlyFirst = setup([FIRST]);
    expect(await refusal(onlyFirst.access.call(request("second-small")))).toBe("model_not_approved");
    expect([...sent, ...onlyFirst.sent]).toEqual([]);
  });

  it("sends nothing to a provider whose host the fetch was not given", async () => {
    const { access, sent } = setup([FIRST, SECOND], [FIRST.host]);
    await expect(access.call(request("second-small"))).rejects.toThrow("could not be reached");
    expect(sent).toEqual([]);
  });

  it("holds each provider to the data class its own route is approved for", async () => {
    const blocked: VerificationProvider = { ...SECOND, route: "unknown" };
    const { access, sent } = setup([FIRST, blocked]);
    expect(await refusal(access.call(request("second-small", { dataClass: "confidential" })))).toBe("provider_not_approved_for_data");
    await access.call(request("first-small", { dataClass: "confidential" }));
    expect(sent.map((call) => call.url)).toEqual(["https://first.example/v1/answers"]);
  });
});

describe("what each provider spends", () => {
  it("is counted apart: one provider's spend is not in the other's count", async () => {
    const { access, spent } = setup();
    await access.call(request("first-small"));
    expect(await spent("spend-first")).toBeGreaterThan(0);
    expect(await spent("spend-second")).toBe(0);
    await access.call(request("second-small"));
    expect(await spent("spend-second")).toBe(120);
  });

  it("is capped apart: a provider at its cap is refused while the other still answers", async () => {
    const { access, sent } = setup();
    // The second provider's cap is a tenth of a cent a day: 1,000 millionths.
    const big = request("second-small", { input: "x".repeat(2_000), maxOutputTokens: 50 });
    expect(await refusal(access.call(big))).toBe("budget_exceeded");
    await access.call(request("first-small"));
    expect(sent.map((call) => call.url)).toEqual(["https://first.example/v1/answers"]);
  });
});

describe("a list of providers that is not sound", () => {
  const cases: [string, readonly VerificationProvider[], string][] = [
    ["an address on another host", [{ ...FIRST, endpoint: "https://elsewhere.example/v1/answers" }], "not on its own host"],
    ["an address that is not https", [{ ...FIRST, endpoint: "http://first.example/v1/answers" }], "not on its own host"],
    ["an address that is not one", [{ ...FIRST, endpoint: "first.example" }], "not on its own host"],
    ["two with one name", [FIRST, { ...SECOND, id: "first" }], "two providers are named"],
    ["two on one host", [FIRST, { ...SECOND, host: "first.example", endpoint: "https://first.example/run" }], "share the host"],
    ["two sharing a count of spend", [FIRST, { ...SECOND, spendKey: "spend-first" }], "share a count of spend"],
    ["one model listed twice", [FIRST, { ...SECOND, models: FIRST.models }], "listed for two providers"],
    ["no count of spend", [{ ...FIRST, spendKey: "" }], "no name"],
  ];
  for (const [name, providers, said] of cases) {
    it(`is refused for every call: ${name}`, async () => {
      expect(providersProblem(providers)).toContain(said);
      const { access, sent, asked } = setup(providers, ["first.example", "second.example", "elsewhere.example"]);
      expect(await refusal(access.call(request("first-small")))).toBe("bad_request");
      // Nothing was sent and no key was asked for.
      expect(sent).toEqual([]);
      expect(asked).toEqual([]);
    });
  }

  it("is not said of the two made-up providers, or of production's list", () => {
    expect(providersProblem([FIRST, SECOND])).toBeUndefined();
    expect(providersProblem(VERIFICATION_PROVIDERS)).toBeUndefined();
  });
});

describe("production's providers", () => {
  it("are one: the same host, model, price, cap and count of spend as before", () => {
    expect(VERIFICATION_PROVIDERS).toEqual([{ ...VERIFICATION_PROVIDER, models: VERIFICATION_MODELS, budget: VERIFICATION_BUDGET, spendKey: "verification-spend" }]);
    expect(VERIFICATION_PROVIDERS.map((provider) => provider.id)).toEqual(["openai"]);
    expect(VERIFICATION_HOSTS).toEqual(["api.openai.com"]);
  });

  it("hand the stored key to that provider only", async () => {
    const urls: string[] = [];
    const keys: string[] = [];
    const inner = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      keys.push((init?.headers as Record<string, string>).authorization ?? "");
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"verdict":"pass","unmet":[]}' }] }], usage: { input_tokens: 10, output_tokens: 5 } });
    }) as typeof fetch;
    const { checks } = productionReviewer({ env: { VERIFY_OPENAI_API_KEY: "fake-stored-key" }, quotas: memoryQuotaStore(), now: () => 10 * DAY, fetch: inner });
    expect(checks.map((check) => check.level)).toEqual([4]);
    const report: RunReport = { runId: "run-1", scriptHash: "a".repeat(64), callsByTool: {}, recordsRead: 0, recordsWritten: 0, errors: [], retries: 0, assertions: { passed: 0, failed: 0 }, sideEffects: [], verification: "unreviewed", durationMs: 1 };
    await checks[0]?.reviewer.review({ runId: "run-1", project: "work", dataClass: "internal", criteria: ["It is a number."], output: 3, report, deterministicCheckPassed: true, tier: 0 });
    expect(urls).toEqual(["https://api.openai.com/v1/responses"]);
    expect(keys).toEqual(["Bearer fake-stored-key"]);
  });

  it("give that key to no other provider, which is then refused with nothing sent", async () => {
    const credential = keyOnlyFor(VERIFICATION_PROVIDERS[0] as VerificationProvider, () => "fake-stored-key");
    expect(await credential(VERIFICATION_PROVIDERS[0] as VerificationProvider)).toBe("fake-stored-key");
    expect(await credential(SECOND)).toBeUndefined();
    expect(await credential({ ...SECOND, id: "OpenAI" })).toBeUndefined();
    const sent: string[] = [];
    const inner = (async (url: string | URL | Request) => {
      sent.push(String(url));
      return Response.json({});
    }) as typeof fetch;
    const access = verificationAccess({ credential, fetch: outboundFetch([SECOND.host], inner), quotas: memoryQuotaStore(), sink: memoryVerificationSink(), now: () => 10 * DAY, providers: [SECOND] });
    expect(await refusal(access.call(request("second-small")))).toBe("no_credential");
    expect(sent).toEqual([]);
  });
});
