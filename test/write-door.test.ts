/**
 * The door for writes (src/broker/write-door.ts): conditions 1 and 3 of
 * docs/reviews/3.1.3-wiring-review.md, and what the review of the door itself found
 * (docs/reviews/3.1.3-write-door-review.md). A write is sent by its own door and no
 * other, and only to what its project was given to write to. Made-up tools
 * throughout: ExecWard has no tool that writes.
 */
import { describe, expect, it } from "vitest";
import { brokerHost, type Upstream } from "../src/broker/broker";
import { changeSetHash, policyFingerprint, type PlannedWrite } from "../src/broker/change-set";
import { commitChangeSet } from "../src/broker/commit";
import { memoryPolicyStore, pathOf } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { grantedDoor, MAX_WRITE_TARGETS, sameTargets, type TargetsOf, type WriteDoor } from "../src/broker/write-door";
import { quotaWriteLedger, writeKey } from "../src/broker/write-ledger";
import { GITHUB_API, githubEffect, githubRepositoryTarget, githubUpstream } from "../src/connectors/github";
import type { PolicyRecord } from "../src/contracts/policy";
import { record } from "./fixtures/policy";

const DEFINITION = { description: "t", inputSchema: { type: "object", additionalProperties: true } };
const ISSUE = record("create_issue", { tier: 1 });
const LABEL = record("add_label", { tier: 1 });
const MERGE = record("merge_pull_request", { tier: 2 });
const LIST = record("list_issues");
const MINE = "github:repository:11";
const OTHER = "github:repository:12";
const REFUSED = { refused: { code: "policy_denied" } };
const repoOf = (args: unknown): number => (args as { repo: number }).repo;
/** The made-up tools name a repository by its number in their arguments. */
const byNumber: TargetsOf = async ({ args }) => [`github:repository:${repoOf(args)}`];
const ledger = (quotas = memoryQuotaStore()) => quotaWriteLedger(quotas, { project: "demo", runId: "run-1" }, () => 0);
const planned = (from: PolicyRecord, index: number, repo: number, targets: readonly string[] = [`github:repository:${repo}`]): PlannedWrite => ({
  index,
  path: pathOf(from),
  server: from.server,
  tool: from.tool,
  tier: from.tier === 2 ? 2 : 1,
  definitionHash: from.definitionHash,
  argsJson: JSON.stringify({ repo }),
  policy: policyFingerprint(from),
  targets,
});

describe("what a project may write to", () => {
  const call = (repo: unknown) => ({ record: ISSUE, args: { repo } });
  const door = (targets: readonly string[] | undefined, targetsOf: TargetsOf = byNumber) => grantedDoor(targets === undefined ? undefined : { targets }, async () => ({}), targetsOf);

  it("gives back the targets of a write whose every target is in the grant, sorted and once each", async () => {
    expect(await door([MINE]).check(call(11))).toEqual({ targets: [MINE] });
    expect(await door([MINE, OTHER], async () => [OTHER, MINE, OTHER]).check(call(11))).toEqual({ targets: [MINE, OTHER] });
    expect(sameTargets([MINE, OTHER], [MINE, OTHER])).toBe(true);
    expect(sameTargets([MINE], [OTHER])).toBe(false);
    expect(sameTargets([MINE], [MINE, OTHER])).toBe(false);
  });

  it("refuses a write with any target outside it, and does not repeat the target", async () => {
    const refused = await door([MINE]).check(call(987654));
    expect(refused).toMatchObject(REFUSED);
    expect(JSON.stringify(refused)).not.toContain("987654");
    // One target inside and one outside is outside.
    expect(await door([MINE], async () => [MINE, OTHER]).check(call(11))).toMatchObject(REFUSED);
  });

  it("refuses when the project has no grant, or a grant of nothing", async () => {
    expect(await door(undefined).check(call(11))).toMatchObject(REFUSED);
    expect(await door([]).check(call(11))).toMatchObject(REFUSED);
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
    for (const targetsOf of cannotTell) expect(await door([MINE], targetsOf).check(call(11))).toMatchObject(REFUSED);
  });

  it("refuses a list with a place in it that holds nothing, or with too many places (finding F1 of the door's review)", async () => {
    // A list of the right length and nothing in it: `every` would have passed it.
    expect(await door([MINE], async () => new Array<string>(3)).check(call(11))).toMatchObject(REFUSED);
    // eslint-disable-next-line no-sparse-arrays -- the hole is the point of the test
    expect(await door([MINE], async () => [MINE, , MINE] as string[]).check(call(11))).toMatchObject(REFUSED);
    expect(await door([MINE], async () => new Array<string>(MAX_WRITE_TARGETS).fill(MINE)).check(call(11))).toEqual({ targets: [MINE] });
    expect(await door([MINE], async () => new Array<string>(MAX_WRITE_TARGETS + 1).fill(MINE)).check(call(11))).toMatchObject(REFUSED);
  });
});

describe("the broker sends a write through the door for writes and through nothing else", () => {
  function world(options: { readonly door?: WriteDoor | "none"; readonly records?: readonly PolicyRecord[]; readonly effectOf?: Parameters<typeof brokerHost>[0]["effectOf"] } = {}) {
    const read: string[] = [];
    const written: { tool: string; args: unknown; targets: readonly string[] }[] = [];
    const upstream: Upstream = async ({ record: called }) => (read.push(called.tool), { ok: true });
    const door = options.door ?? grantedDoor({ targets: [MINE] }, async ({ record: called, args, targets }) => (written.push({ tool: called.tool, args, targets }), { ok: true }), byNumber);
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

  it("reads by one door and writes by the other, and keeps with each write what it would change", async () => {
    const { host, read, written } = world();
    await host.callTool("github_list_issues", {});
    await host.callTool("github_create_issue", { repo: 11 });
    expect(host.writes).toMatchObject([{ index: 1, targets: [MINE] }]);
    await host.close?.();
    expect(await host.commitWrites()).toMatchObject({ status: "committed" });
    expect(read).toEqual(["list_issues"]);
    // The door is handed the targets that were kept, to send to.
    expect(written).toEqual([{ tool: "create_issue", args: { repo: 11 }, targets: [MINE] }]);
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
    const broken: WriteDoor = { send: async () => ({}), check: async () => Promise.reject(new Error("broke")) };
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
  /** A door that says where each call points now, and whether the project may write there. */
  function sender(pointsAt: (repo: number, asked: number) => string | "refuse" = (repo) => `github:repository:${repo}`) {
    const sent: { repo: number; targets: readonly string[] }[] = [];
    let asked = 0;
    const door: WriteDoor = {
      send: async ({ args, targets }) => (sent.push({ repo: repoOf(args), targets }), { ok: true }),
      async check({ args }) {
        const target = pointsAt(repoOf(args), ++asked);
        return target === "refuse" ? { refused: { code: "policy_denied", message: "the write was refused: it would change something outside what this project may write to" } } : { targets: [target] };
      },
    };
    return { sent, asked: () => asked, deps: { store, door, definitionFor: async () => DEFINITION, ledger: ledger() } };
  }

  it("drops the whole set, before anything is sent or held, when any write is outside the grant", async () => {
    const { sent, deps } = sender((repo) => (repo === 11 ? MINE : "refuse"));
    expect(await commitChangeSet([planned(ISSUE, 1, 11), planned(LABEL, 2, 12)], deps)).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("write 2 of 2") } });
    // A set that would be held for the owner is dropped too: the owner is not shown it.
    expect(await commitChangeSet([planned(MERGE, 1, 12)], deps)).toMatchObject({ status: "dropped" });
    expect(sent).toEqual([]);
  });

  it("stops at a write that was inside the grant when the set was checked and is outside it when it is sent", async () => {
    // Asked once for each of two writes before sending, then once more per write as it is sent.
    const { sent, deps } = sender((repo, asked) => (asked === 4 ? "refuse" : `github:repository:${repo}`));
    const outcome = await commitChangeSet([planned(ISSUE, 1, 11), planned(LABEL, 2, 11)], deps);
    expect(outcome).toMatchObject({ status: "stopped", failedAt: 2, done: [{ index: 1 }], error: { code: "policy_denied" } });
    expect(sent).toEqual([{ repo: 11, targets: [MINE] }]);
  });

  it("checks an approved set the same way: an approval does not open the door", async () => {
    const held = sender();
    const waiting = await commitChangeSet([planned(MERGE, 1, 11)], held.deps);
    if (waiting.status !== "held") throw new Error("not held");
    const later = sender(() => "refuse");
    expect(await commitChangeSet(waiting.writes, later.deps, { hash: waiting.hash })).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
    expect(later.sent).toEqual([]);
  });

  it("refuses when the door breaks, and does not throw", async () => {
    const door: WriteDoor = { send: async () => ({}), check: async () => Promise.reject(new Error("broke")) };
    expect(await commitChangeSet([planned(ISSUE, 1, 11)], { store, door, definitionFor: async () => DEFINITION, ledger: ledger() })).toMatchObject({ status: "dropped", error: { code: "policy_denied" } });
  });

  describe("a write is tied to what it would change (finding F2 of the door's review)", () => {
    it("does not send the same arguments somewhere else, even somewhere the project may also write", async () => {
      // Recorded when the name pointed at one repository; by the time it is sent it points at another, also granted.
      const held = sender();
      const waiting = await commitChangeSet([planned(MERGE, 1, 11)], held.deps);
      if (waiting.status !== "held") throw new Error("not held");
      const later = sender(() => OTHER);
      expect(await commitChangeSet(waiting.writes, later.deps, { hash: waiting.hash })).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("when it was recorded") } });
      expect(later.sent).toEqual([]);
    });

    it("refuses a write kept with no targets where the door finds some, or with targets that are not names", async () => {
      const { sent, deps } = sender();
      expect(await commitChangeSet([planned(ISSUE, 1, 11, [])], deps)).toMatchObject({ status: "dropped" });
      expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: [11] as unknown as string[] }], deps)).toMatchObject({ status: "dropped" });
      expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: MINE as unknown as string[] }], deps)).toMatchObject({ status: "dropped" });
      // A list with an empty place, an empty name, or more places than a write may have.
      expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: new Array<string>(1) }], deps)).toMatchObject({ status: "dropped", error: { message: expect.stringContaining("was not kept with it") } });
      expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: [""] }], deps)).toMatchObject({ status: "dropped", error: { message: expect.stringContaining("was not kept with it") } });
      expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: new Array<string>(MAX_WRITE_TARGETS + 1).fill(MINE) }], deps)).toMatchObject({ status: "dropped", error: { message: expect.stringContaining("was not kept with it") } });
      // Every place is looked at, the second as well as the first (task G.25).
      for (const second of ["", 11 as unknown as string]) {
        expect(await commitChangeSet([{ ...planned(ISSUE, 1, 11), targets: [MINE, second, MINE] }], deps)).toMatchObject({ status: "dropped", error: { message: expect.stringContaining("was not kept with it") } });
      }
      expect(sent).toEqual([]);
    });

    it("sends a write that has as many targets as a write may have, and no more (task G.25)", async () => {
      const most = Array.from({ length: MAX_WRITE_TARGETS }, (_, n) => `acme/repo-${n + 1}`);
      const sent: unknown[] = [];
      const door: WriteDoor = { send: async (call) => (sent.push(call.args), {}), check: async () => ({ targets: most }) };
      const outcome = await commitChangeSet([planned(ISSUE, 1, 11, most)], { store, door, definitionFor: async () => DEFINITION, ledger: ledger() });
      expect(outcome).toMatchObject({ status: "committed" });
      expect(sent).toHaveLength(1);
    });

    it("makes the targets part of what the owner approves and of what counts as the same write", async () => {
      const here = planned(MERGE, 1, 11, [MINE]);
      const there = planned(MERGE, 1, 11, [OTHER]);
      expect(await changeSetHash([here])).not.toBe(await changeSetHash([there]));
      expect(await writeKey("demo", here)).not.toBe(await writeKey("demo", there));
      // A write with no targets hashes as it did before there were any.
      const bare: PlannedWrite = { index: here.index, path: here.path, server: here.server, tool: here.tool, tier: here.tier, definitionHash: here.definitionHash, argsJson: here.argsJson, policy: here.policy };
      expect(await changeSetHash([bare])).toBe(await changeSetHash([{ ...bare, targets: [] }]));
      expect(await writeKey("demo", bare)).toBe(await writeKey("demo", { ...bare, targets: [] }));
    });
  });

  it("settles whether it is the approved set before the door is asked anything (finding F4)", async () => {
    const { sent, asked, deps } = sender();
    expect(await commitChangeSet([planned(MERGE, 1, 11)], deps, { hash: "f".repeat(64) })).toMatchObject({ status: "dropped", error: { message: expect.stringContaining("not the change set that was approved") } });
    expect(asked()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("reads the tool's record again just before sending, and sends nothing if it was taken away meanwhile (finding F3)", async () => {
    let revoked = false;
    const live = { get: async (path: string) => (revoked ? undefined : store.get(path)) };
    const quotas = memoryQuotaStore();
    const real = ledger(quotas);
    // The record is taken away while the ledger is being asked: after every earlier check has passed.
    const slow = { ...real, begin: async (write: PlannedWrite) => ((revoked = true), real.begin(write)) };
    const first = sender();
    const outcome = await commitChangeSet([planned(ISSUE, 1, 11)], { ...first.deps, store: live, ledger: slow });
    expect(outcome).toMatchObject({ status: "dropped", error: { code: "policy_denied", message: expect.stringContaining("write 1 of 1 was not made") } });
    expect(first.sent).toEqual([]);
    // The ledger was told it was not sent, so once the record is back the write is made, not held back as "maybe made".
    revoked = false;
    const second = sender();
    expect(await commitChangeSet([planned(ISSUE, 1, 11)], { ...second.deps, store: live, ledger: ledger(quotas) })).toMatchObject({ status: "committed" });
    expect(second.sent).toEqual([{ repo: 11, targets: [MINE] }]);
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

  // The connector's tools that write, and its door for them, are in test/github-writes.test.ts.

  it("hands over a file's contents only under a record that marks the tool sensitive, and asks GitHub nothing otherwise (finding F5)", async () => {
    const file = () => Response.json({ type: "file", path: "a.txt", sha: "s", size: 2, encoding: "base64", content: "aGk=" });
    const args = { owner: "someone", repo: "thing", path: "a.txt" };
    const marked = connector(file);
    expect(await githubUpstream(marked.deps)({ record: record("get_file_contents", { sensitive: true, dataClass: "confidential" }), args })).toMatchObject({ content: "hi" });
    const unmarked = connector(file);
    await expect(githubUpstream(unmarked.deps)({ record: record("get_file_contents", { sensitive: false }), args })).rejects.toThrow("not marked sensitive");
    expect(unmarked.asked).toEqual([]);
  });
});
