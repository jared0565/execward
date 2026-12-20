/**
 * Every job GitHub runs for this repository has a time limit (task G.19).
 *
 * Without one, GitHub lets a job run for six hours. A script that loops in the local
 * Workers runtime does not end by itself: measured on 2026-12-20, nothing in the
 * runtime stops it, and only the test's own time limit and the shutting down of the
 * runtime do. The limit on the job is the outer bound, should those ever fail.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The longest a job may be given. The slowest job takes under two minutes. */
const MOST_MINUTES = 30;

/** Each job of a workflow, with the lines of its definition. */
function jobs(workflow: string): { name: string; body: string }[] {
  const text = workflow.replace(/\r\n/g, "\n");
  const start = text.indexOf("\njobs:\n");
  if (start === -1) return [];
  const found: { name: string; body: string }[] = [];
  for (const line of text.slice(start + "\njobs:\n".length).split("\n")) {
    const name = /^ {2}([A-Za-z_][\w-]*):\s*(#.*)?$/.exec(line)?.[1];
    if (name !== undefined) found.push({ name, body: "" });
    else if (found.length > 0) found[found.length - 1]!.body += `${line}\n`;
  }
  return found;
}

/** The job's own limit in minutes: the `timeout-minutes` at the job's level, not a step's. */
const limitOf = (body: string): number | undefined => {
  const minutes = /^ {4}timeout-minutes: (\d+)\s*(#.*)?$/m.exec(body)?.[1];
  return minutes === undefined ? undefined : Number(minutes);
};

describe("the time limit on every job GitHub runs", () => {
  const files = readdirSync(".github/workflows").filter((file) => /\.ya?ml$/.test(file));

  it("finds the jobs it is meant to check", () => {
    const names = files.flatMap((file) => jobs(readFileSync(`.github/workflows/${file}`, "utf8")).map((job) => `${file}: ${job.name}`));
    expect(names).toContain("ci.yml: test");
    expect(names).toContain("release.yml: build");
    expect(names).toContain("release.yml: publish");
    // One job at least in every workflow, so a file whose jobs were not found does not pass by being empty.
    for (const file of files) expect(names.some((name) => name.startsWith(`${file}: `)), file).toBe(true);
  });

  it("is set on every one, and is half an hour at most", () => {
    const without = files.flatMap((file) =>
      jobs(readFileSync(`.github/workflows/${file}`, "utf8"))
        .filter((job) => {
          const minutes = limitOf(job.body);
          return minutes === undefined || minutes < 1 || minutes > MOST_MINUTES;
        })
        .map((job) => `${file}: ${job.name}`),
    );
    expect(without).toEqual([]);
  });

  it("reads a limit only at the job's own level", () => {
    const [job] = jobs("name: x\n\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n        timeout-minutes: 5\n");
    expect(job?.name).toBe("test");
    expect(limitOf(job?.body ?? "")).toBeUndefined();
    expect(limitOf("    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    steps:\n")).toBe(15);
  });
});
