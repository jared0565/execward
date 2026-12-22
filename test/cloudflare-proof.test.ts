/**
 * When a run of the sandbox tests on Cloudflare is due (task G.18).
 *
 * A run proves the sandbox's isolation and limits, and Cloudflare bills it. Whether one
 * is due is worked out from the record of the last proof and what changed since, so
 * that nobody has to remember. Being due starts nothing: the project owner is asked.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SANDBOX_PATHS,
  STALE_AFTER_DAYS,
  lastPassed,
  lastPassedWhole,
  proofRecordProblems,
  report,
  requiredReport,
  resolvedVersions,
  whatIsDue,
  whatIsRequired,
  type ProofRecord,
} from "../scripts/cloudflare-proof";

const PROOF = { at: "2026-11-30T14:42:56Z", commit: "a616aad", scope: "whole", result: "passed", sandboxes: null, approval: "none" } as const;
const RECORD: ProofRecord = { proofs: [PROOF], owed: [] };
const SAME = { wrangler: "4.173.0", workerd: "1.20261208.1", miniflare: "5.20261208.0" };
const TEN_DAYS_ON = new Date("2026-12-10T14:42:56Z");

const due = (over: Partial<Parameters<typeof whatIsDue>[0]> = {}) => whatIsDue({ record: RECORD, changed: [], before: SAME, now: SAME, at: TEN_DAYS_ON, ...over });

describe("whether a run on Cloudflare is due", () => {
  it("is not, when nothing that bears on the sandbox has changed since the last proof", () => {
    expect(due({ changed: ["README.md", "src/console/page.ts", "docs/governance/spend-log.md", "test/console.test.ts"] })).toMatchObject({ due: false, reasons: [] });
  });

  it.each([
    ["the sandbox", "src/executor/dynamic-worker.ts"],
    ["the sandbox", "src/executor/sandbox-modules.ts"],
    ["the executor's interface", "src/executor.ts"],
    ["the globals the sandbox keeps", "src/contracts/sandbox-api.ts"],
    ["the sandbox's limits", "src/limits.ts"],
    ["the compatibility date", "src/worker/bindings.ts"],
    ["the production configuration", "wrangler.jsonc"],
    ["how production builds the sandbox", "src/mcp/production.ts"],
    ["the test Worker", "test/workers/harness.ts"],
    ["the test Worker", "test/workers/wrangler.deployed.jsonc"],
    ["the tests that run on Cloudflare", "test/deployed/sandbox.deployed.ts"],
  ])("is, when %s changed (%s)", (what, file) => {
    expect(due({ changed: ["README.md", file] })).toMatchObject({ due: true, reasons: [`${what} changed: ${file}`] });
  });

  it("is not misled by a path that only starts like one on the list", () => {
    expect(due({ changed: ["src/executor.test-notes.md", "src/limits.ts.bak", "docs/src/executor/notes.md", "test/workers-notes.md"] }).due).toBe(false);
  });

  it("reads a path written the Windows way", () => {
    expect(due({ changed: ["src\\executor\\outcome.ts"] }).reasons).toEqual(["the sandbox changed: src/executor/outcome.ts"]);
  });

  it("names every file of a kind, up to five, and says how many more there are", () => {
    const files = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `test/workers/${name}.ts`);
    expect(due({ changed: files }).reasons).toEqual(["the test Worker changed: test/workers/a.ts, test/workers/b.ts, test/workers/c.ts, test/workers/d.ts, test/workers/e.ts and 2 more"]);
  });

  it("is, when the runtime's version changed, whatever the files say", () => {
    const result = due({ before: { wrangler: "4.166.0", workerd: "1.20261119.1", miniflare: "5.20261119.0-beta" } });
    expect(result.due).toBe(true);
    expect(result.reasons).toEqual(["wrangler went from 4.166.0 to 4.173.0", "workerd went from 1.20261119.1 to 1.20261208.1", "miniflare went from 5.20261119.0-beta to 5.20261208.0"]);
  });

  it("is, when a version cannot be read on either side", () => {
    expect(due({ before: { wrangler: "4.173.0" }, now: { wrangler: "4.173.0", workerd: "1.20261208.1" } }).reasons).toEqual(["workerd went from an unknown version to 1.20261208.1"]);
  });

  it("is, when nothing has ever been proven", () => {
    expect(whatIsDue({ record: { proofs: [], owed: [] }, changed: [], before: {}, now: SAME, at: TEN_DAYS_ON })).toMatchObject({
      due: true,
      reasons: ["no run on Cloudflare is on record"],
      ageDays: null,
    });
  });
});

describe("a proof that has gone stale", () => {
  const LATER = new Date("2026-12-31T14:42:56Z"); // 31 days on.

  it("goes stale after 30 days", () => {
    expect(STALE_AFTER_DAYS).toBe(30);
  });

  it("makes a run due once the product's code changes, whatever the change touches", () => {
    expect(due({ at: LATER, changed: ["src/console/page.ts"] })).toMatchObject({
      due: true,
      ageDays: 31,
      reasons: ["the last proof is 31 days old, and the product's code has changed since: src/console/page.ts"],
    });
  });

  it("does not, while only records and tests have changed", () => {
    expect(due({ at: LATER, changed: ["README.md", "docs/decisions/x.md", "test/console.test.ts", "scripts/x.ts"] })).toMatchObject({ due: false, ageDays: 31 });
  });

  it("does not, on the 30th day", () => {
    expect(due({ at: new Date("2026-12-30T14:42:56Z"), changed: ["src/console/page.ts"] })).toMatchObject({ due: false, ageDays: 30 });
  });
});

describe("at a fixed point: a phase's exit, the first real client data, a version tag", () => {
  const required = (over: Partial<Parameters<typeof whatIsRequired>[0]> = {}) => whatIsRequired({ record: RECORD, changed: [], before: SAME, now: SAME, ...over });

  it("nothing stands in the way when the whole suite passed on the code as it stands and no run is owed", () => {
    expect(required({ changed: ["README.md", "docs/decisions/x.md", "test/console.test.ts", "scripts/x.ts"] })).toEqual([]);
  });

  it("any change to the product's code since stands in the way, not only one that bears on the sandbox", () => {
    expect(required({ changed: ["README.md", "src/console/page.ts"] })).toEqual(["the code has changed since the whole suite last passed on Cloudflare (2026-11-30, at a616aad): src/console/page.ts"]);
  });

  it("so does a change to the database's migrations, the configuration, the test Worker or the tests that run there", () => {
    for (const file of ["migrations/0009_more.sql", "wrangler.jsonc", "test/workers/harness.ts", "test/deployed/backup.deployed.ts"]) {
      expect(required({ changed: [file] }), file).toEqual([`the code has changed since the whole suite last passed on Cloudflare (2026-11-30, at a616aad): ${file}`]);
    }
  });

  it("so does a change of the runtime's version", () => {
    expect(required({ before: { ...SAME, wrangler: "4.166.0" } })).toEqual(["wrangler went from 4.166.0 to 4.173.0"]);
  });

  it("so does every run that is owed", () => {
    const record: ProofRecord = { proofs: [PROOF], owed: [{ since: "2026-12-20", why: "pull request 173 changed the wrangler version", answer: "Defer", words: "Wait" }] };
    expect(required({ record })).toEqual(["a run is owed since 2026-12-20 (Defer): pull request 173 changed the wrangler version"]);
  });

  it("is counted from the last run of the whole suite: a later run of the sandbox part does not stand in for it", () => {
    const record: ProofRecord = { proofs: [PROOF, { ...PROOF, at: "2026-12-22T10:00:00Z", commit: "bbbbbbb", scope: "sandbox", sandboxes: 58 }], owed: [] };
    expect(lastPassedWhole(record)?.commit).toBe("a616aad");
    expect(required({ record, changed: ["src/console/page.ts"] })[0]).toContain("(2026-11-30, at a616aad)");
  });

  it("says so when the whole suite has never passed", () => {
    const record: ProofRecord = { proofs: [{ ...PROOF, scope: "sandbox" }], owed: [] };
    expect(required({ record })).toEqual(["the whole suite has not passed on Cloudflare, by the record"]);
  });

  it("is said in words, with what to ask for", () => {
    expect(requiredReport([], RECORD)).toEqual(["Nothing stands in the way: the whole suite passed on Cloudflare on 2026-11-30, the code is as it was then, and no run is owed."]);
    expect(requiredReport(["wrangler went from 4.166.0 to 4.173.0"], RECORD)).toEqual([
      "NOT ready for a phase's exit, the first real client data or a version tag:",
      "  - wrangler went from 4.166.0 to 4.173.0",
      "The whole suite must pass on Cloudflare first, about 100 sandboxes. Ask the project owner: Run or Hold. Bypass and Defer are not offered here: see CLAUDE.md.",
    ]);
  });
});

describe("the last proof", () => {
  it("is the newest run that passed, of either size", () => {
    const record: ProofRecord = {
      proofs: [
        PROOF,
        { ...PROOF, at: "2026-12-22T10:00:00Z", commit: "bbbbbbb", scope: "sandbox", sandboxes: 58, approval: "2026-12-22 Run (Recommended)" },
        { ...PROOF, at: "2026-12-23T10:00:00Z", commit: "ccccccc", result: "failed" },
      ],
      owed: [],
    };
    expect(lastPassed(record)?.commit).toBe("bbbbbbb");
  });

  it("is nothing when no run has passed", () => {
    expect(lastPassed({ proofs: [{ ...PROOF, result: "failed" }], owed: [] })).toBeUndefined();
  });
});

describe("what is said", () => {
  it("says a run is not due, and what the last proof was", () => {
    expect(report(due({ changed: ["README.md"] }))).toEqual([
      "Last proof on Cloudflare: 2026-11-30, the whole suite, passed, on the code at a616aad. 10 days ago.",
      "No run is due: nothing that bears on the sandbox has changed since.",
    ]);
  });

  it("says why a run is due, what it would be, and that being due starts nothing", () => {
    const record: ProofRecord = {
      proofs: [{ ...PROOF, commitInferred: true }],
      owed: [{ since: "2026-12-20", why: "pull request 173 changed the wrangler version", answer: "Defer", words: "Wait for the kill switch (Recommended)" }],
    };
    expect(report(whatIsDue({ record, changed: ["src/executor/outcome.ts"], before: { ...SAME, wrangler: "4.166.0" }, now: SAME, at: TEN_DAYS_ON }))).toEqual([
      "Last proof on Cloudflare: 2026-11-30, the whole suite, passed, on the code at a616aad (inferred, not recorded at the time). 10 days ago.",
      "A run on Cloudflare is DUE: the sandbox part, about 31 sandboxes.",
      "  - the sandbox changed: src/executor/outcome.ts",
      "  - wrangler went from 4.166.0 to 4.173.0",
      "Already owed, by the owner's answer:",
      '  - since 2026-12-20, Defer ("Wait for the kill switch (Recommended)"): pull request 173 changed the wrangler version',
      "Due does not mean approved. Ask the project owner, offering Run, Bypass, Defer and Hold: see CLAUDE.md.",
    ]);
  });

  it("lists what is owed even when nothing new is due", () => {
    const record: ProofRecord = { proofs: [PROOF], owed: [{ since: "2026-12-20", why: "a change", answer: "Hold", words: "Hold" }] };
    expect(report(whatIsDue({ record, changed: [], before: SAME, now: SAME, at: TEN_DAYS_ON }))).toEqual([
      "Last proof on Cloudflare: 2026-11-30, the whole suite, passed, on the code at a616aad. 10 days ago.",
      "No run is due: nothing that bears on the sandbox has changed since.",
      "Already owed, by the owner's answer:",
      '  - since 2026-12-20, Hold ("Hold"): a change',
    ]);
  });

  it("says so when nothing has ever been proven", () => {
    expect(report(whatIsDue({ record: { proofs: [], owed: [] }, changed: [], before: {}, now: SAME, at: TEN_DAYS_ON }))[0]).toBe("Last proof on Cloudflare: none on record.");
  });
});

describe("the versions a lock file resolves", () => {
  it("reads the three packages that are the runtime", () => {
    const lock = JSON.stringify({ packages: { "node_modules/wrangler": { version: "4.173.0" }, "node_modules/workerd": { version: "1.20261208.1" }, "node_modules/miniflare": { version: "5.20261208.0" }, "node_modules/zod": { version: "4.0.0" } } });
    expect(resolvedVersions(lock)).toEqual(SAME);
  });

  it("leaves out a package the lock file does not have, and gives nothing for a file that is not one", () => {
    expect(resolvedVersions(JSON.stringify({ packages: { "node_modules/wrangler": { version: "4.173.0" } } }))).toEqual({ wrangler: "4.173.0" });
    expect(resolvedVersions("not a lock file")).toEqual({});
  });
});

describe("the list of what bears on the sandbox", () => {
  /** Every file the executor loads, followed through its relative imports. */
  function loadedBy(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [entry];
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      if (seen.has(file)) continue;
      seen.add(file);
      for (const match of readFileSync(file, "utf8").matchAll(/(?:import|export)\s[^;]*?from\s+["'](\.[^"'$]+)["']/g)) {
        const base = posix.join(posix.dirname(file), match[1] ?? "");
        const found = [`${base}.ts`, `${base}/index.ts`, base].find((path) => existsSync(path) && statSync(path).isFile());
        if (found === undefined) throw new Error(`${file} imports ${match[1]}, which was not found`);
        if (found.endsWith(".ts")) queue.push(found);
      }
    }
    return [...seen].sort();
  }
  const covered = (file: string): boolean => SANDBOX_PATHS.some(({ path }) => (path.endsWith("/") ? file.startsWith(path) : file === path));

  it("covers every file the sandbox executor loads", () => {
    const loaded = loadedBy("src/executor/dynamic-worker.ts");
    // If this fails, the executor has started to load a file the rule does not know of: add it to SANDBOX_PATHS.
    expect(loaded.filter((file) => !covered(file))).toEqual([]);
    expect(loaded).toContain("src/contracts/sandbox-api.ts");
    expect(loaded.length).toBeGreaterThanOrEqual(7);
  });

  it("names only paths that exist", () => {
    expect(SANDBOX_PATHS.filter(({ path }) => !existsSync(path)).map(({ path }) => path)).toEqual([]);
  });
});

describe("the record of proofs in the repository", () => {
  const record = JSON.parse(readFileSync("docs/governance/cloudflare-proofs.json", "utf8")) as ProofRecord;

  it("is well formed", () => {
    expect(proofRecordProblems(record)).toEqual([]);
  });

  it("holds a proof that passed", () => {
    expect(lastPassed(record)).toBeDefined();
  });
});

describe("a record that is not well formed", () => {
  it.each([
    ["a time that is not one", { proofs: [{ ...PROOF, at: "last month" }], owed: [] }, 'proof 1: "at" is not a time'],
    ["a commit that is not one", { proofs: [{ ...PROOF, commit: "the latest" }], owed: [] }, 'proof 1: "commit" is not a commit id'],
    ["an unknown size", { proofs: [{ ...PROOF, scope: "half" }], owed: [] }, 'proof 1: "scope" must be whole or sandbox'],
    ["an unknown result", { proofs: [{ ...PROOF, result: "mostly" }], owed: [] }, 'proof 1: "result" must be passed or failed'],
    ["no word on who approved it", { proofs: [{ ...PROOF, approval: "" }], owed: [] }, 'proof 1: "approval" is empty'],
    ["proofs out of order", { proofs: [{ ...PROOF, at: "2026-12-02T00:00:00Z" }, PROOF], owed: [] }, "proof 2 is older than the one before it"],
    ["an owed run with an answer that leaves nothing owed", { proofs: [PROOF], owed: [{ since: "2026-12-20", why: "x", answer: "Bypass", words: "Bypass" }] }, 'owed 1: "answer" must be Defer or Hold'],
    ["an owed run that does not say why", { proofs: [PROOF], owed: [{ since: "2026-12-20", why: "", answer: "Defer", words: "Defer" }] }, 'owed 1: "why" is empty'],
  ])("%s", (_name, record, problem) => {
    expect(proofRecordProblems(record as unknown as ProofRecord)).toContain(problem);
  });
});

describe("the written rule", () => {
  const section = (file: string): string => {
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    const start = text.indexOf("## When to run the sandbox tests on Cloudflare");
    if (start === -1) throw new Error(`${file} has no such section`);
    const next = text.indexOf("\n## ", start + 1);
    return text.slice(start, next === -1 ? undefined : next).trimEnd();
  };

  it("reads the same for every agent", () => {
    expect(section("AGENTS.md")).toBe(section("CLAUDE.md"));
  });

  /** The rule as one line, so a phrase is found wherever the lines happen to break. */
  const unwrapped = (): string => section("CLAUDE.md").replace(/\s+/g, " ");

  it("names every path on the list, so the words and the check cannot drift apart", () => {
    const rule = unwrapped();
    expect(SANDBOX_PATHS.filter(({ path }) => !rule.includes(`\`${path}\``)).map(({ path }) => path)).toEqual([]);
  });

  it("names the four answers, the three points with no way round, and the commands", () => {
    const rule = unwrapped();
    for (const words of ["**Run**", "**Bypass**", "**Defer**", "**Hold**", "a phase's exit", "first real client data", "version tag", "npm run cloudflare:due", "npm run test:deployed:sandbox", "EXECWARD_PAID_RUN_APPROVAL", "docs/governance/cloudflare-proofs.json", `${STALE_AFTER_DAYS} days`]) {
      expect(rule, words).toContain(words);
    }
  });

  it("no longer names the workflow that was removed", () => {
    expect(unwrapped()).not.toContain("workflow");
  });
});
