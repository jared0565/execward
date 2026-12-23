/**
 * Verification through a model hosted by Cloudflare, reached by a binding of the Worker's
 * own (task 4.2.5, docs/decisions/review-levels.md). The binding here is a stand-in: no
 * model is called and nothing is billed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryQuotaStore } from "../src/broker/quotas";
import { outboundFetch } from "../src/net/outbound";
import { hostedModels, type AiBinding } from "../src/verify/hosted";
import { memoryVerificationSink, providersProblem, verificationAccess, VerificationFailed, VerificationRefused, type BoundProvider, type VerificationProvider, type VerificationRequest } from "../src/verify/model-access";

const DAY = 24 * 60 * 60_000;
const NOW = 10 * DAY;
const HOSTED: BoundProvider = {
  id: "hosted",
  route: "cloudflare_hosted_models",
  binding: "AI",
  models: { "@cf/made/up": { usdPerMillionInputTokens: 1, usdPerMillionOutputTokens: 1 } },
  budget: { usdPerDay: 0.01, usdPerMonth: 0.1 },
  spendKey: "spend-hosted",
};
const KEYED: VerificationProvider = {
  id: "keyed",
  route: "openai_api_business",
  host: "keyed.example",
  endpoint: "https://keyed.example/v1/answers",
  secret: "KEYED_KEY",
  models: { "keyed-small": { usdPerMillionInputTokens: 1, usdPerMillionOutputTokens: 1 } },
  budget: { usdPerDay: 1, usdPerMonth: 10 },
  spendKey: "spend-keyed",
};

const ASKED: VerificationRequest = { purpose: "reviewer", project: "work", dataClass: "internal", model: "@cf/made/up", instructions: "Answer.", input: "What is it?", maxOutputTokens: 50 };
const completion = (more: Record<string, unknown> = {}) => ({ choices: [{ message: { role: "assistant", content: "agreed" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 }, ...more });

function setup(answer: () => Response | Promise<Response>, setUp = true) {
  const ran: { model: string; inputs: unknown; options: Record<string, unknown> }[] = [];
  const keysAsked: string[] = [];
  const ai: AiBinding = {
    run: async (model, inputs, options) => {
      ran.push({ model, inputs, options: options as unknown as Record<string, unknown> });
      return answer();
    },
  };
  const sink = memoryVerificationSink();
  const quotas = memoryQuotaStore();
  const access = verificationAccess({
    credential: (provider) => (keysAsked.push(provider.id), "a-key-the-hosted-model-has-no-use-for"),
    fetch: outboundFetch([], (() => Promise.reject(new Error("no address may be called"))) as typeof fetch),
    ...(setUp ? { hosted: hostedModels(ai) } : {}),
    quotas,
    sink,
    now: () => NOW,
    providers: [HOSTED],
  });
  return { access, ran, keysAsked, sink, spent: () => quotas.add("spend-hosted", DAY, 0, NOW) };
}

const problem = (work: Promise<unknown>): Promise<unknown> => work.then(() => "it answered", (error: unknown) => error);

describe("a call to a hosted model", () => {
  it("goes through the binding as a chat, asks for no key, and is counted and recorded like any other", async () => {
    const { access, ran, keysAsked, sink, spent } = setup(() => Response.json(completion()));
    const reply = await access.call(ASKED);
    expect(reply.text).toBe("agreed");
    expect(ran.map(({ model, inputs }) => ({ model, inputs }))).toEqual([
      { model: "@cf/made/up", inputs: { messages: [{ role: "system", content: "Answer." }, { role: "user", content: "What is it?" }], max_tokens: 50 } },
    ]);
    expect(keysAsked).toEqual([]);
    expect(sink.records).toEqual([expect.objectContaining({ provider: "hosted", route: "cloudflare_hosted_models", model: "@cf/made/up", inputTokens: 100, outputTokens: 20, usdMicros: 120 })]);
    expect(await spent()).toBe(120);
  });

  it("names no gateway, which could keep what it is sent, and can be given up on", async () => {
    const { access, ran } = setup(() => Response.json(completion()));
    await access.call(ASKED);
    expect(Object.keys(ran[0]?.options ?? {}).sort()).toEqual(["returnRawResponse", "signal"]);
    expect(ran[0]?.options.returnRawResponse).toBe(true);
    expect(ran[0]?.options.signal).toBeInstanceOf(AbortSignal);
  });

  it("is refused before anything is sent where the binding is not set up", async () => {
    const { access, ran, spent } = setup(() => Response.json(completion()), false);
    expect(await problem(access.call(ASKED))).toMatchObject({ name: "VerificationRefused", reason: "not_set_up" });
    expect(ran).toEqual([]);
    expect(await spent()).toBe(0);
  });

  it("is refused above internal data: which agreement the account is under is not confirmed", async () => {
    const { access, ran } = setup(() => Response.json(completion()));
    expect(await problem(access.call({ ...ASKED, dataClass: "confidential" }))).toMatchObject({ reason: "provider_not_approved_for_data" });
    expect(ran).toEqual([]);
  });

  it("stops at its own cap, and nothing is sent past it", async () => {
    const { access, ran } = setup(() => Response.json(completion({ usage: { prompt_tokens: 100, completion_tokens: 50 } })));
    let refused: unknown;
    for (let call = 0; call < 200 && refused === undefined; call += 1) refused = await access.call(ASKED).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ name: "VerificationRefused", reason: "budget_exceeded" });
    expect(ran.length).toBeGreaterThan(0);
    expect(ran.length).toBeLessThan(200);
  });
});

describe("how a hosted model's failure is told apart", () => {
  const failed = async (answer: () => Response | Promise<Response>) => {
    const { access, spent } = setup(answer);
    const error = await problem(access.call(ASKED));
    expect(error).toBeInstanceOf(VerificationFailed);
    return { error: error as VerificationFailed, spent: await spent() };
  };

  it.each([
    ["its own form", { internalCode: 3036, message: "m", name: "n", description: "used up your daily free allocation" }],
    ["the other form", { errors: [{ code: 3036, message: "used up" }] }],
  ])("a free allowance that is spent is known by its code, in %s", async (_form, body) => {
    const { error, spent } = await failed(() => Response.json(body, { status: 429 }));
    expect(error.kind).toBe("allowance_spent");
    // What was set aside stays counted: it errs towards refusing.
    expect(spent).toBeGreaterThan(0);
  });

  it.each([
    ["no room just now, which has the same status", 429, { internalCode: 3040 }],
    ["the code with another status", 400, { internalCode: 3036 }],
    ["the number in the words only", 429, { internalCode: 3040, description: "3036" }],
    ["a body that is not JSON", 429, "3036"],
    ["an account that is blocked", 403, { internalCode: 3023 }],
  ])("%s is an ordinary failure", async (_what, status, body) => {
    const { error } = await failed(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
    expect(error.kind).toBe("other");
  });

  it("says nothing of what the host wrote", async () => {
    const { error } = await failed(() => Response.json({ internalCode: 3036, description: "PRIVATE WORDS" }, { status: 429 }));
    expect(error.message).not.toContain("PRIVATE");
  });

  it.each([
    ["a binding that breaks", () => Promise.reject(new Error("broken: PRIVATE WORDS"))],
    ["a reply that is no completion", () => Response.json({ response: "agreed" })],
    ["a reply that does not say what it used", () => Response.json(completion({ usage: undefined }))],
    ["a reply that is not JSON", () => new Response("agreed")],
    ["an answer cut off before its end", () => Response.json(completion({ choices: [{ message: { content: "agr" }, finish_reason: "length" }] }))],
    // A sound completion in every other way: only its size is wrong.
    ["a reply larger than verification reads", () => Response.json(completion({ padding: "x".repeat(1024 * 1024) }))],
  ])("%s gives no answer", async (_what, answer) => {
    const { error } = await failed(answer);
    expect(error.kind).toBe("other");
    expect(error.message).not.toContain("PRIVATE");
  });

  it("gives up on a binding that never answers and takes no notice of the signal", async () => {
    const door = hostedModels({ run: () => new Promise<Response>(() => undefined) });
    await expect(door(JSON.stringify({ model: "m", instructions: "i", input: "x", max_output_tokens: 1 }), AbortSignal.timeout(20))).rejects.toThrow();
  });
});

describe("a provider's refusal of the key", () => {
  const keyed = (status: number, body = "{}") =>
    verificationAccess({ credential: () => "a-key", fetch: outboundFetch([KEYED.host], (async () => new Response(body, { status })) as typeof fetch), quotas: memoryQuotaStore(), sink: memoryVerificationSink(), now: () => NOW, providers: [KEYED] });

  it.each([
    [401, "key_refused"],
    [403, "key_refused"],
    [429, "other"],
    [500, "other"],
  ])("a %i is told apart as %s", async (status, kind) => {
    expect(await problem(keyed(status).call({ ...ASKED, model: "keyed-small" }))).toMatchObject({ name: "VerificationFailed", kind });
  });

  it("does not take another company's words for Cloudflare's: its code counts for a hosted model only", async () => {
    expect(await problem(keyed(429, '{"internalCode":3036}').call({ ...ASKED, model: "keyed-small" }))).toMatchObject({ kind: "other" });
  });
});

describe("a hosted model on a list of providers", () => {
  it("is sound beside one with a key, and unsound with no binding, name or count of its own", () => {
    expect(providersProblem([KEYED, HOSTED])).toBeUndefined();
    expect(providersProblem([{ ...HOSTED, binding: "" as never }])).toMatch(/no binding/);
    expect(providersProblem([KEYED, { ...HOSTED, id: KEYED.id }])).toMatch(/two providers are named/);
    expect(providersProblem([KEYED, { ...HOSTED, spendKey: KEYED.spendKey }])).toMatch(/share a count of spend/);
    expect(providersProblem([KEYED, { ...HOSTED, models: KEYED.models }])).toMatch(/listed for two providers/);
  });

  it("does not stand in for the refusal of a call that was never sent", async () => {
    expect(new VerificationRefused("not_set_up", "x")).not.toBeInstanceOf(VerificationFailed);
  });
});

/** Every TypeScript file under a folder. */
function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(folder, entry.name)) : entry.name.endsWith(".ts") ? [join(folder, entry.name).replaceAll("\\", "/")] : []));
}

describe("the one place that calls the binding", () => {
  it("is src/verify/hosted.ts, and it never names a gateway", () => {
    const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const users = sources("src").filter((file) => /returnRawResponse|\bAI\s*\.\s*run\b|\bai\s*\.\s*run\b/.test(code(file)));
    expect(users).toEqual(["src/verify/hosted.ts"]);
    expect(code("src/verify/hosted.ts")).not.toMatch(/gateway/i);
  });
});
