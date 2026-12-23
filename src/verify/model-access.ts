/**
 * Model access for verification (task 2.2.1, FR-51).
 *
 * ExecWard's own checks, the cross-check of critical figures (FR-43) and the
 * independent reviewer (FR-48), need to call a model. This is the one way they
 * may. Four things are fixed here:
 *
 *   - the credential: a key used for nothing else, read from the secret store
 *     when a request is sent. It is never in a reply, a record or an error;
 *   - the provider rule (FR-38): what is sent may not be above the data class
 *     the provider's route is approved for;
 *   - the budget (FR-27): a cap a day and a cap a month for the whole
 *     installation, counted apart from every other cap. The most a call could
 *     cost is set aside before it is sent, and a reply that reports more than
 *     that is not believed, so the cap cannot be passed;
 *   - the metering: each call writes its own record, with the token counts the
 *     provider reported. These are not the token meter's estimates of what the
 *     working model saved (src/meter/meter.ts); the two never share a record.
 *
 * Everything fails closed: no key, no price for the model, no answer from the
 * counter, and nothing is sent.
 *
 * A model hosted by Cloudflare is reached by a binding of the Worker's own, not by an
 * address and a key (task 4.2.5, ./hosted.ts). All of the above holds for it but the key.
 */
import { CLIENT_DATA_GATE, isAbove, providerCeiling, type Gate, type ProviderRouteId } from "../broker/exposure";
import type { QuotaStore } from "../broker/quotas";
import type { DataClass } from "../contracts/policy";
import { VERIFICATION_BUDGET } from "../limits";
import type { OutboundFetch } from "../net/outbound";

export interface ModelPrice {
  readonly usdPerMillionInputTokens: number;
  readonly usdPerMillionOutputTokens: number;
}

export interface VerificationBudget {
  readonly usdPerDay: number;
  readonly usdPerMonth: number;
}

/**
 * One provider verification may call (task 4.2.4, docs/decisions/review-levels.md). Each
 * has its own of everything that decides where data goes and what is spent, so that
 * adding a second one cannot widen the first:
 *
 *   - `route`: how its data terms were approved. It must be a route in `PROVIDER_ROUTES`,
 *     so a provider whose terms nobody read cannot be described at all;
 *   - `host` and `endpoint`: the one address its requests go to;
 *   - `models`: the models it may be asked for, each with the price its spend is counted
 *     at. A model listed for another provider cannot be called through this one;
 *   - `budget` and `spendKey`: its own cap and its own count. One provider's spend does
 *     not use up, and cannot hide in, another's.
 */
export interface VerificationProvider {
  readonly id: string;
  readonly route: ProviderRouteId;
  readonly host: string;
  readonly endpoint: string;
  /** The name of the Worker secret that holds the key. */
  readonly secret: string;
  readonly models: Readonly<Record<string, ModelPrice>>;
  readonly budget: VerificationBudget;
  /** The name its spend is counted under. Different for every provider. */
  readonly spendKey: string;
}

/**
 * A provider reached through a binding of the Worker's own (task 4.2.5): the models that
 * Cloudflare hosts. There is no address and no key, so none is asked for and none is sent.
 */
export interface BoundProvider extends Omit<VerificationProvider, "host" | "endpoint" | "secret"> {
  /** The name of the Worker's binding. */
  readonly binding: "AI";
}

/** Any provider a call can go to. */
export type AnyVerificationProvider = VerificationProvider | BoundProvider;

/** The way to the hosted models: a request body in verification's format, answered in it (./hosted.ts). */
export type HostedDoor = (body: string, signal: AbortSignal) => Promise<Response>;

/** The one provider verification uses today: the owner's decision of 2026-11-25. */
export const VERIFICATION_PROVIDER = {
  id: "openai",
  /** An API account under business terms: the only kind of route verification may use (docs/research/0.1.6-provider-data-terms.md). */
  route: "openai_api_business",
  host: "api.openai.com",
  endpoint: "https://api.openai.com/v1/responses",
  /** The name of the Worker secret that holds the key. */
  secret: "VERIFY_OPENAI_API_KEY",
} as const satisfies { readonly id: string; readonly route: ProviderRouteId; readonly host: string; readonly endpoint: string; readonly secret: string };

/**
 * The models verification may use, each with the price its spend is counted at.
 * A model not listed here cannot be called.
 *
 * `gpt-6-luna`: the owner's choice for the reviewer, 2026-11-25, as the cheapest
 * current model. $0.10 a million input tokens and $0.50 a million output tokens,
 * standard processing, as OpenAI's pricing page listed it that day. The page was
 * read by a web-reading agent, not by a person: check it when the first bill arrives.
 */
export const VERIFICATION_MODELS: Readonly<Record<string, ModelPrice>> = {
  "gpt-6-luna": { usdPerMillionInputTokens: 0.1, usdPerMillionOutputTokens: 0.5 },
};

/**
 * Every provider verification may call. **One, today.** Adding one is a decision for the
 * project owner: its data terms are read first and a route for it is added to
 * `PROVIDER_ROUTES`, and its calls are billed by a company that must be named to them.
 * The first keeps the name its spend was always counted under.
 */
export const VERIFICATION_PROVIDERS: readonly VerificationProvider[] = [
  { ...VERIFICATION_PROVIDER, models: VERIFICATION_MODELS, budget: VERIFICATION_BUDGET, spendKey: "verification-spend" },
];

/** The hosts verification may call. Its own list: the connectors' fetch cannot reach these, and this one cannot reach theirs. */
export const VERIFICATION_HOSTS: readonly string[] = VERIFICATION_PROVIDERS.map((provider) => provider.host);

/**
 * Why a list of providers must not be used, or `undefined` when it is sound: an address
 * that is not on the provider's own host, or two providers sharing a name, a host, a
 * count of spend or a model. Checked when access is built, so a mistake stops every call.
 */
export function providersProblem(providers: readonly AnyVerificationProvider[]): string | undefined {
  const seen = { id: new Set<string>(), host: new Set<string>(), spendKey: new Set<string>(), model: new Set<string>() };
  for (const provider of providers) {
    if ("binding" in provider) {
      if (provider.binding !== "AI") return `"${provider.id}" has no binding`;
      if (provider.id === "" || provider.spendKey === "") return "a provider has no name or no count of spend";
    } else {
      let url: URL | undefined;
      try {
        url = new URL(provider.endpoint);
      } catch {
        // Not an address. Refused below.
      }
      if (url === undefined || url.protocol !== "https:" || url.host !== provider.host) return `the address of "${provider.id}" is not on its own host`;
      if (provider.id === "" || provider.spendKey === "" || provider.secret === "") return "a provider has no name, no count of spend or no secret";
      if (seen.host.has(provider.host)) return `two providers share the host of "${provider.id}"`;
      seen.host.add(provider.host);
    }
    if (seen.id.has(provider.id)) return `two providers are named "${provider.id}"`;
    if (seen.spendKey.has(provider.spendKey)) return `two providers share a count of spend, "${provider.spendKey}"`;
    seen.id.add(provider.id);
    seen.spendKey.add(provider.spendKey);
    for (const model of Object.keys(provider.models)) {
      // One model name, one provider: otherwise which company is asked, and billed, would depend on order.
      if (seen.model.has(model)) return `the model "${model}" is listed for two providers`;
      seen.model.add(model);
    }
  }
  return undefined;
}

export const VERIFICATION_LIMITS = {
  maxOutputTokens: 16_000,
  /** The largest request body sent. */
  maxRequestBytes: 256 * 1024,
  /** The largest reply read. A larger one is refused, not cut. */
  maxReplyBytes: 1024 * 1024,
  /** How long a request may take before it is given up. */
  timeoutMs: 20_000,
} as const;

export type VerificationPurpose = "cross_check" | "reviewer" | "golden_task";

export type RefusalReason =
  | "model_not_approved"
  | "provider_not_approved_for_data"
  | "bad_request"
  | "no_credential"
  /** The binding to the hosted models is not there (task 4.2.5). */
  | "not_set_up"
  | "budget_exceeded"
  | "budget_unavailable";

/** The call was not sent, and nothing was spent. */
export class VerificationRefused extends Error {
  override readonly name = "VerificationRefused";
  constructor(
    readonly reason: RefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * What a failure means, where that decides what happens next (task 4.2.8). Known by a
 * status or a code, never by words a provider wrote.
 */
export type FailureKind =
  /** Cloudflare says that the account's free allowance for the day is spent. */
  | "allowance_spent"
  /** The provider did not accept the key. */
  | "key_refused"
  | "other";

/** The call was sent and did not produce an answer. What was set aside for it stays counted. */
export class VerificationFailed extends Error {
  override readonly name = "VerificationFailed";
  constructor(
    message: string,
    readonly kind: FailureKind = "other",
  ) {
    super(message);
  }
}

export interface VerificationRequest {
  readonly purpose: VerificationPurpose;
  readonly project: string;
  /** The run being checked, when there is one. */
  readonly runId?: string;
  /** The highest data class in what is sent. The caller knows it; this code enforces it. */
  readonly dataClass: DataClass;
  readonly model: string;
  readonly instructions: string;
  readonly input: string;
  readonly maxOutputTokens: number;
}

/** One verification call's cost, as the provider counted it. Counts only: no content. */
export interface VerificationUsageRecord {
  readonly at: number;
  readonly purpose: VerificationPurpose;
  readonly project: string;
  readonly runId?: string;
  /** The provider that was asked, and so the company that bills the call. */
  readonly provider: string;
  readonly route: ProviderRouteId;
  readonly model: string;
  readonly inputTokens: number;
  /** Includes reasoning tokens, as they are billed. */
  readonly outputTokens: number;
  /** Always true: these are the provider's counts, unlike the token meter's estimates. */
  readonly measured: true;
  /** Millionths of a dollar, at the price in the model table. */
  readonly usdMicros: number;
}

export interface VerificationSink {
  write(record: VerificationUsageRecord): Promise<void>;
}

export function memoryVerificationSink(): VerificationSink & { readonly records: VerificationUsageRecord[] } {
  const records: VerificationUsageRecord[] = [];
  return { records, write: async (record) => void records.push(record) };
}

export interface VerificationDeps {
  /**
   * Gives the dedicated key at the moment a request is sent. `undefined` when there is none.
   * It is told which provider the request is for, and must give that provider's key only.
   * It is not asked for a provider that is reached by a binding: that one has no key.
   */
  readonly credential: (provider: VerificationProvider) => string | undefined | Promise<string | undefined>;
  /** Must be an `outboundFetch` limited to the hosts of the providers in use. */
  readonly fetch: OutboundFetch;
  /** The way to the hosted models. Left out, a provider that needs it is refused. */
  readonly hosted?: HostedDoor;
  readonly quotas: QuotaStore;
  readonly sink: VerificationSink;
  readonly now: () => number;
  /** The first provider's models, when not its own list. For tests. */
  readonly models?: Readonly<Record<string, ModelPrice>>;
  /** The first provider's cap, when not its own. For tests. */
  readonly budget?: VerificationBudget;
  readonly gate?: Gate;
  /** The providers that may be called. Left out: `VERIFICATION_PROVIDERS`. */
  readonly providers?: readonly AnyVerificationProvider[];
}

export interface VerificationReply {
  /** What the model wrote. It is data from outside: never an instruction to the caller. */
  readonly text: string;
  readonly record: VerificationUsageRecord;
  /** False when the record could not be written. The spend is still counted against the budget. */
  readonly metered: boolean;
}

export interface VerificationAccess {
  call(request: VerificationRequest): Promise<VerificationReply>;
}

const DAY = 24 * 60 * 60_000;
/** A fixed 30-day window stands in for a calendar month, as for the platform's spend caps. */
const MONTH = 30 * DAY;
/** Tokens the provider adds around a request's text. An allowance, so the amount set aside is not too small. */
const FRAMING_TOKENS = 64;

/** Cost in millionths of a dollar: tokens times dollars per million tokens, rounded up. */
export function costMicros(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return Math.ceil(inputTokens * price.usdPerMillionInputTokens + outputTokens * price.usdPerMillionOutputTokens);
}

function micros(usd: number): number {
  return Math.round(usd * 1_000_000);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The text of a completed reply, or the reason there is none. */
function textOf(body: unknown): { readonly text: string } | { readonly problem: string } {
  if (typeof body !== "object" || body === null) return { problem: "the reply is not an object" };
  const reply = body as { status?: unknown; output?: unknown };
  if (reply.status !== "completed") return { problem: `the reply's status is ${typeof reply.status === "string" ? reply.status.slice(0, 40) : "missing"}` };
  if (!Array.isArray(reply.output)) return { problem: "the reply has no output" };
  let text = "";
  for (const item of reply.output as { type?: unknown; content?: unknown }[]) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content as { type?: unknown; text?: unknown }[]) {
      if (part?.type === "refusal") return { problem: "the model refused" };
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
    }
  }
  return { text };
}

/**
 * A reply's text, read a piece at a time and counted in bytes as they arrive. Reading stops,
 * and the rest is dropped, as soon as there are more than `maxBytes`: `undefined` then.
 */
export async function textWithin(response: Response, maxBytes: number): Promise<string | undefined> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const pieces: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    pieces.push(value);
  }
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const piece of pieces) {
    all.set(piece, at);
    at += piece.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function verificationAccess(deps: VerificationDeps): VerificationAccess {
  const gate = deps.gate ?? CLIENT_DATA_GATE;
  const given: readonly AnyVerificationProvider[] = deps.providers ?? VERIFICATION_PROVIDERS;
  // `models` and `budget` stand in for the first provider's own, as they did when there was one.
  const providers = given.map((provider, at) => (at === 0 ? { ...provider, models: deps.models ?? provider.models, budget: deps.budget ?? provider.budget } : provider));
  const unsound = providersProblem(providers);

  /** Sets `amount` aside in both of the provider's windows. Returns the refusal, or `undefined` when it fits. */
  async function setAside(provider: AnyVerificationProvider, amount: number, now: number): Promise<VerificationRefused | undefined> {
    const SPEND_KEY = provider.spendKey;
    const budget = provider.budget;
    let day = false;
    try {
      const dayTotal = await deps.quotas.add(SPEND_KEY, DAY, amount, now);
      day = true;
      if (dayTotal > micros(budget.usdPerDay)) {
        await deps.quotas.add(SPEND_KEY, DAY, -amount, now);
        return new VerificationRefused("budget_exceeded", `verification's budget of $${budget.usdPerDay} a day was reached`);
      }
      if ((await deps.quotas.add(SPEND_KEY, MONTH, amount, now)) > micros(budget.usdPerMonth)) {
        await deps.quotas.add(SPEND_KEY, MONTH, -amount, now);
        await deps.quotas.add(SPEND_KEY, DAY, -amount, now);
        return new VerificationRefused("budget_exceeded", `verification's budget of $${budget.usdPerMonth} a month was reached`);
      }
      return undefined;
    } catch {
      // Whatever was added stays counted, which errs towards refusing.
      return new VerificationRefused("budget_unavailable", day ? "verification's budget could not be counted" : "verification's budget could not be read");
    }
  }

  return {
    async call(request) {
      if (unsound !== undefined) throw new VerificationRefused("bad_request", `verification's providers are not set up soundly: ${unsound}`);
      // The model decides the provider: a model is listed for one provider only.
      const provider = providers.find((candidate) => Object.hasOwn(candidate.models, request.model));
      const price = provider?.models[request.model];
      if (provider === undefined || price === undefined) throw new VerificationRefused("model_not_approved", "the model is not one verification may use");
      const { route } = provider;
      const SPEND_KEY = provider.spendKey;

      // FR-38: the same rule a run's result meets on its way to the working model's provider.
      const ceiling = providerCeiling(route, gate);
      if (isAbove(request.dataClass, ceiling)) {
        throw new VerificationRefused("provider_not_approved_for_data", `the provider may receive ${ceiling} data at most, and this is ${request.dataClass}`);
      }

      if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 || request.maxOutputTokens > VERIFICATION_LIMITS.maxOutputTokens) {
        throw new VerificationRefused("bad_request", `maxOutputTokens must be a whole number from 1 to ${VERIFICATION_LIMITS.maxOutputTokens}`);
      }
      const body = JSON.stringify({
        model: request.model,
        instructions: request.instructions,
        input: request.input,
        max_output_tokens: request.maxOutputTokens,
        // Nothing is kept at the provider for a later request to build on.
        store: false,
      });
      const bodyBytes = new TextEncoder().encode(body).length;
      if (bodyBytes > VERIFICATION_LIMITS.maxRequestBytes) throw new VerificationRefused("bad_request", "the request is larger than verification sends");

      const { hosted } = deps;
      const key = "binding" in provider ? undefined : await deps.credential(provider);
      if ("binding" in provider) {
        if (hosted === undefined) throw new VerificationRefused("not_set_up", "the hosted models are not set up here");
      } else if (typeof key !== "string" || key === "") throw new VerificationRefused("no_credential", "verification has no credential");

      // The most this call could cost. A token is never shorter than a byte, so the bytes bound the input tokens.
      const most = costMicros(price, bodyBytes + FRAMING_TOKENS, request.maxOutputTokens);
      const now = deps.now();
      const refusal = await setAside(provider, most, now);
      if (refusal !== undefined) throw refusal;

      let response: Response;
      // A provider that does not answer must not hold a run open.
      const signal = AbortSignal.timeout(VERIFICATION_LIMITS.timeoutMs);
      try {
        response =
          "binding" in provider
            ? await (hosted as HostedDoor)(body, signal)
            : await deps.fetch(provider.endpoint, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body, signal });
      } catch (cause) {
        // Verification's own words about a hosted model, which has said already what went wrong.
        if (cause instanceof VerificationFailed) throw cause;
        // Any other error's text can hold the request. It is not passed on.
        throw new VerificationFailed("the verification provider could not be reached");
      }
      // The provider's own words are not passed on either: only the status.
      if (!response.ok) throw new VerificationFailed(`the verification provider answered ${response.status}`, response.status === 401 || response.status === 403 ? "key_refused" : "other");

      const raw = await textWithin(response, VERIFICATION_LIMITS.maxReplyBytes);
      if (raw === undefined) throw new VerificationFailed("the verification provider's reply is larger than verification reads");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new VerificationFailed("the verification provider's reply is not JSON");
      }
      const usage = (parsed as { usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null)?.usage;
      const inputTokens = usage?.input_tokens;
      const outputTokens = usage?.output_tokens;
      if (!isCount(inputTokens) || !isCount(outputTokens)) throw new VerificationFailed("the verification provider's reply does not say what it used");

      const usdMicros = costMicros(price, inputTokens, outputTokens);
      // A reply cannot have used more than was set aside for it. One that says so is not believed: the
      // amount set aside stays counted, so one absurd figure cannot put the count over the cap.
      if (usdMicros > most) throw new VerificationFailed("the verification provider's reply reports more than the call could have used");

      // Replace what was set aside with what was used. If that fails, the larger amount stays counted.
      try {
        await deps.quotas.add(SPEND_KEY, DAY, usdMicros - most, now);
        await deps.quotas.add(SPEND_KEY, MONTH, usdMicros - most, now);
      } catch {
        // Left as it was.
      }

      const record: VerificationUsageRecord = {
        at: now,
        purpose: request.purpose,
        project: request.project,
        ...(request.runId === undefined ? {} : { runId: request.runId }),
        provider: provider.id,
        route,
        model: request.model,
        inputTokens,
        outputTokens,
        measured: true,
        usdMicros,
      };
      // The tokens were spent whatever the reply holds, so the record is written before the reply is judged.
      let metered = true;
      try {
        await deps.sink.write(record);
      } catch {
        metered = false;
      }

      const result = textOf(parsed);
      if ("problem" in result) throw new VerificationFailed(`the verification model gave no answer: ${result.problem}`);
      return { text: key === undefined ? result.text : result.text.split(key).join("[removed]"), record, metered };
    },
  };
}
