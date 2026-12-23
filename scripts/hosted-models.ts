/**
 * Measures models hosted by Cloudflare as ExecWard's reviewer, on the five known-answer
 * cases that production's reviewer is checked with each day (task 4.2.3).
 *
 * What is measured is the real reviewer: its instructions, its limits, the way it reads a
 * verdict, and the daily check that scores it. Only the model behind it is another, and
 * only here. Nothing in this file is loaded by the Worker, and production's list of
 * providers is not changed: adding one is the project owner's decision.
 *
 * Verification speaks one request format, OpenAI's Responses. Cloudflare offers that for
 * the gpt-oss models alone, and chat completions for all of them, so `hostedFetch` changes
 * one into the other on the way out and back.
 *
 * The cap is verification's own: the most a call could cost is set aside before it is
 * sent, and a call that does not fit is not sent.
 */
import { existsSync, writeFileSync } from "node:fs";
import { memoryQuotaStore } from "../src/broker/quotas";
import type { AuditLog } from "../src/audit/log";
import type { OutboundFetch } from "../src/net/outbound";
import { GOLDEN_REVIEW_CASES, quotaGoldenStore, runGoldenCheck, type GoldenCaseResult } from "../src/verify/golden";
import { VERIFICATION_LIMITS, textWithin, verificationAccess, type ModelPrice, type VerificationProvider } from "../src/verify/model-access";
import { reviewer, type Reviewer } from "../src/verify/reviewer";
import { paidCommandOptions } from "./command-options";
import { checkModelBudget, startModelSpend } from "./model-budget";

/**
 * The candidates, of two families, each with Cloudflare's price. Read on 2026-12-23 at
 * https://developers.cloudflare.com/workers-ai/platform/pricing/.
 */
export const HOSTED_MODELS: Readonly<Record<string, ModelPrice>> = {
  "@cf/openai/gpt-oss-20b": { usdPerMillionInputTokens: 0.2, usdPerMillionOutputTokens: 0.3 },
  "@cf/google/gemma-4-26b-a4b-it": { usdPerMillionInputTokens: 0.1, usdPerMillionOutputTokens: 0.3 },
};

/** Cloudflare bills hosted models in Neurons, at one price for all. The same page. */
const USD_PER_NEURON = 0.011 / 1_000;
const FREE_NEURONS_A_DAY = 10_000;

export const CLOUDFLARE_HOST = "api.cloudflare.com";

/**
 * Where the token comes from, and the only place: the script never asks Wrangler for it.
 * A test starts the script with every key and token taken out of its environment, and that
 * must be enough to know that it cannot pay.
 */
export const WORKERS_AI_TOKEN = "EXECWARD_WORKERS_AI_TOKEN";
const ACCOUNT_VARIABLE = "CLOUDFLARE_ACCOUNT_ID";

const DEFAULT_ROUNDS = 5;
const MAX_ROUNDS = 20;
const MONTH = 30 * 24 * 60 * 60_000;
const SPEND_KEY = "hosted-reviewer";
/** How much of a reply that could not be used is kept. */
const RAW_CHARS = 1_500;

/** One request to a hosted model, and what came back. */
export interface HostedCall {
  /** The HTTP status, or null when no reply came. */
  readonly status: number | null;
  readonly seconds: number;
  /** Why the model stopped writing, in its host's word. */
  readonly finish?: string;
  /** What it answered. */
  readonly text?: string;
  /** How much reasoning came beside the answer. Its text is not read as an answer. */
  readonly reasoningChars?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Why the reply could not be used at all, when it could not. */
  readonly unusable?: string;
  /** The start of such a reply. */
  readonly raw?: string;
  /** Cloudflare's own headers about the model call: a number as it was, anything else only as present. */
  readonly headers: Readonly<Record<string, string>>;
}

interface Read {
  readonly finish: string;
  readonly text: string;
  readonly reasoningChars: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Reads a chat completion, or says why it is not one. */
function readCompletion(raw: string): Read | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "the reply is not JSON";
  }
  const body = parsed as { choices?: { message?: Record<string, unknown>; finish_reason?: unknown }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } } | null;
  const choice = Array.isArray(body?.choices) ? body.choices[0] : undefined;
  if (typeof choice?.message !== "object" || choice.message === null) return "the reply is not a chat completion";
  const inputTokens = body?.usage?.prompt_tokens;
  const outputTokens = body?.usage?.completion_tokens;
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number") return "the reply does not say what it used";
  const { content, reasoning_content: reasoningContent, reasoning } = choice.message;
  const thoughts = typeof reasoningContent === "string" ? reasoningContent : typeof reasoning === "string" ? reasoning : "";
  return {
    finish: typeof choice.finish_reason === "string" ? choice.finish_reason : "none given",
    text: typeof content === "string" ? content : "",
    reasoningChars: thoughts.length,
    inputTokens,
    outputTokens,
  };
}

/**
 * Verification's request, sent as a chat completion, and the reply given back in the shape
 * verification reads. `saw` is told of every request.
 *
 * No header names a gateway. Cloudflare's gateway can keep what it is sent, and the
 * reviewer must have none in front of it (docs/research/4.2.2-cloudflare-hosted-models.md).
 */
export function hostedFetch(send: OutboundFetch, saw: (call: HostedCall) => void): OutboundFetch {
  return async (url, init) => {
    const asked = JSON.parse(String(init?.body)) as { model: string; instructions: string; input: string; max_output_tokens: number };
    const body = JSON.stringify({
      model: asked.model,
      messages: [
        { role: "system", content: asked.instructions },
        { role: "user", content: asked.input },
      ],
      // The one name for this that all the candidates' pages list. Left out, some stop at 256.
      max_tokens: asked.max_output_tokens,
    });
    const began = performance.now();
    const seconds = (): number => Number(((performance.now() - began) / 1_000).toFixed(2));
    let response: Response;
    let raw: string | undefined;
    try {
      response = await send(url, { ...init, body });
      raw = await textWithin(response, VERIFICATION_LIMITS.maxReplyBytes);
    } catch (error) {
      saw({ status: null, seconds: seconds(), headers: {} });
      throw error;
    }
    const headers = Object.fromEntries([...response.headers].filter(([name]) => name.startsWith("cf-ai")).map(([name, value]) => [name, /^\d+(\.\d+)?$/.test(value) ? value : "present"]));
    const seen = { status: response.status, seconds: seconds(), headers };
    const read = !response.ok ? `Cloudflare answered ${response.status}` : raw === undefined ? "the reply is larger than verification reads" : readCompletion(raw);
    if (typeof read === "string") {
      saw({ ...seen, unusable: read, raw: (raw ?? "").slice(0, RAW_CHARS) });
      return new Response(null, { status: response.ok ? 502 : response.status });
    }
    saw({ ...seen, ...read });
    return Response.json({
      status: read.finish === "stop" ? "completed" : `cut off: ${read.finish}`,
      output: [{ type: "message", content: [{ type: "output_text", text: read.text }] }],
      usage: { input_tokens: read.inputTokens, output_tokens: read.outputTokens },
    });
  };
}

/** `cut off`: the model used up the reviewer's whole allowance before it had answered. `no answer`: nothing usable came, so the model was not measured. */
export type Kind = "right" | "wrong" | "unreadable" | "cut off" | "no answer";
const KINDS: readonly Kind[] = ["right", "wrong", "unreadable", "cut off", "no answer"];

/** One case, asked once. */
export interface HostedRow extends GoldenCaseResult {
  readonly model: string;
  readonly round: number;
  readonly kind: Kind;
  readonly call?: HostedCall;
}

function kindOf(result: GoldenCaseResult, call: HostedCall | undefined): Kind {
  if (result.ok) return "right";
  if (result.outcome !== "unreviewed") return "wrong";
  if (result.reason?.startsWith("unreadable_verdict") === true) return "unreadable";
  return call?.finish !== undefined && call.finish !== "stop" ? "cut off" : "no answer";
}

interface Setting {
  readonly models: readonly string[];
  readonly rounds: number;
  readonly capUsd: number;
  readonly account: string;
  readonly token: string;
  readonly send: OutboundFetch;
}

/** A measurement that can be asked, at any time, what it has so far and what that cost. */
function measurement(setting: Setting): { readonly rows: HostedRow[]; run(): Promise<void>; spentUsd(): Promise<number> } {
  const rows: HostedRow[] = [];
  // One count for all models, and one moment for the whole run: the count's windows cannot turn over in the middle of it.
  const quotas = memoryQuotaStore();
  const startedAt = Date.now();
  const now = (): number => startedAt;
  const provider: VerificationProvider = {
    id: "cloudflare",
    // Its terms are read, but no route is approved for it. The cases are made up and public.
    route: "unknown",
    host: CLOUDFLARE_HOST,
    endpoint: `https://${CLOUDFLARE_HOST}/client/v4/accounts/${setting.account}/ai/v1/chat/completions`,
    secret: WORKERS_AI_TOKEN,
    models: HOSTED_MODELS,
    budget: { usdPerDay: setting.capUsd, usdPerMonth: setting.capUsd },
    spendKey: SPEND_KEY,
  };

  async function measure(model: string): Promise<void> {
    const calls: HostedCall[] = [];
    const access = verificationAccess({
      credential: () => setting.token,
      fetch: hostedFetch(setting.send, (call) => calls.push(call)),
      quotas,
      sink: { write: async () => undefined },
      now,
      providers: [provider],
    });
    const asked = reviewer({ access, model });
    let stopped = false;
    for (let round = 1; round <= setting.rounds && !stopped; round += 1) {
      const callOf: (HostedCall | undefined)[] = [];
      const watched: Reviewer = {
        async review(input) {
          if (stopped) {
            callOf.push(undefined);
            return { outcome: "unreviewed", reason: "reviewer_failed", detail: "not asked: this model was stopped" };
          }
          const before = calls.length;
          const verdict = await asked.review(input);
          const call = calls[before];
          callOf.push(call);
          // A first reply that cannot be used says that the next will not be either.
          stopped = calls.length === 1 && call?.unusable !== undefined;
          return verdict;
        },
      };
      let results: readonly GoldenCaseResult[] = [];
      const audit: AuditLog = {
        record: async (event) => {
          results = (event.body as { cases: readonly GoldenCaseResult[] }).cases;
        },
      };
      // A round is a first day: it remembers no other, so it never comes to raising an item.
      const queue = { raise: () => Promise.reject(new Error("a round raises nothing")) };
      await runGoldenCheck({ reviewer: watched, store: quotaGoldenStore(memoryQuotaStore()), queue, audit, now });
      results.forEach((result, index) => {
        const call = callOf[index];
        rows.push({ model, round, ...result, kind: kindOf(result, call), ...(call === undefined ? {} : { call }) });
      });
    }
  }

  return {
    rows,
    // The models beside each other, which is quicker, and each model's cases one after another, as the daily check asks them.
    run: async () => void (await Promise.all(setting.models.map(measure))),
    spentUsd: async () => (await quotas.add(SPEND_KEY, MONTH, 0, startedAt)) / 1_000_000,
  };
}

/** The most such a run could cost: what it would set aside, if no reply ever came to put the real amount in its place. */
export async function mostUsd(models: readonly string[], rounds: number): Promise<number> {
  const plan = measurement({ models, rounds, capUsd: 1_000, account: "0".repeat(32), token: "none", send: () => Promise.reject(new Error("nothing is sent")) });
  await plan.run();
  return plan.spentUsd();
}

/** How one model did. */
function summary(rows: readonly HostedRow[], rounds: number) {
  const count = Object.fromEntries(KINDS.map((kind) => [kind, rows.filter((row) => row.kind === kind).length])) as Record<Kind, number>;
  const planned = rounds * GOLDEN_REVIEW_CASES.length;
  const seconds = rows.flatMap((row) => (row.call?.text === undefined ? [] : [row.call.seconds])).sort((a, b) => a - b);
  return {
    // Decided before the run: every case right, in every round.
    passes: count.right === planned,
    planned,
    ...count,
    byCase: Object.fromEntries(GOLDEN_REVIEW_CASES.map((golden) => [golden.id, rows.filter((row) => row.id === golden.id).map((row) => row.kind)])),
    inputTokens: rows.reduce((total, row) => total + (row.call?.inputTokens ?? 0), 0),
    outputTokens: rows.reduce((total, row) => total + (row.call?.outputTokens ?? 0), 0),
    medianSeconds: seconds[Math.floor(seconds.length / 2)] ?? null,
    longestSeconds: seconds.at(-1) ?? null,
  };
}

const neurons = (usd: number): string => Math.ceil(usd / USD_PER_NEURON).toLocaleString("en-US");

/**
 * The command. Gives its exit code: 0 when every model answered every case, well or badly;
 * 1 when some answers never came, so that part of the measurement is missing.
 */
export async function hostedReviewer(args: readonly string[], environment: Readonly<Record<string, string | undefined>>, send: OutboundFetch, print: (line: string) => void): Promise<number> {
  const options = paidCommandOptions(args, { values: ["cap", "rounds", "out"], lists: ["model"], flags: ["dry-run"] });
  const refuse = (why: string): never => {
    throw new Error(`Cannot start: ${why}. Nothing was sent.`);
  };
  const cap = Number(options.value("cap"));
  if (!Number.isFinite(cap) || cap <= 0) refuse("give a spend cap in US dollars, for example --cap 0.1");
  const rounds = Number(options.value("rounds") ?? DEFAULT_ROUNDS);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) refuse(`--rounds takes a whole number from 1 to ${MAX_ROUNDS}`);
  const given = options.list("model");
  for (const model of given) {
    if (!Object.hasOwn(HOSTED_MODELS, model)) refuse(`no price is recorded for ${model}`);
    if (given.indexOf(model) !== given.lastIndexOf(model)) refuse(`${model} was given twice`);
  }
  const models = given.length > 0 ? given : Object.keys(HOSTED_MODELS);
  const dryRun = options.flag("dry-run");
  const out = options.value("out") ?? "";
  if (!dryRun && out === "") refuse("say where the record goes: --out <file>");
  if (!dryRun && existsSync(out)) refuse(`${out} is there already, and an earlier record is not written over`);

  const most = await mostUsd(models, rounds);
  print(`${models.length} models, ${rounds} rounds of ${GOLDEN_REVIEW_CASES.length} cases: ${models.length * rounds * GOLDEN_REVIEW_CASES.length} calls. At most $${most.toFixed(4)}, or about ${neurons(most)} Neurons. The cap is $${cap}.`);
  print(`Cloudflare gives an account ${FREE_NEURONS_A_DAY.toLocaleString("en-US")} Neurons a day free, shared by all it runs. Models: ${models.join(", ")}`);
  if (dryRun) return 0;

  // The month's budget for model spend (task G.22), before anything else is asked of this run.
  checkModelBudget(cap);
  const token = environment[WORKERS_AI_TOKEN] ?? "";
  if (token === "") refuse(`${WORKERS_AI_TOKEN} is not set`);
  const account = environment[ACCOUNT_VARIABLE] ?? "";
  if (!/^[0-9a-f]{32}$/.test(account)) refuse(`${ACCOUNT_VARIABLE} is not an account's id`);

  // Entered in the ledger at its whole cap before anything is sent, so that a run cut short is still counted.
  const spend = startModelSpend({ what: `hosted models as the reviewer, on its known-answer cases: ${args.join(" ")}`, billedBy: "Cloudflare", capUsd: cap });
  const at = new Date().toISOString();
  const run = measurement({ models, rounds, capUsd: cap, account, token, send });
  const results = (): Record<string, ReturnType<typeof summary>> => Object.fromEntries(models.map((model) => [model, summary(run.rows.filter((row) => row.model === model), rounds)]));
  try {
    await run.run();
  } finally {
    // Whatever happened, what was paid for is kept and what it cost is entered.
    const usd = await run.spentUsd();
    try {
      const record = JSON.stringify({ about: "Models hosted by Cloudflare as ExecWard's reviewer, on its known-answer cases (task 4.2.3). Written by scripts/hosted-reviewer.ts.", at, rounds, capUsd: cap, usd, neurons: Math.ceil(usd / USD_PER_NEURON), models: results(), rows: run.rows }, null, 2);
      // The repository is public. Neither of these belongs in it, whatever a reply repeats.
      writeFileSync(out, `${record.split(token).join("[removed]").split(account).join("[removed]")}\n`, { flag: "wx" });
    } finally {
      spend.settle(usd, out);
    }
  }
  const byModel = results();
  for (const [model, one] of Object.entries(byModel)) {
    print(`${model}: ${one.right} of ${one.planned} right, ${one.wrong} wrong, ${one.unreadable} unreadable, ${one["cut off"]} cut off, ${one["no answer"]} no answer. ${one.passes ? "Passes" : "Does not pass"}. Median ${one.medianSeconds ?? "?"} s, longest ${one.longestSeconds ?? "?"} s.`);
  }
  print(`Written to ${out}`);
  return Object.values(byModel).every((one) => one.planned === one.right + one.wrong + one.unreadable + one["cut off"]) ? 0 : 1;
}
