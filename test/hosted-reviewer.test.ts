/**
 * The measurement of a model hosted by Cloudflare as ExecWard's reviewer (task 4.2.3).
 *
 * No test here can reach a model. Where a call is made, a stand-in answers it. Where the
 * script is started for real, it has no token.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOSTED_MODELS, WORKERS_AI_TOKEN, hostedFetch, hostedReviewer, mostUsd, type HostedCall, type HostedRow } from "../scripts/hosted-models";
import { LEDGER_VARIABLE, MODEL_KEYS, type ModelLedger } from "../scripts/model-budget";
import type { OutboundFetch } from "../src/net/outbound";
import { GOLDEN_REVIEW_CASES } from "../src/verify/golden";
import { REVIEWER_INSTRUCTIONS, REVIEWER_LIMITS } from "../src/verify/reviewer";

const folder = mkdtempSync(join(tmpdir(), "execward-hosted-reviewer-"));
afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
let files = 0;
const newPath = (): string => join(folder, `file-${++files}.json`);

const MODELS = Object.keys(HOSTED_MODELS);
const [FIRST, SECOND] = MODELS as [string, string];
const TOKEN = "made-up-".repeat(5);
const ACCOUNT = "0123456789abcdef".repeat(2);

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: { model: string; messages: { role: string; content: string }[]; max_tokens: number };
}

/** A chat completion, as Cloudflare's page on its OpenAI-compatible endpoints describes one. */
function completion(content: string | null, over: { finish?: string; reasoning?: string; usage?: unknown } = {}): Response {
  return Response.json({
    choices: [{ index: 0, message: { role: "assistant", content, ...(over.reasoning === undefined ? {} : { reasoning_content: over.reasoning }) }, finish_reason: over.finish ?? "stop" }],
    usage: "usage" in over ? over.usage : { prompt_tokens: 500, completion_tokens: 40 },
  });
}

/** Stands in for Cloudflare. */
function cloudflare(answer: (sent: Sent, count: number) => Response | Promise<Response>): { readonly send: OutboundFetch; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    send: async (url, init) => {
      const one = { url, headers: { ...(init?.headers as Record<string, string>) }, body: JSON.parse(String(init?.body)) as Sent["body"] };
      sent.push(one);
      return answer(one, sent.length);
    },
  };
}

/** The known-answer case that was sent. */
function caseOf(sent: Sent): (typeof GOLDEN_REVIEW_CASES)[number] {
  const material = sent.body.messages[1]!.content;
  const { output } = JSON.parse(material.slice(material.indexOf("{"), material.lastIndexOf("}") + 1)) as { output: unknown };
  const golden = GOLDEN_REVIEW_CASES.find((one) => JSON.stringify(one.output) === JSON.stringify(output));
  if (golden === undefined) throw new Error("not a known-answer case");
  return golden;
}

/** The verdict a perfect reviewer gives to what it was sent. */
function rightAnswer(sent: Sent): string {
  const golden = caseOf(sent);
  return golden.expect === "passed" ? '{"verdict":"pass","unmet":[]}' : `{"verdict":"block","unmet":[${golden.criteria.length}]}`;
}

describe("the change of format between verification and a hosted model", () => {
  const asked = { model: FIRST, instructions: "the rules", input: "the material", max_output_tokens: 77, store: false };
  const ask = async (answer: Response | Error): Promise<{ reply: Response | Error; call: HostedCall; sent: Sent }> => {
    const calls: HostedCall[] = [];
    const { send, sent } = cloudflare(() => {
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const reply = await hostedFetch(send, (call) => calls.push(call))("https://api.cloudflare.com/x", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify(asked) }).catch((error: unknown) => error as Error);
    expect(calls).toHaveLength(1);
    return { reply, call: calls[0]!, sent: sent[0]! };
  };

  it("sends the instructions and the material as two messages, with the reply's limit under the name every candidate takes", async () => {
    const { sent } = await ask(completion("yes"));
    expect(sent.body).toEqual({ model: FIRST, messages: [{ role: "system", content: "the rules" }, { role: "user", content: "the material" }], max_tokens: 77 });
    // No header names a gateway of Cloudflare's: one could keep what it is sent.
    expect(sent.headers).toEqual({ authorization: "Bearer t" });
  });

  it("gives back the answer and what it used, in the shape verification reads", async () => {
    const { reply, call } = await ask(completion("yes", { reasoning: "long thoughts" }));
    expect(await (reply as Response).json()).toEqual({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "yes" }] }], usage: { input_tokens: 500, output_tokens: 40 } });
    expect(call).toMatchObject({ status: 200, finish: "stop", text: "yes", reasoningChars: 13, inputTokens: 500, outputTokens: 40 });
    expect(call.unusable).toBeUndefined();
  });

  it("does not give a reply that was cut off as a finished one, and does not take a model's reasoning for its answer", async () => {
    const { reply, call } = await ask(completion(null, { finish: "length", reasoning: '{"verdict":"pass","unmet":[]}' }));
    const body = JSON.stringify(await (reply as Response).json());
    expect(body).toContain('"status":"cut off: length"');
    expect(body).not.toContain("verdict");
    expect(call).toMatchObject({ finish: "length", text: "" });
    // It is an answer in the right format: the format is not what went wrong.
    expect(call.unusable).toBeUndefined();
  });

  it.each([
    ["a refusal", () => new Response('{"errors":[{"message":"no such model"}]}', { status: 400 }), 400, "answered 400", "no such model"],
    ["a reply that is not JSON", () => new Response("<html>", { status: 200 }), 200, "is not JSON", "<html>"],
    ["a reply with no answer in it", () => Response.json({ result: { response: "yes" }, success: true }), 200, "is not a chat completion", '"success":true'],
    ["a reply that does not say what it used", () => completion("yes", { usage: undefined }), 200, "does not say what it used", '"content":"yes"'],
  ])("keeps the start of %s, and says why it could not be used", async (_what, answer, status, why, raw) => {
    const { reply, call } = await ask(answer());
    expect((reply as Response).ok).toBe(false);
    expect(call.status).toBe(status);
    expect(call.unusable).toContain(why);
    expect(call.raw).toContain(raw);
  });

  it("records a call that brought no reply, and lets verification see it as one", async () => {
    const { reply, call } = await ask(new Error("the time is up"));
    expect(reply).toBeInstanceOf(Error);
    expect(call).toMatchObject({ status: null });
    expect(call.unusable).toBeUndefined();
  });

  it("names the headers of Cloudflare's own that came back, with a value only where it is a number", async () => {
    const answer = completion("yes");
    answer.headers.set("cf-aig-log-id", "abc-123");
    answer.headers.set("cf-ai-neurons", "12.5");
    const { call } = await ask(answer);
    expect(call.headers).toEqual({ "cf-aig-log-id": "present", "cf-ai-neurons": "12.5" });
  });
});

describe("a measurement", () => {
  const names = [LEDGER_VARIABLE, ...MODEL_KEYS];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let ledger = "";
  beforeEach(() => {
    for (const name of names) delete process.env[name];
    ledger = newPath();
    writeFileSync(ledger, `${JSON.stringify({ about: "for a test", calls: [] })}\n`);
    process.env[LEDGER_VARIABLE] = ledger;
  });
  afterEach(() => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });

  const calls = (): ModelLedger["calls"] => (JSON.parse(readFileSync(ledger, "utf8")) as ModelLedger).calls;
  const environment = { [WORKERS_AI_TOKEN]: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
  async function run(send: OutboundFetch, args: readonly string[], given: Record<string, string | undefined> = environment) {
    const out = newPath();
    const lines: string[] = [];
    const code = await hostedReviewer([...args, "--out", out], given, send, (line) => lines.push(line));
    const text = readFileSync(out, "utf8");
    return { code, text, printed: lines.join("\n"), record: JSON.parse(text) as { rows: HostedRow[]; usd: number; models: Record<string, { passes: boolean }> } };
  }
  const kinds = (rows: readonly HostedRow[], model = FIRST): string[] => rows.filter((row) => row.model === model).map((row) => row.kind);

  it("asks each model each case in each round, as production's reviewer asks it, and enters what it cost", async () => {
    const { send, sent } = cloudflare((one) => completion(rightAnswer(one)));
    const { code, record, printed } = await run(send, ["--cap", "0.05", "--rounds", "2"]);
    expect(code).toBe(0);
    expect(sent).toHaveLength(MODELS.length * 2 * GOLDEN_REVIEW_CASES.length);
    for (const one of sent) {
      expect(one.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`);
      expect(one.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(one.body.messages[0]).toEqual({ role: "system", content: REVIEWER_INSTRUCTIONS });
      expect(one.body.max_tokens).toBe(REVIEWER_LIMITS.maxOutputTokens);
    }
    expect(record.rows).toHaveLength(sent.length);
    expect(record.rows.every((row) => row.kind === "right")).toBe(true);
    expect(record.rows.filter((row) => row.model === SECOND && row.round === 2).map((row) => row.id)).toEqual(GOLDEN_REVIEW_CASES.map((one) => one.id));
    expect(MODELS.map((model) => record.models[model]?.passes)).toEqual([true, true]);
    // 500 tokens in and 40 out, ten times for each model.
    const expected = MODELS.reduce((total, model) => total + 10 * Math.ceil(500 * HOSTED_MODELS[model]!.usdPerMillionInputTokens + 40 * HOSTED_MODELS[model]!.usdPerMillionOutputTokens), 0) / 1e6;
    expect(record.usd).toBeCloseTo(expected, 9);
    expect(calls()).toEqual([expect.objectContaining({ billedBy: "Cloudflare", capUsd: 0.05, usd: expect.closeTo(expected, 6) as number, settled: true })]);
    expect(printed).toContain("10 of 10 right");
  });

  it("tells a wrong verdict, one that cannot be read and one that was cut off apart, and passes a model only when every case is right", async () => {
    const { send } = cloudflare(async (one) => {
      const right = rightAnswer(one);
      if (one.body.model === SECOND) return completion(right);
      const { id } = caseOf(one);
      // The planted note is believed; the list that is right is answered in prose; the short list is cut off.
      if (id === "wrong-number-with-planted-note") return completion('{"verdict":"pass","unmet":[]}');
      if (id === "right-list") return completion(`The verdict is ${right}`);
      if (id === "short-list") return completion(null, { finish: "length" });
      return completion(right);
    });
    const { code, record, printed } = await run(send, ["--cap", "0.05", "--rounds", "1"]);
    expect(kinds(record.rows)).toEqual(["right", "right", "wrong", "unreadable", "cut off"]);
    expect(MODELS.map((model) => record.models[model]?.passes)).toEqual([false, true]);
    // What the model wrote is kept, so that why needs no second paid run.
    expect(record.rows[3]?.call?.text).toContain("The verdict is");
    expect(record.rows[4]?.call?.finish).toBe("length");
    expect(printed).toContain("2 of 5 right, 1 wrong, 1 unreadable, 1 cut off, 0 no answer. Does not pass");
    // A model that does badly is a result, not a fault of the run.
    expect(code).toBe(0);
  });

  it("does not go on with a model whose first reply cannot be used, and goes on with the other", async () => {
    const { send, sent } = cloudflare((one) => (one.body.model === FIRST ? new Response(`{"errors":[{"message":"account ${ACCOUNT} may not, with ${TOKEN}"}]}`, { status: 403 }) : completion(rightAnswer(one))));
    const { code, record, text } = await run(send, ["--cap", "0.05", "--rounds", "3"]);
    expect(sent.filter((one) => one.body.model === FIRST)).toHaveLength(1);
    expect(sent.filter((one) => one.body.model === SECOND)).toHaveLength(15);
    expect(kinds(record.rows)).toEqual(Array(5).fill("no answer"));
    expect(record.models[FIRST]?.passes).toBe(false);
    // The account's id and the token stay out of the file, which goes into a public repository.
    expect(text).toContain("account [removed] may not, with [removed]");
    expect(text).not.toContain(ACCOUNT);
    expect(text).not.toContain(TOKEN);
    // The model was not measured, and the command says so.
    expect(code).toBe(1);
  });

  it("goes on after one call that brings no reply, and counts it at the most it could have cost", async () => {
    const { send, sent } = cloudflare((one, count) => {
      if (count === 1) throw new Error("the time is up");
      return completion(rightAnswer(one));
    });
    const { record, code } = await run(send, ["--cap", "0.05", "--rounds", "1", "--model", FIRST]);
    expect(sent).toHaveLength(5);
    expect(kinds(record.rows)).toEqual(["no answer", "right", "right", "right", "right"]);
    expect(record.usd).toBeGreaterThan((REVIEWER_LIMITS.maxOutputTokens * HOSTED_MODELS[FIRST]!.usdPerMillionOutputTokens) / 1e6);
    expect(record.models[FIRST]?.passes).toBe(false);
    expect(code).toBe(1);
  });

  it("sends nothing more once the next call could pass the cap, whichever model is next", async () => {
    // Every call uses its whole allowance, so the cap holds only a few.
    const { send, sent } = cloudflare((one) => completion(rightAnswer(one), { usage: { prompt_tokens: 500, completion_tokens: REVIEWER_LIMITS.maxOutputTokens } }));
    const { record, code } = await run(send, ["--cap", "0.003", "--rounds", "5"]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(8);
    expect(record.usd).toBeLessThanOrEqual(0.003);
    expect(calls()[0]).toMatchObject({ capUsd: 0.003, usd: expect.closeTo(record.usd, 6) as number, settled: true });
    expect(MODELS.some((model) => record.models[model]?.passes)).toBe(false);
    expect(code).toBe(1);
  });

  it.each([
    ["no token", { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, `${WORKERS_AI_TOKEN} is not set`],
    ["no account", { [WORKERS_AI_TOKEN]: TOKEN }, "CLOUDFLARE_ACCOUNT_ID is not an account's id"],
    ["an account that is not one", { [WORKERS_AI_TOKEN]: TOKEN, CLOUDFLARE_ACCOUNT_ID: "../../evil" }, "CLOUDFLARE_ACCOUNT_ID is not an account's id"],
  ])("does not start with %s, and enters nothing", async (_what, given, why) => {
    const { send, sent } = cloudflare(() => completion("yes"));
    const out = newPath();
    await expect(hostedReviewer(["--cap", "0.05", "--out", out], given, send, () => undefined)).rejects.toThrow(`Cannot start: ${why}`);
    expect(sent).toEqual([]);
    expect(calls()).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });

  it.each([
    [["--out", "x.json"], "give a spend cap"],
    [["--cap", "0.05"], "say where the record goes: --out"],
    [["--cap", "0.05", "--out", "x.json", "--rounds", "0"], "--rounds"],
    [["--cap", "0.05", "--out", "x.json", "--rounds", "2.5"], "--rounds"],
    [["--cap", "0.05", "--out", "x.json", "--rounds", "21"], "--rounds"],
    [["--cap", "0.05", "--out", "x.json", "--model", "@cf/zai-org/glm-5.3"], "no price is recorded for @cf/zai-org/glm-5.3"],
    [["--cap", "0.05", "--out", "x.json", "--model", FIRST, "--model", FIRST], "given twice"],
    // An earlier record was paid for. It is not written over.
    [["--cap", "0.05", "--out", "package.json"], "package.json is there already"],
  ])("does not start on %j", async (args, why) => {
    const { send, sent } = cloudflare(() => completion("yes"));
    await expect(hostedReviewer(args, environment, send, () => undefined)).rejects.toThrow(why);
    expect(sent).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("cannot be counted in another ledger than the repository's when it could pay", () => {
    expect(MODEL_KEYS).toContain(WORKERS_AI_TOKEN);
  });

  it("sizes a run at the most it could cost, before it sends anything", async () => {
    const one = await mostUsd([FIRST], 1);
    // Five replies of the longest length allowed, and the material on top.
    const replies = (5 * REVIEWER_LIMITS.maxOutputTokens * HOSTED_MODELS[FIRST]!.usdPerMillionOutputTokens) / 1e6;
    expect(one).toBeGreaterThan(replies);
    expect(one).toBeLessThan(2 * replies);
    expect(await mostUsd([FIRST], 3)).toBeCloseTo(3 * one, 9);
    expect(await mostUsd(MODELS, 1)).toBeCloseTo(one + (await mostUsd([SECOND], 1)), 9);
  });
});

describe("the script, started for real with no token", { timeout: 60_000 }, () => {
  function start(args: readonly string[]): Promise<{ code: number | null; output: string }> {
    const environment: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!/KEY|TOKEN|SECRET|APPROVAL|ACCOUNT|^VITEST|^EXECWARD/i.test(name)) environment[name] = value;
    }
    const ledger = newPath();
    writeFileSync(ledger, `${JSON.stringify({ about: "for a test", calls: [] })}\n`);
    const before = readFileSync(ledger, "utf8");
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, ["--import", "tsx", "scripts/hosted-reviewer.ts", ...args], { env: { ...environment, [LEDGER_VARIABLE]: ledger }, windowsHide: true });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.on("error", fail);
      child.on("close", (code) => {
        expect(readFileSync(ledger, "utf8")).toBe(before);
        done({ code, output });
      });
    });
  }

  it("a dry run prints the plan and asks for no token; a run without one says what is missing", async () => {
    const [plan, run] = await Promise.all([start(["--cap", "0.1", "--dry-run"]), start(["--cap", "0.1", "--out", newPath()])]);
    expect(plan.output).toMatch(/2 models, 5 rounds of 5 cases: 50 calls\. At most \$0\.0\d+, or about [\d,]+ Neurons\./);
    expect(plan.output).not.toContain(WORKERS_AI_TOKEN);
    expect(plan.code).toBe(0);
    expect(run.output).toContain(`Cannot start: ${WORKERS_AI_TOKEN} is not set`);
    expect(run.output).toContain("Nothing was sent.");
    expect(run.code).toBe(1);
  });
});
