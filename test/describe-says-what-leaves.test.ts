/**
 * What a script is told about the data-flow rule (FR-29, tasks G.35 and 3.1.3). The rule
 * ends a run that asks a sensitive tool for something and sends data out, so once a tool that
 * sends data out can be called, `describe` says which tools the rule is about. Until then
 * there is nothing to keep, and `describe` answers as it always has.
 */
import { describe, expect, it } from "vitest";
import { brokerHost, type BrokerHost } from "../src/broker/broker";
import { memoryPolicyStore, pathOf, type PolicyStore } from "../src/broker/policy-store";
import { WRITES_GUIDANCE } from "../src/code-tool/description";
import { githubPinsAndPolicy } from "../src/connectors/github";
import { githubWritePinsAndPolicy } from "../src/connectors/github-writes";
import type { DataClass, PolicyRecord } from "../src/contracts/policy";
import { record } from "./fixtures/policy";

const FILE = record("get_file", { sensitive: true });
const ISSUES = record("list_issues");
const POST = record("post", { tier: 1, outbound: true });

interface Setting {
  readonly recording?: boolean;
  readonly maxDataClass?: DataClass | Promise<DataClass>;
  readonly store?: PolicyStore;
}

function host(records: readonly PolicyRecord[], { recording = true, maxDataClass, store = memoryPolicyStore(records) }: Setting = {}): BrokerHost {
  return brokerHost({
    store,
    upstream: async () => "ok",
    definitionFor: async () => ({ description: "test tool", inputSchema: { type: "object" } }),
    ...(maxDataClass === undefined ? {} : { maxDataClass }),
    ...(recording ? { writes: "record" as const, writeDoor: { check: async () => ({ targets: [] }), send: async () => ({ ok: true }) } } : {}),
  });
}
const plain = (from: PolicyRecord) => ({ path: pathOf(from), server: from.server, tool: from.tool, tier: from.tier, dataClass: from.dataClass });

describe("what describe says of the data-flow rule", () => {
  it("names the sensitive tools and the ones that send data out, once one of those can be called", async () => {
    const broker = host([FILE, ISSUES, POST]);
    expect(await broker.describe("github_get_file")).toEqual({ ...plain(FILE), sensitive: true });
    expect(await broker.describe("github_post")).toEqual({ ...plain(POST), sendsDataOut: true });
    expect(await broker.describe("github_list_issues")).toEqual(plain(ISSUES));
  });

  it("also for a tool that only reads and sends data out, and for one that is both", async () => {
    const search = record("web_search", { outbound: true, sensitive: true });
    const broker = host([FILE, search], { recording: false });
    expect(await broker.describe("github_get_file")).toEqual({ ...plain(FILE), sensitive: true });
    expect(await broker.describe("github_web_search")).toEqual({ ...plain(search), sensitive: true, sendsDataOut: true });
  });

  it("says nothing new of any tool that production has today", async () => {
    const records = (await githubPinsAndPolicy()).records;
    expect(records.filter((one) => one.sensitive).length).toBeGreaterThan(0);
    for (const recording of [true, false]) {
      const broker = host(records, { recording });
      for (const one of records) expect(await broker.describe(pathOf(one))).toEqual(plain(one));
    }
  });

  it("and does of the same tools once the label tool is listed", async () => {
    const reads = (await githubPinsAndPolicy()).records;
    const writes = (await githubWritePinsAndPolicy()).records;
    const broker = host([...reads, ...writes]);
    const answers = await Promise.all([...reads, ...writes].map(async (one) => (await broker.describe(pathOf(one))) as { sensitive?: true; sendsDataOut?: true }));
    expect(answers.filter((one) => one.sensitive).length).toBe(reads.filter((one) => one.sensitive).length);
    expect(answers.filter((one) => one.sendsDataOut).length).toBe(writes.length);
  });

  it("says nothing new while this run could not call the tool that sends data out", async () => {
    const cannot: readonly (readonly [string, PolicyRecord, Setting])[] = [
      ["the project may not write", POST, { recording: false }],
      ["it is for direct calls only", record("post", { tier: 1, outbound: true, callerRule: "direct" }), {}],
      ["its data is above what the project allows", record("post", { tier: 1, outbound: true, dataClass: "client_personal" }), { maxDataClass: "internal" }],
    ];
    for (const [why, out, setting] of cannot) {
      expect(await host([FILE, out], setting).describe("github_get_file"), why).toEqual(plain(FILE));
    }
  });

  it("answers without it when the list cannot be read, and asks for the list once in a run", async () => {
    const good = memoryPolicyStore([FILE, ISSUES, POST]);
    let asked = 0;
    const counted = (fails: boolean): PolicyStore => ({ get: good.get, list: async () => ((asked += 1), fails ? Promise.reject(new Error("down")) : good.list()) });
    const broken = host([], { store: counted(true) });
    expect(await broken.describe("github_get_file")).toEqual(plain(FILE));
    expect(broken.securityError()).toBeUndefined();
    asked = 0;
    const broker = host([], { store: counted(false) });
    await broker.describe("github_get_file");
    await broker.describe("github_post");
    expect(await broker.describe("github_get_file")).toEqual({ ...plain(FILE), sensitive: true });
    expect(asked).toBe(1);
  });

  it("leaves a name that is not there a plain mistake, also when the project's data class cannot be read", async () => {
    const unread = Promise.reject<DataClass>(new Error("down"));
    unread.catch(() => undefined);
    const broker = host([FILE, POST, record("hidden", { callerRule: "direct" })], { maxDataClass: unread });
    for (const name of ["github_nothing", "github_hidden"]) await expect(broker.describe(name)).rejects.toThrow("is available to scripts");
    expect(broker.securityError()).toBeUndefined();
    await expect(broker.describe("github_get_file")).rejects.toThrow("policy_denied");
  });

  it("is what a client is pointed to", () => {
    expect(WRITES_GUIDANCE).toContain("`describe` marks a tool that holds sensitive data (`sensitive: true`)");
    expect(WRITES_GUIDANCE).toContain("`sendsDataOut: true`");
  });
});
