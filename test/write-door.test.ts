/**
 * The door for writes (src/broker/write-door.ts): conditions 1 and 3 of
 * docs/reviews/3.1.3-wiring-review.md. A write is sent by its own door and no other,
 * and only to what its project was given to write to. Made-up tools throughout:
 * ExecWard has no tool that writes.
 */
import { describe, expect, it } from "vitest";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore, pathOf } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { grantedDoor, type TargetsOf, type WriteDoor } from "../src/broker/write-door";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { GITHUB_API, githubEffect, githubRepositoryTarget, githubWriteSend, githubWriteTargets } from "../src/connectors/github";
import type { PolicyRecord } from "../src/contracts/policy";
import { record } from "./fixtures/policy";

const DEFINITION = { description: "t", inputSchema: { type: "object", additionalProperties: true } };
const ISSUE = record("create_issue", { tier: 1 });
const LABEL = record("add_label", { tier: 1 });
const MERGE = record("merge_pull_request", { tier: 2 });
const LIST = record("list_issues");
const MINE = "github:repository:11";
/** The made-up tools name a repository by its number in their arguments. */
const byNumber: TargetsOf = async ({ args }) => [`github:repository:${(args as { repo: number }).repo}`];
const ledger = () => quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0);
const planned = (from: PolicyRecord, index: number, repo: number): PlannedWrite => ({
  index,
  path: pathOf(from),
  server: from.server,
  tool: from.tool,
  tier: from.tier === 2 ? 2 : 1,
  definitionHash: from.definitionHash,
  argsJson: JSON.stringify({ repo }),
  policy: policyFingerprint(from),
});

describe("what a project may write to", () => {
  const call = (repo: unknown) => ({ record: ISSUE, args: { repo } });
  const door = (targets: readonly string[] | undefined, targetsOf: TargetsOf = byNumber) => grantedDoor(targets === undefined ? undefined : { targets }, async () => ({}), targetsOf);

  it("lets through a write whose every target is in the grant", async () => {
    expect(await door([MINE]).allowed(call(11))).toBeUndefined();
    expect(await door([MINE, "github:repository:12"], async () => [MINE, "github:repository:12"]).allowed(call(11))).toBeUndefined();
  });

  it("refuses a write with any target outside it, and does not repeat the target", async () => {
    const refused = await door([MINE]).allowed(call(987654));
    expect(refused).toMatchObject({ code: "policy_denied" });
    expect(JSON.stringify(refused)).not.toContain("987654");
    // One target inside and one outside is outside.
    expect(await door([MINE], async () => [MINE, "github:repository:12"]).allowed(call(11))).toMatchObject({ code: "policy_denied" });
  });

  it("refuses when the project has no grant, or a grant of nothing", async () => {
    expect(await door(undefined).allowed(call(11))).toMatchObject({ code: "policy_denied" });
    expect(await door([]).allowed(call(11))).toMatchObject({ code: "policy_denied" });
  });

  it("refuses when the connector cannot tell what the write would change, and never throws", async () => {
    const cannotTell: TargetsOf[] = [
      async () => undefined,
      async () => [],
      async () => [""],
      async () => [11] as unknown as string[],
      async () => MINE as unknown as string[],
      async () => Promise.reject(new Error("GitHub is down")),
      () => {
        throw new Error("broke");
      },
    ];
    for (const targetsOf of cannotTell) expect(await door([MINE], targetsOf).allowed(call(11))).toMatchObject({ code: "policy_denied" });
  });
});

describe("the broker sends a write through the door for writes and through nothing else", () => {
  function world(options: { readonly door?: WriteDoor | "none"; readonly records?: readonly PolicyRecord[]; readonly effectOf?: Parameters<typeof brokerHost>[0]["effectOf"] } = {}) {
    const read: string[] = [];
    const written: { tool: string; args: unknown }[] = [];
    const upstream: Upstream = async ({ record: called }) => (read.push(called.tool), { ok: true });
    const door = options.door ?? grantedDoor({ targets: [MINE] }, async ({ record: called, args }) => (written.push({ tool: called.tool, args }), { ok: true }), byNumber);
    const host = brokerHost({
      store: memoryPolicyStore(options.records ?? [LIST, ISSUE, MERGE]),
      upstream,
      definitionFor: async () => DEFINITION,
      writes: "record",
      ...(door === "none" ? {} : { writeDoor: door }),
      ...(options.effectOf ? { effectOf: options.effectOf } : {}),
      ledger: ledger(),
    });
    return { host, read, written };
  }

  it("reads by one door and writes by the other", async () => {
    const { host, read, written } = world();
    await host.callTool("github_list_issues", {});
    await host.callTool("github_create_issue", { repo: 11 });
    await host.close?.();
    expect(await host.commitWrites()).toMatchObject({ status: "committed" });
    expect(read).toEqual(["list_issues"]);
    expect(written).toEqual([{ tool: "create_issue", args: { repo: 11 } }]);
  });

  it("records nothing when there is no door: a write is refused as it always was, and the door for reads is not used", async () => {
    const { host, read } = world({ door: "none" });
    await expect(host.callTool("github_create_issue", { repo: 11 })).rejects.toThrow("policy_denied");
    expect(host.securityError()).toMatchObject({ code: "policy_denied" });
    expect(host.writes).toEqual([]);
    await host.close?.();
    expect((await host.commitWrites()).status).not.toBe("committed");
    expect(read).toEqual([]);
  });

  it("refuses a write outside the grant when it is recorded, and ends the run", async () => {
    const { host, written } = world();
    await expect(host.callTool("github_create_issue", { repo: 987654 })).rejects.toThrow("policy_denied");
    expect(host.securityError()).toMatchObject({ code: "policy_denied" });
    expect(host.denials.map((denial) => denial.reason).join(" ")).not.toContain("987654");
    expect(host.writes).toEqual([]);
    expect(written).toEqual([]);
  });

  it("refuses a write when the door itself breaks", async () => {
    const broken: WriteDoor = { send: async () => ({}), allowed: async () => Promise.reject(new Error("broke")) };
    const { host } = world({ door: broken });
    await expect(host.callTool("github_create_issue", { repo: 11 })).rejects.toThrow("policy_denied");
    expect(host.writes).toEqual([]);
  });

  it("does not call, as a read, a tool its connector does not say reads, whatever tier its record gives", async () => {
    for (const effectOf of [() => "write" as const, () => undefined]) {
      const { host, read, written } = world({ effectOf });
      await expect(host.callTool("github_list_issues", {})).rejects.toThrow("policy_denied");
      expect(host.securityError()).toMatchObject({ code: "policy_denied" });
      expect([...read, ...written]).toEqual([]);
    }
    const reads = world({ effectOf: (called) => (called.tool === "list_issues" ? "read" : "write") });
    expect(await reads.host.callTool("github_list_issues", {})).toMatchObject({ ok: true });
  });

  it("does not call, as a read, a tool whose record says tier 0 and that it writes code", async () => {
    const { host, read } = world({ records: [{ ...LIST, writesCode: true }] });
    await expect(host.callTool("github_list_issues", {})).rejects.toThrow("policy_denied");
    expect(read).toEqual([]);
  });
});

describe("the code that sends a set asks the door again, at the moment of sending", () => {
  const store = memoryPolicyStore([ISSUE, LABEL, MERGE]);
  function sender(allowed: (repo: number, asked: number) => boolean) {
    const sent: number[] = [];
    let asked = 0;
    const door: WriteDoor = {
      send: async ({ args }) => (sent.push((args as { repo: number }).repo), { ok: true }),
      allowed: async ({ args }) => (allowed((args as { repo: number }).repo, ++asked) ? undefined : { code: "policy_denied", message: "the write was refused: it would change something outside what this project may write to" }),
    };
    return { sent, deps: { store, door, definitionFor: async () => DEFINITION, ledger: ledger() } };
  }

  it("drops the whole set, before anything is sent or held, when any write is outside the grant", async () => {
    const { sent, deps } = sender((repo) => repo === 11);
    expect(await commitChangeSet([planned(ISSUE, 1, 11), planned(LABEL, 2, 12)], deps)).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("write 2 of 2") } });
    // A set that would be held for the owner is dropped too: the owner is not shown it.
    expect(await commitChangeSet([planned(MERGE, 1, 12)], deps)).toMatchObject({ status: "dropped" });
    expect(sent).toEqual([]);
  });

  it("stops at a write that was inside the grant when the set was checked and is outside it when it is sent", async () => {
    // Asked twice for each of two writes before sending (once each), then once more per write as it is sent.
    const { sent, deps } = sender((_repo, asked) => asked !== 4);
    const outcome = await commitChangeSet([planned(ISSUE, 1, 11), planned(LABEL, 2, 11)], deps);
    expect(outcome).toMatchObject({ status: "stopped", failedAt: 2, done: [{ index: 1 }], error: { code: "policy_denied" } });
    expect(sent).toEqual([11]);
  });

  it("checks an approved set the same way: an approval does not open the door", async () => {
    const held = sender(() => true);
    const waiting = await commitChangeSet([planned(MERGE, 1, 11)], held.deps);
    if (waiting.status !== "held") throw new Error("not held");
    const later = sender(() => false);
    expect(await commitChangeSet(waiting.writes, later.deps, { hash: waiting.hash })).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(later.sent).toEqual([]);
  });

  it("refuses when the door breaks, and does not throw", async () => {
    const door: WriteDoor = { send: async () => ({}), allowed: async () => Promise.reject(new Error("broke")) };
    expect(await commitChangeSet([planned(ISSUE, 1, 11)], { store, door, definitionFor: async () => DEFINITION, ledger: ledger() })).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
  });
});

describe("the GitHub connector's side of the door", () => {
  const TOKEN = "fake-token-for-tests";
  const connector = (reply: () => Response) => {
    const asked: { url: string; method: string }[] = [];
    return { asked, deps: { token: () => TOKEN, fetch: async (url: string, init: { method: "GET" }) => (asked.push({ url, method: init.method }), reply()) } };
  };

  it("says of every tool it has that it reads, and nothing of any other", () => {
    expect(githubEffect(record("list_issues"))).toBe("read");
    expect(githubEffect(record("get_file_contents"))).toBe("read");
    expect(githubEffect(record("create_issue"))).toBeUndefined();
    expect(githubEffect({ ...record("list_issues"), server: "gitlab" })).toBeUndefined();
  });

  it("names a repository by GitHub's own number for it, read from GitHub", async () => {
    const { asked, deps } = connector(() => Response.json({ id: 1467671311, full_name: "someone/renamed" }));
    expect(await githubRepositoryTarget(deps, "someone", "thing")).toBe("github:repository:1467671311");
    expect(asked).toEqual([{ url: `${GITHUB_API}/repos/someone/thing`, method: "GET" }]);
  });

  it("gives no name when GitHub gives no usable number, or the owner or name is not plain", async () => {
    for (const body of [{}, { id: "11" }, { id: 0 }, { id: -4 }, { id: 1.5 }, [{ id: 11 }], null]) {
      await expect(githubRepositoryTarget(connector(() => Response.json(body)).deps, "someone", "thing")).rejects.toThrow();
    }
    await expect(githubRepositoryTarget(connector(() => new Response("no", { status: 404 })).deps, "someone", "thing")).rejects.toThrow();
    const { asked, deps } = connector(() => Response.json({ id: 11 }));
    await expect(githubRepositoryTarget(deps, "some/one", "thing")).rejects.toThrow();
    await expect(githubRepositoryTarget(deps, "someone", undefined)).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it("has no tool that writes: it can tell the target of none and sends none", async () => {
    expect(await githubWriteTargets()({ record: ISSUE, args: { owner: "someone", repo: "thing" } })).toBeUndefined();
    await expect(githubWriteSend()({ record: ISSUE, args: {} })).rejects.toThrow("no tool that writes");
    // So production's door, whatever the grant, refuses every write today.
    const door = grantedDoor({ targets: ["github:repository:1467671311"] }, githubWriteSend(), githubWriteTargets());
    expect(await door.allowed({ record: ISSUE, args: { owner: "someone", repo: "thing" } })).toMatchObject({ code: "policy_denied" });
  });
});
