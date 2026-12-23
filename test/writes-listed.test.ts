/**
 * Condition 5 of docs/reviews/3.1.3-wiring-review.md: the `code` tool is announced as
 * read-only, and described with no word about writes, only while no tool that writes is
 * on the list. What a client is told follows the policy table.
 */
import { describe, expect, it } from "vitest";
import { CODE_TOOL_DESCRIPTION, WRITES_GUIDANCE } from "../src/code-tool/description";
import { githubPinsAndPolicy } from "../src/connectors/github";
import { githubWritePinsAndPolicy } from "../src/connectors/github-writes";
import type { CodeToolOutput } from "../src/contracts/code-tool";
import { mcpAdapter, type McpCaller } from "../src/mcp/adapter";
import { writeToolListed } from "../src/mcp/production";
import { record } from "./fixtures/policy";

const URL_ = "http://execward.test/mcp";
const REPLY = { status: "completed", result: 1, truncated: false, untrusted: true, report: { runId: "run-1" } } as unknown as CodeToolOutput;

interface Listed {
  readonly name: string;
  readonly description: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

/** What a client that asks for the list of tools is told about `code`. */
async function announced(caller: Partial<McpCaller>): Promise<Listed> {
  const adapter = mcpAdapter({ service: async () => REPLY });
  const response = await adapter.serve(
    new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    { providerRoute: "anthropic_api_commercial", ...caller },
  );
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("text/event-stream") ? (text.split("\n").find((line) => line.startsWith("data:")) ?? "").slice(5) : text;
  const tools = (JSON.parse(json) as { result: { tools: Listed[] } }).result.tools;
  const code = tools.find((tool) => tool.name === "code");
  if (!code) throw new Error("no code tool");
  return code;
}

describe("what a client is told about the code tool", () => {
  it("is read-only, with no word about writes, while no tool that writes is listed", async () => {
    for (const caller of [{}, { writesListed: false }]) {
      const code = await announced(caller);
      expect(code.annotations?.readOnlyHint).toBe(true);
      expect(code.description).toBe(CODE_TOOL_DESCRIPTION);
      expect(code.description).not.toContain("dryRun");
    }
  });

  it("is not read-only, and says how writes are made, once one is listed", async () => {
    const code = await announced({ writesListed: true });
    expect(code.annotations?.readOnlyHint).toBe(false);
    expect(code.description).toBe(`${CODE_TOOL_DESCRIPTION}\n\n${WRITES_GUIDANCE}`);
    for (const said of ["dryRun", "after the script ends", "paused", "does not repeat a write"]) expect(code.description).toContain(said);
    // What the reviewer blocks, and what the data-flow rule refuses: either can close the project, so a client is told (tasks G.29 and G.35).
    for (const said of ["stops one that was not asked for", "the facts that show it meets every condition", "a criterion of a write's own answer", "in either order"]) expect(code.description).toContain(said);
  });
});

describe("whether a tool that writes is listed", () => {
  it("is no for the tools that read, which is production's whole list today", async () => {
    const reads = (await githubPinsAndPolicy()).records;
    expect(reads.length).toBeGreaterThan(0);
    expect(await writeToolListed(async () => reads)).toBe(false);
    expect(await writeToolListed(async () => [])).toBe(false);
  });

  it("is yes once the label tool, or any tool above tier 0 a script may call, has a record", async () => {
    const reads = (await githubPinsAndPolicy()).records;
    const writes = (await githubWritePinsAndPolicy()).records;
    expect(await writeToolListed(async () => [...reads, ...writes])).toBe(true);
    expect(await writeToolListed(async () => [record("merge_pull_request", { tier: 2 })])).toBe(true);
    // A tool only a direct call may use is not one a script can write with.
    expect(await writeToolListed(async () => [record("create_issue", { tier: 1, callerRule: "direct" })])).toBe(false);
  });

  it("is no when the table cannot be read, and does not throw", async () => {
    expect(await writeToolListed(async () => Promise.reject(new Error("down")))).toBe(false);
  });
});
