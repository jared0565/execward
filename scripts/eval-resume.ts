/**
 * What an evaluation that is carried on with --resume finds in its results file: the runs
 * already made, and what they cost (task G.24).
 *
 * The cost decides two things: how much of the cap is left, and what the run is entered
 * at in the ledger of model spend. So a result that does not say what it cost is not
 * passed over. Until this file it was added up as it stood: the total was then not a
 * number, the run was not entered in the ledger, and no cap stopped it.
 */
import { readFileSync } from "node:fs";
import type { ReportRow } from "../src/eval/report";

export interface EarlierRuns {
  readonly rows: readonly ReportRow[];
  readonly spentUsd: number;
  /** Lines that are not whole, from a write that was cut off. What those runs cost is not known, and is not in `spentUsd`. */
  readonly unreadable: number;
}

/** Reads a results file, or throws when a result in it has no cost that can be counted. */
export function earlierRuns(path: string): EarlierRuns {
  const rows: ReportRow[] = [];
  let spentUsd = 0;
  let unreadable = 0;
  readFileSync(path, "utf8").split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      unreadable += 1;
      return;
    }
    const cost = (row as { costUsd?: unknown } | null)?.costUsd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
      throw new Error(
        `Cannot resume: line ${index + 1} of ${path} does not say what the run cost (\`costUsd\` is not an amount of 0 or more), ` +
          "so what is left of the cap is not known. Nothing was sent. Correct the line, or start again with a new file.",
      );
    }
    rows.push(row as ReportRow);
    spentUsd += cost;
  });
  return { rows, spentUsd, unreadable };
}
