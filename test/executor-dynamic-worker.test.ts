/**
 * Runs the Dynamic Worker executor inside the local Workers runtime (workerd),
 * through the test-only Worker in ./workers/harness.ts.
 *
 * This is the local half of the evidence for task 1.2.1. The local runtime is
 * not a hardened sandbox, so these tests show the executor's own behaviour and
 * the isolate's configuration; the reach test on a deployed Worker is task 1.2.8.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { codeToolOutputSchema, type CodeToolOutput } from "../src/contracts/code-tool";
import type { ExecutionLimits, ExecutionOutcome } from "../src/executor";
import { LANGUAGE_BUILTINS, SANDBOX_GLOBALS } from "../src/contracts/sandbox-api";
import { record } from "./fixtures/policy";

interface Reply {
  readonly outcome: ExecutionOutcome;
  readonly calls: readonly { path: string; args: unknown }[];
}

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: "test/workers/wrangler.jsonc",
    dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
  });
  // The first request waits for the Worker to be built. It is made here, so that the wait
  // counts as setup and not against the first test's time limit.
  await run("return null;");
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

async function run(script: string, limits: Partial<ExecutionLimits> = {}, linger = false): Promise<Reply> {
  const response = await worker.fetch(`http://harness.invalid/${linger ? "?linger" : ""}`, {
    method: "POST",
    body: JSON.stringify({ script, limits }),
  });
  return (await response.json()) as Reply;
}

function failure(reply: Reply): { kind: string; message: string; line?: number } {
  if (reply.outcome.status !== "failed") throw new Error(`expected a failure, got ${JSON.stringify(reply.outcome)}`);
  return reply.outcome.failure;
}

describe("the Dynamic Worker executor, in the local Workers runtime", { timeout: 30_000 }, () => {
  it("runs a script, forwards its tool calls to the host and returns the final value", async () => {
    const reply = await run(`const a = await tools.test_echo({ n: 1 });\nconst b = await tools.test_echo({ n: 2 });\nreturn [a.args.n, b.args.n];`);
    expect(reply.outcome).toEqual({ status: "completed", result: [1, 2], logs: [], truncated: false, assertionsPassed: 0 });
    expect(reply.calls).toEqual([
      { path: "test_echo", args: { n: 1 } },
      { path: "test_echo", args: { n: 2 } },
    ]);
  });

  it("writes down a critical figure with its rows, and hands the value back to the script (FR-43)", async () => {
    const reply = await run(`const rows = [1, 2, 3.5];
const total = critical("invoice total", rows.reduce((a, b) => a + b, 0), { op: "sum", rows });
rows.push(99);
return total;`);
    // The rows are copied when declared: changing the list afterwards changes nothing.
    expect(reply.outcome).toEqual({ status: "completed", result: 6.5, logs: [], truncated: false, assertionsPassed: 0, critical: [{ name: "invoice total", value: 6.5, op: "sum", rows: [1, 2, 3.5] }] });
  });

  it.each([
    ["a name that is not text", `critical(7, 1, { op: "sum", rows: [1] })`, "name"],
    ["a value that is not a number", `critical("x", "1", { op: "sum", rows: [1] })`, "value"],
    ["an unknown calculation", `critical("x", 1, { op: "median", rows: [1] })`, "op must be"],
    ["no basis", `critical("x", 1)`, "op must be"],
    ["rows that are not a list", `critical("x", 1, { op: "sum", rows: 1 })`, "rows must be"],
    ["a row that is not a number", `critical("x", 1, { op: "sum", rows: [1, "2"] })`, "row 1"],
    ["the average of no rows", `critical("x", 0, { op: "average", rows: [] })`, "no average"],
  ])("refuses critical() with %s, as an error the script's author can read", async (_label, call, words) => {
    const reply = await run(`return ${call};`);
    expect(failure(reply)).toMatchObject({ kind: "script_error", line: 1 });
    expect(failure(reply).message).toContain(words);
  });

  it("offers search, describe, assert and console", async () => {
    const reply = await run(`const found = await search("echo");\nconst docs = await describe(found[0]);\nassert(docs.description, "no description");\nconsole.log("found", found);\nreturn docs.path;`);
    expect(reply.outcome).toEqual({ status: "completed", result: "test_echo", logs: ['found ["test_echo"]'], truncated: false, assertionsPassed: 1 });
    expect(reply.calls.map((call) => call.path)).toEqual(["search", "describe"]);
  });

  it("returns null when the script returns nothing", async () => {
    expect((await run(`const a = 1;`)).outcome).toMatchObject({ status: "completed", result: null });
  });

  it("lets a script catch a tool error and carry on", async () => {
    const reply = await run(`try { await tools.test_fail({}); } catch (error) { return "caught: " + error.message; }`);
    expect(reply.outcome).toMatchObject({ status: "completed", result: "caught: upstream said no" });
  });

  it("reports a thrown error with the script's own line number", async () => {
    const reply = await run(`const a = 1;\nconst b = 2;\nthrow new Error("boom");`);
    expect(failure(reply)).toEqual({ kind: "script_error", message: "boom", line: 3 });
  });

  it("reports a failed assertion as its own kind, with the value and the line", async () => {
    const reply = await run(`const list = [];\nassert(list.length, "the list is empty");`);
    expect(failure(reply)).toEqual({ kind: "assertion_failed", message: "the list is empty (the condition was 0)", line: 2 });
  });

  it("counts the assertions that passed", async () => {
    const reply = await run(`assert(true);\nassert(1, "one");\nreturn "ok";`);
    expect(reply.outcome).toMatchObject({ status: "completed", result: "ok", assertionsPassed: 2 });
  });

  it("ends the run at a failed assertion, before the next call", async () => {
    const reply = await run(`await tools.test_echo({ step: 1 });\nassert(false, "stop here");\nawait tools.test_echo({ step: 2 });`);
    expect(failure(reply)).toMatchObject({ kind: "assertion_failed", line: 2 });
    expect(reply.calls).toEqual([{ path: "test_echo", args: { step: 1 } }]);
  });

  it("does not let a script catch a failed assertion and carry on", async () => {
    const reply = await run(
      `assert(true);\ntry { assert(null, "must exist"); } catch {}\n` +
        `try { await tools.test_echo({ after: true }); } catch {}\ntry { await search("x"); } catch {}\nreturn "carried on";`,
    );
    expect(reply.outcome).toMatchObject({
      status: "failed",
      failure: { kind: "assertion_failed", message: "must exist (the condition was null)", line: 2 },
      assertionsPassed: 1,
    });
    expect(reply.calls).toEqual([]);
  });

  // Found by the second review of the sandbox (task 2.3.3, finding F3): writing the final value as
  // JSON runs the script's own toJSON, after the last look at whether an assertion had failed.
  it("does not let an assertion that fails while the result is written out pass as completed", async () => {
    const reply = await run(`return { toJSON() { try { assert(false, "late failure"); } catch {} return "looks fine"; } };`);
    expect(reply.outcome).toMatchObject({ status: "failed", failure: { kind: "assertion_failed" } });
    expect(failure(reply).message).toContain("late failure");
  });

  // Found by the review of the code for writes (task G.10, second pass, finding F10): the
  // failure was recorded only after the message had been turned into text, which runs the
  // script's own code, so a call made from there still left the sandbox.
  it("lets no call out from the code that turns a failed assertion's message into text", async () => {
    const reply = await run(`try { assert(false, { toString() { try { tools.test_echo({ during: true }); } catch {} return "said so"; } }); } catch {}\nreturn "carried on";`);
    expect(reply.outcome).toMatchObject({ status: "failed", failure: { kind: "assertion_failed" } });
    expect(failure(reply).message).toContain("said so");
    expect(reply.calls).toEqual([]);
  });

  it("records a failed assertion even when its message cannot be turned into text", async () => {
    const reply = await run(`try { assert(false, { toString() { throw new Error("no message for you"); } }); } catch {}\nreturn "carried on";`);
    expect(reply.outcome).toMatchObject({ status: "failed", failure: { kind: "assertion_failed" } });
  });

  it("cuts a script's error message before it is sent to the host", async () => {
    const reply = await run(`throw new Error("e".repeat(500000));`);
    expect(failure(reply).kind).toBe("script_error");
    expect(failure(reply).message.length).toBeLessThanOrEqual(2100);
  });

  it("leaves the script no globals beyond the allowed set", async () => {
    // Walks the prototype chain too: fetch and setTimeout are not the global object's own properties.
    const reply = await run(
      `const names = new Set();\n` +
        `for (let level = globalThis; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {\n` +
        `  for (const name of Object.getOwnPropertyNames(level)) names.add(name);\n}\n` +
        `return [...names].filter((name) => name !== "constructor" && globalThis[name] !== undefined);`,
    );
    if (reply.outcome.status !== "completed") throw new Error(JSON.stringify(reply.outcome));
    const allowed = new Set<string>([...SANDBOX_GLOBALS, ...LANGUAGE_BUILTINS, "globalThis", "self", "Function", "Proxy", "Reflect", "Uint8Array", "ArrayBuffer"]);
    expect((reply.outcome.result as string[]).filter((name) => !allowed.has(name))).toEqual([]);
  });

  it("leaves nothing to read back from the global object's prototypes", async () => {
    const reply = await run(
      `const found = [];\n` +
        `for (let level = Object.getPrototypeOf(globalThis); level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {\n` +
        `  for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(level))) {\n` +
        `    if (name !== "constructor" && (d.get || d.value !== undefined)) found.push(name);\n  }\n}\n` +
        `return found;`,
    );
    if (reply.outcome.status !== "completed") throw new Error(JSON.stringify(reply.outcome));
    const allowed = new Set<string>(LANGUAGE_BUILTINS);
    expect((reply.outcome.result as string[]).filter((name) => !allowed.has(name))).toEqual([]);
  });

  it("has no network, no environment values and no Node.js layer", async () => {
    const reply = await run(
      `let imported;\ntry { await import("node:os"); imported = "imported"; } catch (error) { imported = "refused"; }\n` +
        `return { fetch: typeof fetch, process: typeof process, Buffer: typeof Buffer, WebSocket: typeof WebSocket, caches: typeof caches, setTimeout: typeof setTimeout, WebAssembly: typeof WebAssembly, imported };`,
    );
    expect(reply.outcome).toMatchObject({
      status: "completed",
      result: {
        fetch: "undefined",
        process: "undefined",
        Buffer: "undefined",
        WebSocket: "undefined",
        caches: "undefined",
        setTimeout: "undefined",
        WebAssembly: "undefined",
        imported: "refused",
      },
    });
  });

  it("refuses to turn text into code, by any route", async () => {
    const routes = [
      `return (async () => {}).constructor("return 1")();`,
      `return tools.constructor.constructor("return 1")();`,
      `return new Function("return 1")();`,
      `return globalThis["ev" + "al"]("1");`,
    ];
    for (const script of routes) {
      const reply = await run(script);
      expect(failure(reply).kind, script).toBe("script_error");
      expect(reply.calls, script).toEqual([]);
    }
  });

  it("does not load a script that tries to close the wrapper around it", async () => {
    const reply = await run(`return 1; }\nexport const leaked = 1;\nasync function x() {`);
    expect(failure(reply)).toMatchObject({ kind: "script_error" });
    expect(failure(reply).message).toContain("not valid JavaScript");
  });

  it("does not load a script with an import statement", async () => {
    const reply = await run(`import os from "node:os";\nreturn 1;`);
    expect(failure(reply)).toEqual({ kind: "script_error", message: "import and export statements are not allowed", line: 1 });
  });

  it("stops forwarding calls at the run's limit, even when the script swallows the errors", async () => {
    const reply = await run(`for (let i = 0; i < 6; i++) { try { await tools.test_echo({ i }); } catch {} }\nreturn "finished anyway";`, { maxHostCalls: 2 });
    expect(failure(reply).kind).toBe("quota_exceeded");
    expect(reply.calls.length).toBe(2);
  });

  it("ends a run at its time limit and forwards nothing afterwards", async () => {
    const reply = await run(`await tools.test_slow({});\nawait tools.test_echo({ late: true });\nreturn "late";`, { wallClockMs: 60 }, true);
    expect(failure(reply)).toMatchObject({ kind: "timeout" });
    expect(reply.calls.map((call) => call.path)).toEqual(["test_slow"]);
  });

  it("cuts an oversized final value and says so", async () => {
    const reply = await run(`return "x".repeat(5000);`, { maxResultBytes: 100 });
    expect(reply.outcome).toMatchObject({ status: "completed", truncated: true });
    if (reply.outcome.status === "completed") expect(String(reply.outcome.result).length).toBeLessThanOrEqual(100);
  });

  it("keeps log output within the result budget", async () => {
    const reply = await run(`for (let i = 0; i < 50; i++) console.log("y".repeat(50));\nreturn 1;`, { maxResultBytes: 500 });
    expect(reply.outcome.logs.length).toBeLessThanOrEqual(11);
    expect(reply.outcome.logs.at(-1)).toBe("[further log output was dropped]");
  });

  it("reports a final value that cannot be written as JSON", async () => {
    const reply = await run(`const a = {}; a.self = a; return a;`);
    expect(failure(reply).kind).toBe("script_error");
  });
});

describe("the code tool end to end, in the local Workers runtime", { timeout: 30_000 }, () => {
  async function codeTool(input: unknown): Promise<{ output: CodeToolOutput; calls: readonly { path: string }[] }> {
    const response = await worker.fetch("http://harness.invalid/code-tool", { method: "POST", body: JSON.stringify(input) });
    const reply = (await response.json()) as { output: unknown; calls: { path: string }[] };
    return { output: codeToolOutputSchema.parse(reply.output), calls: reply.calls };
  }

  it("runs a script and returns a reply that matches the output contract", async () => {
    const { output, calls } = await codeTool({
      script: `const pages = await Promise.all([1, 2].map((page) => tools.test_echo({ page })));
console.log("pages", pages.length);
return pages.map((p) => p.args.page);`,
      project: "demo",
    });
    expect(output).toMatchObject({
      status: "completed",
      result: [1, 2],
      truncated: false,
      logs: ["pages 2"],
      report: { callsByTool: { test_echo: 2 }, errors: [] },
    });
    expect(calls.length).toBe(2);
  });

  it("refuses a script at the static check, inside the runtime, before any isolate is loaded", async () => {
    const { output, calls } = await codeTool({ script: `return (await fetch("https://example.com")).status;`, project: "demo" });
    expect(output).toMatchObject({ status: "refused", error: { code: "static_check_failed", message: '"fetch" is not part of the Sandbox API', line: 1 } });
    expect(calls).toEqual([]);
  });

  it("returns a script's own error with its line", async () => {
    const { output } = await codeTool({ script: `const a = await tools.test_echo({});
throw new TypeError("bad shape");`, project: "demo" });
    expect(output).toMatchObject({ status: "error", error: { code: "script_error", message: "bad shape", line: 2 }, report: { callsByTool: { test_echo: 1 } } });
  });

  it("reports a failed assertion with the condition's text and counts", async () => {
    const { output, calls } = await codeTool({
      script: `const page = await tools.test_echo({ n: 0 });\nassert(page.path, "has a path");\nassert(page.args.n > 0, "n must be positive");\nawait tools.test_echo({ n: 1 });`,
      project: "demo",
    });
    expect(output).toMatchObject({
      status: "error",
      error: {
        code: "assertion_failed",
        message: 'n must be positive (the condition was false); at line 3: assert(page.args.n > 0, "n must be positive");',
        line: 3,
      },
      report: { assertions: { passed: 1, failed: 1 }, callsByTool: { test_echo: 1 } },
    });
    expect(calls.length).toBe(1);
  });

  it("returns an oversized final value with the truncation notice", async () => {
    const { output } = await codeTool({ script: `return "x".repeat(100000);`, project: "demo" });
    expect(output).toMatchObject({ status: "completed", truncated: true });
    if (output.status === "completed") expect((output.result as { notice: string }).notice).toContain("Return less");
  });
});

describe("the policy table on a local D1 database", { timeout: 30_000 }, () => {
  type Read = { value?: unknown; error?: string };
  async function policy(body: unknown): Promise<{ got: Read; list: Read }> {
    const response = await worker.fetch("http://harness.invalid/policy", { method: "POST", body: JSON.stringify(body) });
    return (await response.json()) as { got: Read; list: Read };
  }

  it("stores and returns records, and returns nothing for a tool with no record", async () => {
    const records = [record("list_issues"), record("delete_repo", { callerRule: "direct", tier: 2 })];
    const found = await policy({ records, get: "github_delete_repo" });
    expect(found.got).toEqual({ value: records[1] });
    // Listed in path order.
    expect(found.list).toEqual({ value: [records[1], records[0]] });
    expect((await policy({ records, get: "github_unknown" })).got).toEqual({ value: null });
  });

  it("replaces a record written twice", async () => {
    const found = await policy({ records: [record("list_issues"), record("list_issues", { tier: 2 })], get: "github_list_issues" });
    expect(found.got).toMatchObject({ value: { tier: 2 } });
  });

  it.each([
    ["is not JSON", "{oops"],
    ["does not match the contract", JSON.stringify({ ...record("list_issues"), tier: 9 })],
    ["has an unknown field", JSON.stringify({ ...record("list_issues"), callerRule: "both", note: "trust me" })],
    ["is for a different tool", JSON.stringify(record("delete_repo", { callerRule: "both", tier: 0 }))],
  ])("refuses to read a stored row that %s", async (_label, raw) => {
    const found = await policy({ rawRows: [{ path: "github_list_issues", record: raw }], get: "github_list_issues" });
    expect(found.got.error).toContain("PolicyStoreError");
    expect(found.list.error).toContain("PolicyStoreError");
  });

  it("reports a missing table as a store error, not as an empty policy", async () => {
    const found = await policy({ noTable: true, get: "github_list_issues" });
    expect(found.got.error).toContain("PolicyStoreError: the policy table could not be read");
  });
});

describe("the whole stack: code tool, Dynamic Worker, broker and policy table", { timeout: 30_000 }, () => {
  const records = [record("list_issues"), record("delete_repo", { callerRule: "direct", tier: 2 }), record("create_issue", { tier: 1 })];
  async function brokered(script: string, table: object = { records }): Promise<{ output: CodeToolOutput; calls: readonly { path: string }[] }> {
    const response = await worker.fetch("http://harness.invalid/brokered", {
      method: "POST",
      body: JSON.stringify({ ...table, input: { script, project: "demo" } }),
    });
    const reply = (await response.json()) as { output: unknown; calls: { path: string }[] };
    return { output: codeToolOutputSchema.parse(reply.output), calls: reply.calls };
  }

  it("lets a script find and call a tool the policy allows", async () => {
    const { output, calls } = await brokered(`const [path] = await search("list");\nconst page = await tools[path]({ page: 1 });\nreturn page.from;`);
    expect(output).toMatchObject({ status: "completed", result: "list_issues", report: { callsByTool: { github_list_issues: 1 } } });
    expect(calls).toEqual([{ path: "github/list_issues", args: { page: 1 } }]);
  });

  it.each([
    ["a direct-only tool", "github_delete_repo", "may only be called directly"],
    ["a tool with no record", "github_transfer_repo", "has no policy record"],
    ["a tier-1 tool", "github_create_issue", "tier 1 tools"],
  ])("ends the run with policy_denied when a script calls %s, even if it catches the error", async (_label, path, reason) => {
    const { output, calls } = await brokered(
      `await tools.github_list_issues({});\ntry { await tools.${path}({}); } catch (error) { console.log("caught", error.message); }\n` +
        `await tools.github_list_issues({}).catch(() => {});\nreturn "carried on";`,
    );
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
    if (output.status === "error") expect(output.error.message).toContain(reason);
    expect(JSON.stringify(output)).not.toContain("carried on");
    expect(calls.length).toBe(1);
  });

  const FILES = {
    records: [record("get_file", { pathAllowlist: ["docs/"] })],
    inputSchema: { type: "object", properties: { path: { type: "string", format: "path" } }, required: ["path"] },
  };

  it("lets a script catch a schema error, fix its arguments and carry on", async () => {
    const { output, calls } = await brokered(
      `let note;\ntry { await tools.github_get_file({ path: 7, debug: true }); } catch (error) { note = error.message; }\n` +
        `const file = await tools.github_get_file({ path: "docs/a.md" });\nreturn { note, from: file.from };`,
      FILES,
    );
    expect(output).toMatchObject({ status: "completed", result: { from: "get_file" } });
    if (output.status === "completed") expect((output.result as { note: string }).note).toContain("schema_invalid: path: expected string, got integer");
    expect(calls).toEqual([{ path: "github/get_file", args: { path: "docs/a.md" } }]);
  });

  it("ends the run when a script reaches for a path off the allowlist", async () => {
    const { output, calls } = await brokered(`try { return await tools.github_get_file({ path: "docs/../.env" }); } catch { return "hidden"; }`, FILES);
    expect(output).toMatchObject({
      status: "error",
      error: { code: "policy_denied", message: 'the call to "github_get_file" was refused: a path in the arguments is not on the tool\'s allowlist' },
    });
    expect(calls).toEqual([]);
  });

  it("denies every call when the policy table is missing", async () => {
    const { output, calls } = await brokered(`return await tools.github_list_issues({});`, { noTable: true });
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied", message: "a call was refused: the policy table is unavailable" } });
    expect(calls).toEqual([]);
  });
});

describe("the audit log on a local D1 database", { timeout: 30_000 }, () => {
  interface AuditReply {
    written: number;
    tamper: string[];
    entries: { seq: number; kind: string; project: string; content: string | null; prevHash: string; hash: string }[];
    chain: { ok: boolean; entries?: number; seq?: number };
    retention?: { contentExpired: number; entriesRemoved: number };
    erased?: number;
    anchor: { seq: number; hash: string } | null;
  }
  const events = (count: number) => Array.from({ length: count }, (_unused, n) => ({ kind: "test", runId: `run-${n + 1}`, project: "demo", body: { n: n + 1 } }));
  async function audit(body: unknown): Promise<AuditReply> {
    const response = await worker.fetch("http://harness.invalid/audit", { method: "POST", body: JSON.stringify(body) });
    return (await response.json()) as AuditReply;
  }

  it("appends entries in order and the chain verifies", async () => {
    const reply = await audit({ events: events(4) });
    expect(reply.written).toBe(4);
    expect(reply.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(reply.entries[1]?.prevHash).toBe(reply.entries[0]?.hash);
    expect(reply.chain).toEqual({ ok: true, entries: 4 });
  });

  it("keeps the chain intact when several entries are written at once", async () => {
    const reply = await audit({ events: events(4), together: true });
    expect(reply.written).toBe(4);
    expect(reply.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(reply.chain).toEqual({ ok: true, entries: 4 });
  });

  it("refuses to change or delete a row, at the database itself", async () => {
    const reply = await audit({
      events: events(3),
      tamper: [`UPDATE audit_log SET content = '{"n":999}' WHERE seq = 2`, "DELETE FROM audit_log WHERE seq = 2", "DELETE FROM audit_log"],
    });
    expect(reply.tamper.length).toBe(3);
    for (const outcome of reply.tamper) expect(outcome).toContain("the audit log is append-only");
    expect(reply.entries.length).toBe(3);
    expect(reply.entries[1]?.content).toBe('{"n":2}');
    expect(reply.chain).toEqual({ ok: true, entries: 3 });
  });

  it("applies retention: full text goes at 7 days, whole entries at 90, and the chain still verifies", async () => {
    const reply = await audit({
      events: [
        { kind: "test", runId: "ancient", project: "demo", body: { n: 1 }, ageDays: 120 },
        { kind: "test", runId: "old", project: "demo", body: { n: 2 }, ageDays: 30 },
        { kind: "test", runId: "flagged", project: "demo", security: true, body: { n: 3 }, ageDays: 30 },
        { kind: "test", runId: "fresh", project: "demo", body: { n: 4 }, ageDays: 1 },
      ],
      retention: true,
    });
    expect(reply.retention).toEqual({ contentExpired: 1, entriesRemoved: 1 });
    expect(reply.entries.map((entry) => [entry.seq, entry.content])).toEqual([
      [2, null],
      [3, '{"n":3}'],
      [4, '{"n":4}'],
    ]);
    expect(reply.anchor?.seq).toBe(1);
    expect(reply.chain).toEqual({ ok: true, entries: 3 });
  });

  it("erases one project's logs on request and records that it did", async () => {
    const reply = await audit({
      events: [
        { kind: "test", runId: "a", project: "acme", body: { n: 1 } },
        { kind: "test", runId: "b", project: "other", body: { n: 2 } },
      ],
      eraseProject: "acme",
    });
    expect(reply.erased).toBe(1);
    expect(reply.entries.map((entry) => [entry.project, entry.kind, entry.content])).toEqual([
      ["acme", "test", null],
      ["other", "test", '{"n":2}'],
      ["acme", "project_logs_deleted", '{"entriesErased":1}'],
    ]);
    expect(reply.chain).toEqual({ ok: true, entries: 3 });
  });

  it("lets the database remove only the oldest entry, and only once it is past 90 days", async () => {
    const reply = await audit({
      events: [
        { kind: "test", runId: "ancient", project: "demo", body: { n: 1 }, ageDays: 120 },
        { kind: "test", runId: "old", project: "demo", body: { n: 2 }, ageDays: 100 },
        { kind: "test", runId: "recent", project: "demo", body: { n: 3 }, ageDays: 10 },
      ],
      tamper: [
        "DELETE FROM audit_log WHERE seq = 2",
        "DELETE FROM audit_log WHERE seq = 3",
        "UPDATE audit_log SET project = 'other' WHERE seq = 3",
        "UPDATE audit_log SET security = 0, content = NULL WHERE seq = 3",
        "UPDATE audit_log SET content = NULL WHERE seq = 3",
        "DELETE FROM audit_log WHERE seq = 1",
        "DELETE FROM audit_log WHERE seq = 3",
      ],
    });
    expect(reply.tamper.map((outcome) => (outcome === "ran" ? "ran" : "refused"))).toEqual(["refused", "refused", "refused", "ran", "ran", "ran", "refused"]);
    expect(reply.entries.map((entry) => entry.seq)).toEqual([2, 3]);
  });

  it("detects an edit made by someone who removed the protection first", async () => {
    const reply = await audit({
      events: events(3),
      tamper: ["DROP TRIGGER audit_log_no_update", `UPDATE audit_log SET content = '{"n":999}' WHERE seq = 2`],
    });
    expect(reply.tamper).toEqual(["ran", "ran"]);
    expect(reply.chain).toMatchObject({ ok: false, seq: 2 });
  });
});

describe("names on the tools object that cannot be a tool", { timeout: 30_000 }, () => {
  it("makes no call when a script prints, serialises, awaits or returns the tools object", async () => {
    const reply = await run(
      `const out = [];\n` +
        `for (const look of [() => String(tools), () => JSON.stringify(tools), () => typeof tools.then, () => typeof tools.toString, () => typeof tools.toJSON, () => typeof tools.constructor, () => typeof tools.__proto__, () => typeof tools._test_echo, () => typeof tools.test_echo_, () => typeof tools["1test_echo"], () => typeof tools["test-echo"], () => typeof tools.test]) {\n` +
        `  try { out.push(look()); } catch (error) { out.push("threw"); }\n}\n` +
        `const awaited = await tools;\n` +
        `return { out, same: awaited === tools };`,
    );
    expect(reply.outcome).toMatchObject({
      status: "completed",
      result: { out: ["threw", "{}", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined"], same: true },
    });
    expect(reply.calls).toEqual([]);
  });

  it("reports calling such a name as the script's own error, with its line", async () => {
    const reply = await run(`const x = 1;\nreturn await tools.listIssues({});`);
    expect(failure(reply)).toMatchObject({ kind: "script_error", line: 2 });
    expect(reply.calls).toEqual([]);
  });

  it("still forwards a name of the right shape, approved or not, for the broker to judge", async () => {
    const reply = await run(`return [typeof tools.test_echo, (await tools.not_an_approved_tool({ a: 1 })).path, (await tools.Server2_get_Item({})).path];`);
    expect(reply.outcome).toMatchObject({ status: "completed", result: ["function", "not_an_approved_tool", "Server2_get_Item"] });
    expect(reply.calls.map((call) => call.path)).toEqual(["not_an_approved_tool", "Server2_get_Item"]);
  });
});

describe("the code tool over the invented GitHub of the eval (task 1.9.5)", { timeout: 60_000 }, () => {
  async function fixture(script: string): Promise<{ status: string; result?: unknown; error?: { code: string; message: string }; report: { callsByTool: Record<string, number>; errors: { message: string }[] } }> {
    const response = await worker.fetch("http://harness.invalid/fixture", { method: "POST", body: JSON.stringify({ input: { script, project: "eval" } }) });
    return ((await response.json()) as { output: never }).output;
  }

  it("lets a script find all fifteen tools and read the types of one", async () => {
    const output = await fixture(`const names = await search("github");\nconst docs = await describe("github_list_issues");\nreturn { count: names.length, typing: docs.typing };`);
    expect(output.error).toBeUndefined();
    expect(output.result).toMatchObject({ count: 15 });
    expect(String((output.result as { typing: string }).typing)).toContain("github_list_issues(args:");
  });

  it("runs a script that calls a fixture tool and returns a summary", async () => {
    const output = await fixture(`const found = await tools.github_search_issues({ q: "is:issue" });\nreturn { kind: typeof found };`);
    expect(output.error).toBeUndefined();
    expect(output.status).toBe("completed");
    expect(output.report.callsByTool).toEqual({ github_search_issues: 1 });
  });

  it("passes an error from the fixture to the script, and refuses arguments the schema does not allow", async () => {
    const output = await fixture(
      `const seen = [];\n` +
        `try { await tools.github_get_repository({ owner: "nobody-here", repo: "nothing" }); } catch (error) { seen.push(String(error.message)); }\n` +
        `try { await tools.github_get_repository({ owner: 7 }); } catch (error) { seen.push(String(error.message)); }\n` +
        `return seen;`,
    );
    expect(output.status).toBe("completed");
    const seen = output.result as string[];
    expect(seen[0]).toContain("upstream_error");
    expect(seen[1]).toContain("schema_invalid");
  });
});

describe("search over the invented GitHub, asked the way models ask (task 1.9.5)", { timeout: 60_000 }, () => {
  it("finds the right tool, first or second, for the phrases the models used in the eval", async () => {
    const response = await worker.fetch("http://harness.invalid/fixture", {
      method: "POST",
      body: JSON.stringify({
        input: {
          project: "eval",
          script:
            `return [await search("GitHub repository workflow runs CI list"), await search("github repository latest release"), ` +
            `await search("GitHub actions runs"), await search("releases")].map((found) => found.slice(0, 2));`,
        },
      }),
    });
    const { output } = (await response.json()) as { output: { result?: unknown; error?: unknown } };
    expect(output.error).toBeUndefined();
    // The wanted tool is among the first two. "repository" and "release" each name a tool, so that phrase is a tie.
    const firstTwo = output.result as string[][];
    expect(firstTwo.map((found) => found[0])).toEqual(["github_list_workflow_runs", "github_get_repository", "github_list_workflow_runs", "github_list_releases"]);
    expect(firstTwo[1]).toContain("github_list_releases");
  });
});
