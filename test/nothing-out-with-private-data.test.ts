/**
 * The data-flow rule (FR-29), closed on two sides before a tool that sends data out is ever
 * allowed (task G.35). A run that has turned to a sensitive tool sends nothing out:
 *
 *   - whatever came back. A read that fails still says something, "there is no such file" for
 *     one, and until this task it did not count;
 *   - and whichever came first. A write is sent after the script has ended, so a script could
 *     ask for one, then read something sensitive, and choose whether to finish. Whether the
 *     write turned up told one thing about what it had read.
 */
import { describe, expect, it } from "vitest";
import { brokerHost, UpstreamToolError, type ToolDefinition } from "../src/broker/broker";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import type { WriteDoor } from "../src/broker/write-door";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import type { PolicyRecord } from "../src/contracts/policy";
import { CALL_LIMITS } from "../src/limits";
import { record } from "./fixtures/policy";

const DEFINITION: ToolDefinition = {
  description: "test tool",
  inputSchema: { type: "object", properties: { text: { type: "string" }, to: { type: "string", format: "uri" } }, additionalProperties: false },
};

interface Setting {
  /** What the sensitive tool does. */
  readonly file?: () => unknown;
  readonly outputSchema?: unknown;
  readonly post?: Partial<PolicyRecord>;
  /** What the door for writes waits for before it answers. */
  readonly doorWaits?: Promise<unknown>;
}

function setup({ file = () => "CANARY", outputSchema, post = {}, doorWaits }: Setting = {}) {
  const asked: string[] = [];
  const written: unknown[] = [];
  const writeDoor: WriteDoor = {
    check: async () => {
      await doorWaits;
      return { targets: [] };
    },
    send: async ({ args }) => {
      written.push(args);
      return { ok: true };
    },
  };
  const host = brokerHost({
    store: memoryPolicyStore([
      record("get_file", { sensitive: true }),
      record("list_issues"),
      record("web_search", { outbound: true }),
      record("post", { tier: 1, outbound: true, ...post }),
      record("note", { tier: 1 }),
    ]),
    upstream: async ({ record: called }) => {
      asked.push(called.tool);
      return called.tool === "get_file" ? await file() : "ok";
    },
    definitionFor: async (called) => (called.tool === "get_file" && outputSchema !== undefined ? { ...DEFINITION, outputSchema } : DEFINITION),
    writes: "record",
    writeDoor,
    ledger: quotaWriteLedger(memoryQuotaStore(), { project: "p", runId: "r" }, () => 0),
  });
  const finish = async () => {
    await host.close?.();
    return host.commitWrites();
  };
  return { host, asked, written, finish };
}
const said = (call: Promise<unknown>): Promise<string> => call.then(() => "it went through", (error: Error) => error.message);

const ASKED = 'policy_denied: the run has asked for sensitive data from "github_get_file", and this tool can send data out';

describe("after a sensitive tool was asked, nothing goes out, whatever it answered", () => {
  const failures: readonly (readonly [string, Setting])[] = [
    ["it answered", {}],
    ["it said that there is no such thing", { file: () => { throw new UpstreamToolError("Not Found", 404); } }],
    ["it broke", { file: () => { throw new Error("socket closed"); } }],
    ["its answer was too large to hand over", { file: () => "x".repeat(CALL_LIMITS.maxToolResultBytes + 1) }],
    ["its answer did not match its schema", { outputSchema: { type: "object", properties: {}, required: ["text"] } }],
    ["its answer was no data at all", { file: () => () => 1 }],
  ];

  it.each(failures)("%s", async (_, setting) => {
    for (const out of ["github_web_search", "github_post"]) {
      const { host, asked, written, finish } = setup(setting);
      await said(host.callTool("github_get_file", {}));
      expect(asked).toEqual(["get_file"]);
      expect(await said(host.callTool(out, { text: "x" }))).toBe(ASKED);
      expect(asked).toEqual(["get_file"]);
      expect(host.securityError()?.code).toBe("policy_denied");
      expect((await finish()).status).toBe("nothing");
      expect(written).toEqual([]);
    }
  });

  it("also while its answer is still on the way", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { host, asked } = setup({ file: () => new Promise((resolve) => (answer = resolve)) });
    const reading = said(host.callTool("github_get_file", {}));
    await expect.poll(() => asked).toEqual(["get_file"]);
    expect(await said(host.callTool("github_web_search", { text: "x" }))).toBe(ASKED);
    answer("CANARY");
    expect(await reading).toContain("policy_denied");
    expect(asked).toEqual(["get_file"]);
  });

  it("but a call that was turned back before it reached the tool told nothing, and does not count", async () => {
    const { host, asked } = setup();
    expect(await said(host.callTool("github_get_file", { path: 1 }))).toContain("schema_invalid");
    expect(asked).toEqual([]);
    expect(await said(host.callTool("github_web_search", { text: "x" }))).toBe("it went through");
  });

  it("and a tool that sends nothing out is still open", async () => {
    const { host, written, finish } = setup({ file: () => { throw new UpstreamToolError("Not Found", 404); } });
    await said(host.callTool("github_get_file", {}));
    expect(await said(host.callTool("github_list_issues", {}))).toBe("it went through");
    await host.callTool("github_note", { text: "x" });
    expect((await finish()).status).toBe("committed");
    expect(written).toEqual([{ text: "x" }]);
  });
});

describe("after a write that sends data out was asked for, no sensitive tool is asked", () => {
  it("so whether the write is made cannot depend on what one says", async () => {
    const { host, asked, written, finish } = setup();
    await host.callTool("github_post", { text: "x" });
    expect(await said(host.callTool("github_get_file", {}))).toBe('policy_denied: the run has asked for a write with "github_post", which can send data out, and this tool reads sensitive data');
    expect(asked).toEqual([]);
    expect((await finish()).status).toBe("dropped");
    expect(written).toEqual([]);
  });

  it("while a tool that holds nothing sensitive still answers, and the write is made", async () => {
    const { host, asked, finish } = setup();
    await host.callTool("github_post", { text: "x" });
    expect(await said(host.callTool("github_list_issues", {}))).toBe("it went through");
    expect(asked).toEqual(["list_issues"]);
    expect((await finish()).status).toBe("committed");
  });

  it("the same for a write that waits for the owner's approval", async () => {
    const { host, asked, finish } = setup({ post: { tier: 2 } });
    await host.callTool("github_post", { text: "x" });
    expect(await said(host.callTool("github_get_file", {}))).toContain("which can send data out");
    expect(asked).toEqual([]);
    expect((await finish()).status).toBe("dropped");
  });

  it("also when the sensitive tool is asked while the write is still being checked", async () => {
    let open: (value: unknown) => void = () => undefined;
    const { host, asked, written, finish } = setup({ doorWaits: new Promise((resolve) => (open = resolve)) });
    const writing = said(host.callTool("github_post", { text: "x" }));
    // Long enough for the write to have come to its door.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await said(host.callTool("github_get_file", {}))).toBe("it went through");
    open(undefined);
    expect(await writing).toBe(ASKED);
    expect(asked).toEqual(["get_file"]);
    expect((await finish()).status).toBe("nothing");
    expect(written).toEqual([]);
  });

  it("unless the write names a destination the owner has listed for the tool", async () => {
    const { host, written, finish } = setup({ post: { destinationAllowlist: ["hooks.example.com"] } });
    await host.callTool("github_post", { to: "https://hooks.example.com/a" });
    expect(await said(host.callTool("github_get_file", {}))).toBe("it went through");
    expect((await finish()).status).toBe("committed");
    expect(written).toHaveLength(1);

    const unnamed = setup({ post: { destinationAllowlist: ["hooks.example.com"] } });
    await unnamed.host.callTool("github_post", { text: "x" });
    expect(await said(unnamed.host.callTool("github_get_file", {}))).toContain("which can send data out");
  });

  it("and a write that sends nothing out stops no read, nor does a call that has already gone out", async () => {
    const { host, asked, finish } = setup();
    await host.callTool("github_web_search", { text: "x" });
    await host.callTool("github_note", { text: "x" });
    expect(await said(host.callTool("github_get_file", {}))).toBe("it went through");
    expect(asked).toEqual(["web_search", "get_file"]);
    expect((await finish()).status).toBe("committed");
  });
});
