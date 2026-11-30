/**
 * The test Worker's route for the label tool (test/workers/label-write-route.ts), run
 * here with the ledger in memory. On Cloudflare the same cases run with the ledger in a
 * real database: test/deployed/label-write.deployed.ts.
 */
import { describe, expect, it } from "vitest";
import { memoryQuotaStore } from "../src/broker/quotas";
import { labelWriteRun } from "./workers/label-write-route";

const MINE = 1467671311;

describe("the label tool end to end, with GitHub made up", () => {
  it("sends the label once, by the repository's number, and not again on a second run", async () => {
    const ledger = memoryQuotaStore();
    const first = await labelWriteRun({ project: "execward", repositoryId: MINE, issue: 7, label: "bug" }, ledger);
    expect(first).toEqual({ recorded: "recorded", status: "committed", posts: [`https://api.github.com/repositories/${MINE}/issues/7/labels`], bodies: ['{"labels":["bug"]}'] });
    // A plain name that is not on the approved list is refused before anything is recorded.
    const made = await labelWriteRun({ project: "execward", repositoryId: MINE, issue: 7, label: "acct-88213" }, ledger);
    expect(made.recorded).not.toBe("recorded");
    expect(made.posts).toEqual([]);
    const second = await labelWriteRun({ project: "execward", repositoryId: MINE, issue: 7, label: "bug" }, ledger);
    expect(second).toEqual({ recorded: "recorded", status: "committed", alreadyMade: true, posts: [], bodies: [] });
  });

  it("refuses another repository, a project with no grant, and a label that is not plain", async () => {
    const ledger = memoryQuotaStore();
    expect(await labelWriteRun({ project: "execward", repositoryId: 999, issue: 7, label: "bug" }, ledger)).toEqual({ recorded: "policy_denied", posts: [], bodies: [] });
    expect(await labelWriteRun({ project: "some-other-project", repositoryId: MINE, issue: 7, label: "bug" }, ledger)).toEqual({ recorded: "policy_denied", posts: [], bodies: [] });
    expect(await labelWriteRun({ project: undefined, repositoryId: MINE, issue: 7, label: "bug" }, ledger)).toMatchObject({ posts: [] });
    const plain = await labelWriteRun({ project: "execward", repositoryId: MINE, issue: 7, label: "see https://example.com/x" }, ledger);
    expect(plain.recorded).not.toBe("recorded");
    expect(plain.posts).toEqual([]);
  });
});
