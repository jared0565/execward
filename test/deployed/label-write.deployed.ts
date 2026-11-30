/**
 * The first tool that writes, end to end on Cloudflare (task 3.1.3): the label
 * tool through the broker, the door for writes and the write ledger in a real
 * database. GitHub is made up inside the test Worker; nothing is written
 * anywhere real. See sandbox.deployed.ts for where the address and the secret
 * come from.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function setting(name: string, file: string): string {
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv.trim();
  const path = join(homedir(), ".execward", file);
  if (!existsSync(path)) throw new Error(`set ${name}, or create ${path}`);
  return readFileSync(path, "utf8").trim();
}

const URL_BASE = setting("EXECWARD_TEST_URL", "test-worker-url");
const SECRET = setting("EXECWARD_TEST_SECRET", "test-worker-secret");

interface Reply {
  readonly recorded: string;
  readonly status?: string;
  readonly alreadyMade?: boolean;
  readonly posts: readonly string[];
  readonly bodies: readonly string[];
}

async function run(body: unknown): Promise<Reply> {
  const response = await fetch(`${URL_BASE}/label-write`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`the test Worker answered ${response.status}`);
  return (await response.json()) as Reply;
}

const MINE = 1467671311;
// The label is one of the approved ones. The issue number is this run's own: the ledger
// remembers a write for days, and a write is the project, the tool and its exact arguments.
const LABEL = "help wanted";
const ISSUE = 1_000 + (Date.now() % 90_000_000);

describe("the label tool on Cloudflare, with GitHub made up (task 3.1.3)", () => {
  it("records the label, sends it once to the repository by its number, and does not send it again", async () => {
    const first = await run({ project: "execward", repositoryId: MINE, issue: ISSUE, label: LABEL });
    expect(first).toMatchObject({ recorded: "recorded", status: "committed" });
    expect(first.alreadyMade).toBeUndefined();
    expect(first.posts).toEqual([`https://api.github.com/repositories/${MINE}/issues/${ISSUE}/labels`]);
    expect(first.bodies).toEqual([JSON.stringify({ labels: [LABEL] })]);
    // Another run, another request to the Worker: only the database remembers.
    const second = await run({ project: "execward", repositoryId: MINE, issue: ISSUE, label: LABEL });
    expect(second).toMatchObject({ recorded: "recorded", status: "committed", alreadyMade: true });
    expect(second.posts).toEqual([]);
  });

  it("sends the same label for another issue: it is a different write", async () => {
    const other = await run({ project: "execward", repositoryId: MINE, issue: ISSUE + 1, label: LABEL });
    expect(other).toMatchObject({ status: "committed" });
    expect(other.posts.length).toBe(1);
  });

  it("refuses the label for a repository the project was not given, and sends nothing", async () => {
    const reply = await run({ project: "execward", repositoryId: 999, issue: ISSUE + 2, label: LABEL });
    expect(reply).toMatchObject({ recorded: "policy_denied", posts: [] });
  });

  it("refuses it in a project that has no grant, and sends nothing", async () => {
    const reply = await run({ project: "some-other-project", repositoryId: MINE, issue: ISSUE + 3, label: LABEL });
    expect(reply).toMatchObject({ recorded: "policy_denied", posts: [] });
  });

  it("refuses a label that is not on the approved list, however plain, and sends nothing", async () => {
    for (const label of ["see https://example.com/x", "acct-88213", "Bug"]) {
      const reply = await run({ project: "execward", repositoryId: MINE, issue: ISSUE + 4, label });
      expect(reply.recorded, label).not.toBe("recorded");
      expect(reply.posts).toEqual([]);
    }
  });
});
