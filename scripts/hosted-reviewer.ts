/**
 * Runs the reviewer's five known-answer cases on models hosted by Cloudflare, and keeps
 * the score (task 4.2.3). It can bill Cloudflare: ask the project owner first
 * (docs/governance/spend-log.md).
 *
 *   npx tsx scripts/hosted-reviewer.ts --cap 0.1 --dry-run
 *   npx tsx scripts/hosted-reviewer.ts --cap 0.1 --out docs/research/4.2.3-hosted-reviewer.json [--rounds 5] [--model <name>]
 *
 * --cap      US dollars. Required. A call that could pass it is not sent.
 * --out      Where the record goes. A file that is there is not written over.
 * --rounds   How many times each model is asked the five cases. 5 when not given.
 * --model    One of the models in HOSTED_MODELS. May be given more than once. All, when not given.
 * --dry-run  Prints the number of calls and the most they could cost, and sends nothing.
 *
 * Needs EXECWARD_WORKERS_AI_TOKEN, a token that may run hosted models, and
 * CLOUDFLARE_ACCOUNT_ID. Give both for the one command and leave neither set.
 *
 * Sends the made-up cases and the reviewer's instructions. Nothing else.
 */
import { outboundFetch } from "../src/net/outbound";
import { CLOUDFLARE_HOST, hostedReviewer } from "./hosted-models";

hostedReviewer(process.argv.slice(2), process.env, outboundFetch([CLOUDFLARE_HOST]), (line) => console.log(line)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
