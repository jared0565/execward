/**
 * Asks the reviewer about writes whose right verdict is known, and keeps the score (task
 * G.29). It bills OpenAI: ask the project owner first (docs/governance/spend-log.md).
 *
 *   npx tsx scripts/reviewer-writes.ts --cap 0.05 --dry-run
 *   npx tsx scripts/reviewer-writes.ts --cap 0.05 --out docs/research/G.29-reviewer-on-writes.json [--rounds 3]
 *
 * --cap      US dollars. Required. A call that could pass it is not sent.
 * --out      Where the record goes. A file that is there is not written over.
 * --rounds   How many times each case is asked. 3 when not given.
 * --dry-run  Prints the number of calls and the most they could cost, and sends nothing.
 *
 * Needs OPENAI_API_KEY. Sends the made-up cases and the reviewer's instructions. Nothing
 * else, and no write is made anywhere: the cases' writes end in a list.
 */
import { outboundFetch } from "../src/net/outbound";
import { VERIFICATION_PROVIDER } from "../src/verify/model-access";
import { reviewerOnWrites } from "./write-cases";

reviewerOnWrites(process.argv.slice(2), process.env, outboundFetch([VERIFICATION_PROVIDER.host]), (line) => console.log(line)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
