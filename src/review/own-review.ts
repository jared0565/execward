/**
 * The review of ExecWard's own code by a model from another family (task 4.2.9).
 *
 * The parts of `scripts/sandbox-review.ts` that decide what is sent and what a call
 * may cost, kept apart from the call so that they can be tested without one.
 *
 * Each of the first six reviews sent every file it covered, about $1.34 a call. The
 * design the project owner approved on 2026-11-30 (docs/decisions/review-levels.md)
 * is to send the change and the scanners' findings, and to try a small model first.
 */
import { VERIFICATION_MODELS } from "../verify/model-access";

/** US dollars for each million tokens. */
export interface ReviewPrice {
  readonly input: number;
  readonly output: number;
}

/** One finding as a review's reply holds it. Only these fields are read. */
export interface ReviewFinding {
  readonly id: string;
  readonly severity: string;
  readonly file: string;
  readonly title: string;
}

/**
 * The models a review may be sent to. A model with no price here cannot be used.
 * The two larger ones: the provider's price page on 2026-11-23. The small one is
 * priced where verification prices it, so the two cannot drift apart.
 */
export const REVIEW_PRICES: Readonly<Record<string, ReviewPrice>> = {
  "gpt-6.2-astra": { input: 8, output: 40 },
  "gpt-6.2-sol": { input: 2, output: 10 },
  ...Object.fromEntries(Object.entries(VERIFICATION_MODELS).map(([model, price]) => [model, { input: price.usdPerMillionInputTokens, output: price.usdPerMillionOutputTokens }])),
};

/** What a review of a change is sent: source the earlier reviews read, and the records that say what was meant. */
const SENT = [/^src\/.+\.ts$/, /^test\/workers\/.+\.ts$/, /^docs\/decisions\/[^/]+\.md$/, /^docs\/reviews\/[^/]+\.md$/];

/**
 * Of the paths a change touched, the ones a review is sent, in a fixed order.
 * Tests, lock files, workflows and everything else are left out, and so is a file
 * the change removed: there is nothing of it to read.
 */
export function changedFilesToSend(changed: readonly string[], exists: (path: string) => boolean): string[] {
  const paths = changed.map((path) => path.replaceAll("\\", "/")).filter((path) => SENT.some((pattern) => pattern.test(path)) && exists(path));
  return [...new Set(paths)].sort();
}

/** A scanner's open finding, as aramid's ledger lists it: state, id, rule, place, then the scanner's words. */
const FINDING_LINE = /^\[open\] [0-9a-f]{12,64} (\S+) ([^\s:]+):(\d+)(?: |$)/;

/**
 * The scanners' findings for the files in a change, as hints for the reviewer.
 *
 * Only the rule and the place are passed on. A scanner's own words are not: they
 * are written by a model or copied from the code, they can hold a secret the
 * scanner found, and they would reach the reviewer as text that could steer it.
 * A line that is not shaped like an open finding is dropped whole.
 */
export function hintsFor(lines: readonly string[], files: readonly string[]): string[] {
  const wanted = new Set(files);
  const hints = lines.flatMap((line) => {
    const found = FINDING_LINE.exec(line);
    if (!found) return [];
    const [, rule, file, at] = found;
    return rule !== undefined && file !== undefined && at !== undefined && wanted.has(file) ? [`${rule} at ${file}:${at}`] : [];
  });
  return [...new Set(hints)];
}

/** The most a reply may be, whatever the cap allows. */
const OUTPUT_CEILING = 24_000;

/** Below this a reply is cut off before it says anything useful. */
const OUTPUT_FLOOR = 4_000;

/**
 * Sizes a call before it is made, so that it cannot cost more than the cap.
 * Three characters a token is a high estimate for source code.
 */
export function sizeCall(characters: number, price: ReviewPrice, capUsd: number): { inputTokens: number; outputTokens: number; mostUsd: number } {
  const inputTokens = Math.ceil(characters / 3);
  // Counted in millionths of a dollar, so that a round cap gives a round answer.
  const room = Math.floor((capUsd * 1e6 - inputTokens * price.input) / price.output);
  if (room < OUTPUT_FLOOR) throw new Error(`Cannot start: the cap leaves room for only ${room} output tokens`);
  const outputTokens = Math.min(room, OUTPUT_CEILING);
  return { inputTokens, outputTokens, mostUsd: (inputTokens * price.input + outputTokens * price.output) / 1e6 };
}

/**
 * How the files about to be sent differ from those an earlier review was sent. Two
 * reviews can only be compared if they read the same files.
 */
export function fileListDifference(earlier: readonly string[], now: readonly string[]): { notSent: string[]; added: string[] } {
  return { notSent: earlier.filter((path) => !now.includes(path)), added: now.filter((path) => !earlier.includes(path)) };
}

/**
 * Sets one review's findings beside those of a review on file, file by file.
 *
 * A candidate finding in the same file is a place to look. It is not proof that the
 * two are the same finding: a person or a model still has to read both.
 */
export function compareFindings(
  onFile: readonly ReviewFinding[],
  candidate: readonly ReviewFinding[],
): { rows: { id: string; severity: string; file: string; title: string; sameFile: string[] }[]; elsewhere: string[]; found: number; missed: number } {
  // A reviewer may name several files in the one field, parted by ";" or ",". Any one in common counts.
  const named = (finding: ReviewFinding): string[] => finding.file.split(/[;,]/).map((path) => path.trim()).filter((path) => path !== "");
  const shares = (one: ReviewFinding, other: ReviewFinding): boolean => named(one).some((path) => named(other).includes(path));
  const rows = onFile.map((finding) => ({
    id: finding.id,
    severity: finding.severity,
    file: finding.file,
    title: finding.title,
    sameFile: candidate.filter((other) => shares(finding, other)).map((other) => other.id),
  }));
  const found = rows.filter((row) => row.sameFile.length > 0).length;
  return { rows, elsewhere: candidate.filter((other) => !onFile.some((finding) => shares(finding, other))).map((other) => other.id), found, missed: rows.length - found };
}
