/**
 * The GitHub connector's door for writes and its first tool that writes,
 * `add_issue_label` (src/connectors/github-writes.ts). GitHub is faked: nothing
 * here reaches the Internet, and the credential is a made-up one.
 */
import { describe, expect, it } from "vitest";
import { brokerHost } from "../src/broker/broker";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { grantedDoor } from "../src/broker/write-door";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { GITHUB_API, githubPinsAndPolicy, githubUpstream } from "../src/connectors/github";
import { ADD_ISSUE_LABEL, APPROVED_LABELS, GITHUB_WRITE_TOOL_DEFINITIONS, githubAllPins, githubToolEffect, githubWritePinsAndPolicy, githubWriteSend, githubWriteTargets } from "../src/connectors/github-writes";
import { policyRecordSchema, type PolicyRecord } from "../src/contracts/policy";
import { registry } from "../src/registry/registry";

const TOKEN = "fake-installation-token-for-tests";
const MINE = "github:repository:1467671311";
const ARGS = { owner: "someone", repo: "thing", issue_number: 7, label: "help wanted" };

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly body?: string;
  readonly headers: Record<string, string>;
}

/** A made-up GitHub: it says which repository a name is, and answers a write with `status`. */
function github(options: { readonly repositoryId?: unknown; readonly status?: number; readonly reply?: string; readonly down?: boolean } = {}) {
  const sent: Sent[] = [];
  const deps = {
    token: () => TOKEN,
    fetch: async (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; redirect: "manual"; body?: string }) => {
      sent.push({ url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) });
      if (options.down) throw new Error(`connect failed with ${TOKEN}`);
      if (init.method === "GET") return Response.json({ id: options.repositoryId ?? 1467671311, full_name: "someone/thing" });
      return new Response(options.reply ?? '[{"name":"help wanted","description":"words another person wrote"}]', { status: options.status ?? 200 });
    },
  };
  return { sent, deps, writes: () => sent.filter((request) => request.method !== "GET") };
}

const label = async (): Promise<PolicyRecord> => {
  const found = (await githubWritePinsAndPolicy()).records.find((record) => record.tool === ADD_ISSUE_LABEL);
  if (!found) throw new Error("no record");
  return found;
};

describe("the first tool that writes: its definition and policy", () => {
  it("takes an owner, a repository, an issue number and one of the approved labels, and nothing else", () => {
    const definition = GITHUB_WRITE_TOOL_DEFINITIONS.find((found) => found.tool === ADD_ISSUE_LABEL);
    expect(definition?.inputSchema).toMatchObject({ required: ["owner", "repo", "issue_number", "label"], additionalProperties: false });
    // The label is a choice from a list, with no pattern a script could write a name to fit.
    const label = (definition?.inputSchema as { properties: { label: Record<string, unknown> } }).properties.label;
    expect(label.enum).toEqual([...APPROVED_LABELS]);
    expect(label.pattern).toBeUndefined();
    expect(APPROVED_LABELS).toEqual(["accessibility", "bug", "documentation", "duplicate", "enhancement", "good first issue", "help wanted", "invalid", "question", "wontfix"]);
  });

  it("is a tier-1 write, from scripts only, that says how it is undone and is limited in a day", async () => {
    const record = await label();
    expect(policyRecordSchema.safeParse(record).success).toBe(true);
    expect(record).toMatchObject({ server: "github", tool: "add_issue_label", tier: 1, callerRule: "script", writesCode: false, quotas: { callsPerRun: 5, callsPerDay: 5 } });
    expect(record.compensation).toContain("Remove the label");
    // A label's name is seen by others, so the call counts as sending data out, with no destination approved.
    expect(record).toMatchObject({ outbound: true, destinationAllowlist: [] });
  });

  it("is pinned with the tools that read, and is in no list of tools that read", async () => {
    const pins = await githubAllPins();
    expect(pins.map((pin) => pin.path)).toContain("github_add_issue_label");
    expect(pins.length).toBe((await githubPinsAndPolicy()).pins.length + 1);
    expect((await githubPinsAndPolicy()).records.map((record) => record.tool)).not.toContain(ADD_ISSUE_LABEL);
  });

  it("is said by the connector to write, whatever a policy record says", async () => {
    const record = await label();
    expect(githubToolEffect(record)).toBe("write");
    expect(githubToolEffect({ ...record, tier: 0 })).toBe("write");
    expect(githubToolEffect({ ...record, tool: "list_issues" })).toBe("read");
    expect(githubToolEffect({ ...record, tool: "delete_repository" })).toBeUndefined();
    expect(githubToolEffect({ ...record, server: "gitlab" })).toBeUndefined();
  });
});

describe("what the label tool would change", () => {
  it("is the repository, by GitHub's own number for it, asked of GitHub with a GET", async () => {
    const { sent, deps } = github();
    expect(await githubWriteTargets(deps)({ record: await label(), args: ARGS })).toEqual([MINE]);
    expect(sent.map((request) => `${request.method} ${request.url}`)).toEqual([`GET ${GITHUB_API}/repos/someone/thing`]);
  });

  it("is not known for any other tool, or another server, and GitHub is not asked", async () => {
    const { sent, deps } = github();
    const record = await label();
    expect(await githubWriteTargets(deps)({ record: { ...record, tool: "create_issue" }, args: ARGS })).toBeUndefined();
    expect(await githubWriteTargets(deps)({ record: { ...record, server: "gitlab" }, args: ARGS })).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("cannot be told when the owner or name is missing or not plain", async () => {
    const { deps } = github();
    const record = await label();
    for (const args of [{}, { owner: "someone" }, { owner: "some/one", repo: "thing" }, { owner: "someone", repo: ".." }, null, "someone/thing"]) {
      await expect(githubWriteTargets(deps)({ record, args })).rejects.toThrow();
    }
  });
});

describe("sending the label", () => {
  it("is one POST of one label, to the repository by its number and never by the name in the arguments", async () => {
    const { sent, deps } = github();
    const answer = await githubWriteSend(deps)({ record: await label(), args: ARGS, targets: [MINE] });
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ method: "POST", url: `${GITHUB_API}/repositories/1467671311/issues/7/labels`, body: '{"labels":["help wanted"]}' });
    expect(sent[0]?.url).not.toContain("someone");
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    // Nothing of GitHub's reply comes back: it holds words other people wrote.
    expect(answer).toEqual({ added: "help wanted", issue: 7, status: 200 });
    expect(JSON.stringify(answer)).not.toContain("another person");
  });

  it("sends nothing unless it is handed exactly one repository, by number", async () => {
    const record = await label();
    for (const targets of [[], [MINE, "github:repository:12"], ["github:repository:someone/thing"], ["github:repository:0"], ["github:repository:12/../13"], ["gitlab:repository:12"], [""]]) {
      const { sent, deps } = github();
      await expect(githubWriteSend(deps)({ record, args: ARGS, targets })).rejects.toThrow("does not name one repository");
      expect(sent).toEqual([]);
    }
  });

  it("sends nothing for arguments that are not an issue number and an approved label, though the broker checked them first", async () => {
    const record = await label();
    for (const args of [{ ...ARGS, issue_number: "7/../8" }, { ...ARGS, issue_number: 0 }, { ...ARGS, issue_number: 1.5 }, { ...ARGS, label: "needs-triage" }, { ...ARGS, label: "Bug" }, { ...ARGS, label: "invoice 4471 unpaid" }, { ...ARGS, label: "toString" }, { ...ARGS, label: ["bug"] }, { ...ARGS, label: undefined }, null]) {
      const { sent, deps } = github();
      await expect(githubWriteSend(deps)({ record, args, targets: [MINE] })).rejects.toThrow();
      expect(sent).toEqual([]);
    }
  });

  it("sends nothing for any other tool or server", async () => {
    const record = await label();
    const { sent, deps } = github();
    await expect(githubWriteSend(deps)({ record: { ...record, tool: "create_issue" }, args: ARGS, targets: [MINE] })).rejects.toThrow("no tool that writes");
    await expect(githubWriteSend(deps)({ record: { ...record, server: "gitlab" }, args: ARGS, targets: [MINE] })).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("reports a refusal by its status and repeats nothing GitHub said, nor the credential", async () => {
    const record = await label();
    for (const status of [403, 404, 422, 500]) {
      const { deps } = github({ status, reply: `{"message":"words from GitHub with ${TOKEN}"}` });
      const failure = await githubWriteSend(deps)({ record, args: ARGS, targets: [MINE] }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ status, message: `GitHub answered ${status}` });
    }
    const redirected = github({ status: 307 });
    await expect(githubWriteSend(redirected.deps)({ record, args: ARGS, targets: [MINE] })).rejects.toThrow("redirect");
    const down = github({ down: true });
    const failure = await githubWriteSend(down.deps)({ record, args: ARGS, targets: [MINE] }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String((failure as Error).message)).toBe("GitHub could not be reached");
  });

  it("sends nothing with no credential", async () => {
    const { sent, deps } = github();
    await expect(githubWriteSend({ ...deps, token: () => undefined })({ record: await label(), args: ARGS, targets: [MINE] })).rejects.toThrow("no credential");
    expect(sent).toEqual([]);
  });
});

describe("the label tool through the broker, with its door and a project's grant", () => {
  async function world(options: { readonly grant?: readonly string[]; readonly repositoryId?: number } = {}) {
    const api = github(options.repositoryId === undefined ? {} : { repositoryId: options.repositoryId });
    const { pins, records } = await githubWritePinsAndPolicy();
    const reads = await githubPinsAndPolicy();
    const all = [...reads.pins, ...pins];
    const pinned = registry({ pins: all, current: async (path) => all.find((pin) => pin.path === path)?.definition });
    const quotas = memoryQuotaStore();
    const host = () =>
      brokerHost({
        store: memoryPolicyStore([...reads.records, ...records]),
        upstream: githubUpstream(api.deps),
        effectOf: githubToolEffect,
        definitionFor: (record) => pinned.definitionFor(record),
        writes: "record",
        writeDoor: grantedDoor({ targets: options.grant ?? [MINE] }, githubWriteSend(api.deps), githubWriteTargets(api.deps)),
        ledger: quotaWriteLedger(quotas, { project: "execward", runId: "run-1" }, () => 0),
        quotas: { store: quotas, project: "execward", now: () => 0 },
      });
    return { api, host };
  }

  it("records the label during the run, sends it once the script has ended, and does not send it again", async () => {
    const { api, host } = await world();
    const run = host();
    expect(await run.callTool("github_add_issue_label", ARGS)).toMatchObject({ dryRun: true, change: 1 });
    expect(api.writes()).toEqual([]);
    expect(run.writes).toMatchObject([{ path: "github_add_issue_label", tier: 1, targets: [MINE] }]);
    await run.close?.();
    expect(await run.commitWrites()).toMatchObject({ status: "committed", done: [{ index: 1 }] });
    expect(api.writes().map((request) => request.url)).toEqual([`${GITHUB_API}/repositories/1467671311/issues/7/labels`]);
    // A second run of the same script: the ledger knows the write was made.
    const again = host();
    await again.callTool("github_add_issue_label", ARGS);
    await again.close?.();
    expect(await again.commitWrites()).toMatchObject({ status: "committed", done: [{ index: 1, alreadyMade: true }] });
    expect(api.writes().length).toBe(1);
  });

  it("refuses the label, when it is recorded, for a repository the project was not given", async () => {
    const { api, host } = await world({ repositoryId: 999 });
    const run = host();
    await expect(run.callTool("github_add_issue_label", ARGS)).rejects.toThrow("policy_denied");
    expect(run.securityError()).toMatchObject({ code: "policy_denied" });
    expect(api.writes()).toEqual([]);
  });

  it("refuses arguments the definition does not allow, as the script's own mistake", async () => {
    const { api, host } = await world();
    const run = host();
    await expect(run.callTool("github_add_issue_label", { ...ARGS, label: "please read https://example.com" })).rejects.toThrow("schema_invalid");
    // A short plain name the owner did not approve: it could carry a figure or an identifier.
    await expect(run.callTool("github_add_issue_label", { ...ARGS, label: "acct-88213" })).rejects.toThrow("schema_invalid");
    await expect(run.callTool("github_add_issue_label", { ...ARGS, body: "more" })).rejects.toThrow("schema_invalid");
    expect(run.writes).toEqual([]);
    expect(api.sent).toEqual([]);
  });

  it("cannot be called as a read, even with a record that says tier 0", async () => {
    const api = github();
    const { pins, records } = await githubWritePinsAndPolicy();
    const pinned = registry({ pins, current: async (path) => pins.find((pin) => pin.path === path)?.definition });
    const wrong = records.map((record) => ({ ...record, tier: 0 as const }));
    const run = brokerHost({ store: memoryPolicyStore(wrong), upstream: githubUpstream(api.deps), effectOf: githubToolEffect, definitionFor: (record) => pinned.definitionFor(record) });
    await expect(run.callTool("github_add_issue_label", ARGS)).rejects.toThrow("policy_denied");
    expect(api.sent).toEqual([]);
  });
});
