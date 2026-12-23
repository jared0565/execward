/**
 * Models hosted by Cloudflare, for verification (task 4.2.5, docs/decisions/review-levels.md).
 *
 * Verification speaks one request format, OpenAI's Responses. Cloudflare offers that for
 * some of its models, and chat completions for all of them, so this file changes one into
 * the other on the way out and back. `scripts/hosted-models.ts` measures models with the
 * same code.
 *
 * The Worker reaches them by a binding, not by an address: there is no key to hold, and no
 * token that could do anything else in the account. This is the only file that may call it
 * (a test checks). It asks for nothing to stand between it and the model: a service there
 * could keep what it is sent (docs/research/4.2.2-cloudflare-hosted-models.md).
 */
import { textWithin, VERIFICATION_LIMITS, VerificationFailed, type HostedDoor } from "./model-access";

/** What a hosted model is sent. */
export interface ChatInputs {
  readonly messages: readonly { readonly role: "system" | "user"; readonly content: string }[];
  /** The one name for this that all the measured models' pages list. Left out, some stop at 256. */
  readonly max_tokens: number;
}

/**
 * The part of the platform's `AI` binding that is used. With `returnRawResponse` it gives
 * the reply as it came, so that its size can be bounded and its error code read.
 */
export interface AiBinding {
  run(model: string, inputs: ChatInputs, options: { readonly returnRawResponse: true; readonly signal: AbortSignal }): Promise<Response>;
}

/** Verification's request, as a chat. */
export function asChat(body: string): { readonly model: string; readonly inputs: ChatInputs } {
  const asked = JSON.parse(body) as { model: string; instructions: string; input: string; max_output_tokens: number };
  return {
    model: asked.model,
    inputs: {
      messages: [
        { role: "system", content: asked.instructions },
        { role: "user", content: asked.input },
      ],
      max_tokens: asked.max_output_tokens,
    },
  };
}

/** What a chat completion said. */
export interface Completion {
  /** Why the model stopped writing, in its host's word. */
  readonly finish: string;
  readonly text: string;
  /** How much reasoning came beside the answer. Its text is not read as an answer. */
  readonly reasoningChars: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Reads a chat completion, or says why it is not one. */
export function readCompletion(raw: string): Completion | string {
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

/** A completion in the shape verification reads. One that stopped early is not a completed reply. */
export function asReply(read: Completion): Response {
  return Response.json({
    status: read.finish === "stop" ? "completed" : `cut off: ${read.finish}`,
    output: [{ type: "message", content: [{ type: "output_text", text: read.text }] }],
    usage: { input_tokens: read.inputTokens, output_tokens: read.outputTokens },
  });
}

/** Cloudflare's own code for "You have used up your daily free allocation". It comes with status 429, as "no room just now" does. */
const ALLOWANCE_SPENT = 3036;

/** Whether an error says that the free allowance is spent. Known by its code, never by its words. */
function allowanceIsSpent(status: number, raw: string | undefined): boolean {
  if (status !== 429 || raw === undefined) return false;
  try {
    const body = JSON.parse(raw) as { internalCode?: unknown; errors?: { code?: unknown }[] } | null;
    return body?.internalCode === ALLOWANCE_SPENT || (Array.isArray(body?.errors) && body.errors[0]?.code === ALLOWANCE_SPENT);
  } catch {
    return false;
  }
}

/** Verification's way to the hosted models: a request in verification's own format, and the reply in it. */
export function hostedModels(ai: AiBinding): HostedDoor {
  return async (body, signal) => {
    const { model, inputs } = asChat(body);
    const ask = async (): Promise<Response> => {
      const response = await ai.run(model, inputs, { returnRawResponse: true, signal });
      const raw = await textWithin(response, VERIFICATION_LIMITS.maxReplyBytes);
      if (!response.ok) {
        // Cloudflare's own words are not passed on: only the status, and what its code means.
        if (allowanceIsSpent(response.status, raw)) throw new VerificationFailed("the free allowance for hosted models is spent", "allowance_spent");
        throw new VerificationFailed(`the hosted model answered ${response.status}`);
      }
      const read = raw === undefined ? "the reply is larger than verification reads" : readCompletion(raw);
      if (typeof read === "string") throw new VerificationFailed(`the hosted model gave no answer: ${read}`);
      return asReply(read);
    };
    // A binding that took no notice of the signal would hold a run open.
    const givenUp = new Promise<never>((_resolve, reject) => {
      const giveUp = (): void => reject(new VerificationFailed("the hosted model took too long to answer"));
      if (signal.aborted) giveUp();
      else signal.addEventListener("abort", giveUp, { once: true });
    });
    return Promise.race([ask(), givenUp]);
  };
}
