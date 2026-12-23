/**
 * Secrets on the way out (task G.34). Two gaps, both found on 2026-12-23:
 *
 *   - text is often searched in a written form, where a line break is `\n` and a space can be
 *     `%20`. The letter or digit at the end of such a code stood right before the secret, and
 *     the patterns took the two for one word. So a token at the start of a line was not seen;
 *   - the release gate looked at what goes back to the caller, and not at the writes the script
 *     asked for, which go further.
 */
import { describe, expect, it } from "vitest";
import { redact, redactText } from "../src/audit/redact";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost } from "../src/broker/broker";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { quotaWriteLedger } from "../src/broker/write-ledger";
import { releaseGate } from "../src/code-tool/release-gate";
import { runCodeTool, type CodeToolDeps } from "../src/code-tool/run";
import type { Executor } from "../src/executor";
import { checkScript, SECRET_PATTERNS } from "../src/static-check/check";
import type { ReviewInput } from "../src/verify/reviewer";
import { record } from "./fixtures/policy";
import { openDoor } from "./fixtures/write-door";

/** Made up, and put together here, so that no scanner takes this file for one that holds a secret. */
const long = "a1B2c3D4e5F6g7H8i9J0".repeat(4);
const SHAPES: Readonly<Record<string, string>> = {
  "a GitHub token": `gh${"p_"}${long.slice(0, 36)}`,
  "a GitHub fine-grained token": `github${"_pat_"}${long.slice(0, 40)}`,
  "an AWS access key": `AK${"IA"}${"ABCD1234EFGH5678"}`,
  "an Anthropic API key": `sk-${"ant-"}${long.slice(0, 40)}`,
  "an OpenAI-style API key": `sk-${"proj-"}${long.slice(0, 40)}`,
  "a Slack token": `xo${"xb-"}${long.slice(0, 20)}`,
  "a Stripe live key": `sk${"_live_"}${long.slice(0, 24)}`,
  "a Google API key": `AI${"za"}${long.slice(0, 35)}`,
  "a signed web token": `ey${"J"}${long.slice(0, 20)}.ey${"J"}${long.slice(0, 20)}.${long.slice(0, 20)}`,
  "a private key": `-----BEGIN ${"PRIVATE"} KEY-----`,
};
const TOKEN = SHAPES["a GitHub token"] as string;

const BEFORE: readonly (readonly [string, string])[] = [
  ["nothing", ""],
  ["a space", "x "],
  ["a line break", "x\n"],
  ["a Windows line break", "x\r\n"],
  ["a tab", "x\t"],
  ["a form feed", "x\f"],
  ["a control character", "x\u0001"],
  ["a line break inside JSON inside text", JSON.stringify("x\n").slice(0, -1)],
  ["a code of four digits", "x\\u000a"],
  ["a code of two digits", "x\\x0a"],
  ["a space in an address", "https://example.test/?q=x%20"],
  ["an equals sign in an address", "https://example.test/?q=token%3D"],
  ["a terminal's code for a colour", "x\u001b[1;32m"],
  ["a terminal's code for no colour", "x\u001b[m"],
];
const gate = (result: unknown) => releaseGate({ result, read: undefined, allowed: "internal", masked: false, maxResultBytes: 100_000 }).failure;

describe("a secret is seen wherever it stands", () => {
  it("covers every known shape", () => {
    expect(Object.keys(SHAPES).sort()).toEqual(SECRET_PATTERNS.map(({ name }) => name).sort());
  });

  it.each(BEFORE)("in a result, after %s", (_, before) => {
    for (const [name, secret] of Object.entries(SHAPES)) expect([name, gate(`${before}${secret} y`)?.message]).toEqual([name, `the release gate withheld the reply: it contains what looks like ${name}`]);
  });

  it.each(BEFORE)("in a log line, after %s", (_, before) => {
    for (const secret of Object.values(SHAPES)) expect(releaseGate({ result: 1, logs: [`${before}${secret} y`], read: undefined, allowed: "internal", masked: false, maxResultBytes: 100_000 }).failure?.code).toBe("policy_denied");
  });

  it.each(BEFORE)("in the audit log, after %s", (_, before) => {
    for (const [name, secret] of Object.entries(SHAPES)) {
      expect(redactText(`${before}${secret} y`)).toBe(`${before}[redacted: ${name}] y`);
      // A value kept as one text, as a script's own source is.
      expect(redactText(JSON.stringify({ note: `${before}${secret} y` }))).not.toContain(secret);
      expect(redact({ note: `${before}${secret} y` })).toEqual({ note: `${before}[redacted: ${name}] y` });
    }
  });

  it("in a script, inside a text of several lines", async () => {
    const checked = await checkScript(`return ${JSON.stringify(`first\n${TOKEN}`)};`);
    expect(JSON.stringify(checked)).toContain("the script contains what looks like a GitHub token");
  });

  it("is not seen in a word that only ends the same way: a letter before it still makes it another word", () => {
    for (const text of [`x${TOKEN}`, `under_${TOKEN}`, `n${TOKEN}`, `20${TOKEN}`, `u000a${TOKEN}`]) expect(gate(text)).toBeUndefined();
  });
});

async function run(calls: readonly (readonly [string, Record<string, unknown>])[], more: { readonly criteria?: string[]; readonly fails?: boolean; readonly read?: "confidential" } = {}) {
  const sent: unknown[] = [];
  const held: unknown[] = [];
  const reviewed: ReviewInput[] = [];
  const store = memoryAuditStore();
  const host = brokerHost({
    store: memoryPolicyStore([record("get_file", { dataClass: more.read ?? "internal" }), record("create_issue", { tier: 1 }), record("merge_pull_request", { tier: 2 })]),
    upstream: async () => ({ ok: true }),
    definitionFor: async () => ({ description: "test tool", inputSchema: { type: "object", additionalProperties: true, properties: {} } }),
    writes: "record",
    writeDoor: openDoor(async ({ record: called }) => (sent.push(called.tool), { ok: true })),
    ledger: quotaWriteLedger(memoryQuotaStore(), { project: "demo", runId: "run-1" }, () => 0),
  });
  const executor: Executor = {
    name: "scripted",
    async execute(request) {
      try {
        for (const [path, args] of calls) await request.host.callTool(path, args);
        return more.fails ? { status: "failed", failure: { kind: "script_error", message: "it broke" }, logs: [] } : { status: "completed", result: "done", logs: [], truncated: false };
      } finally {
        await request.host.close?.();
      }
    },
  };
  const deps: CodeToolDeps = {
    executor,
    audit: auditLog(store, () => 0),
    hostFor: () => host,
    newRunId: () => "run-1",
    now: () => 0,
    onWritesHeld: async (set) => (held.push(set), "item-1"),
    review: async (input) => (reviewed.push(input), { outcome: "passed" }),
  };
  const output = await runCodeTool({ script: "return 1;", project: "demo", ...(more.criteria ? { criteria: more.criteria } : {}) }, deps);
  const kinds = store.entries.map((entry) => entry.kind);
  return { output, sent, held, reviewed, kinds, log: store.entries.map((entry) => entry.content ?? "").join("\n") };
}

describe("a private key", () => {
  // Made up: letters in a row, and the two lines are put together here so that no scanner takes this file for one that holds a key.
  const mark = (end: "BEGIN" | "END", kind = "") => `-----${end} ${kind}PRIVATE ${"KEY"}-----`;
  const line = "MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC7VJTUt9Us8cKj";
  const body = (between: string): string => [line, line.toLowerCase(), "x4Jr9w=="].join(between);

  it.each([
    ["as it stands in a file", "\n"],
    ["with the line ends of Windows", "\r\n"],
    ["in a written form", "\\n"],
    ["on one line", " "],
  ])("is taken out whole, not its first line alone: %s", (_, between) => {
    for (const kind of ["", "RSA ", "ENCRYPTED "]) {
      const text = `before ${mark("BEGIN", kind)}${between}${body(between)}${between}${mark("END", kind)} after`;
      expect(redactText(text)).toBe("before [redacted: a private key] after");
    }
    expect(redactText(`${mark("BEGIN", "RSA ")}${between}Proc-Type: 4,ENCRYPTED${between}DEK-Info: AES-256-CBC,0A1B${between}${body(between)}${between}${mark("END", "RSA ")}`)).toBe("[redacted: a private key]");
  });

  it("is taken out as far as it goes when its end is missing, and the words after it stay", () => {
    expect(redactText(`${mark("BEGIN")}\n${line}\n${line}\nThis is what I meant.`)).toBe("[redacted: a private key]\nThis is what I meant.");
    expect(redactText(`Never paste ${mark("BEGIN")} into a request.`)).toBe("Never paste [redacted: a private key] into a request.");
  });

  it("does not take with it what stands between a first line in one text and a last line in another", () => {
    const text = JSON.stringify({ a: `x ${mark("BEGIN")} y`, writes: [{ delete: "everything" }], b: mark("END") });
    expect(JSON.parse(redactText(text))).toMatchObject({ writes: [{ delete: "everything" }] });
  });

  it("takes no longer to look for in a text made to be slow", () => {
    const began = performance.now();
    for (const text of [mark("BEGIN").repeat(36_000), `${mark("BEGIN")}${"a".repeat(1_000)}`.repeat(970), `${mark("BEGIN")}${"-a".repeat(500_000)}`]) redactText(text);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe("a write that holds a secret", () => {
  it.each([
    ["a write that is made at once", "github_create_issue", undefined],
    ["a write that is put to the owner", "github_merge_pull_request", undefined],
    ["a run that is reviewed first", "github_create_issue", ["An issue is opened."]],
  ] as const)("goes nowhere, and nor does the rest of its set: %s", async (_, path, criteria) => {
    const { output, sent, held, reviewed, kinds, log } = await run([["github_create_issue", { title: "clean" }], [path, { body: `first line\n${TOKEN}` }]], criteria ? { criteria: [...criteria] } : {});
    expect(output).toMatchObject({ status: "error", error: { code: "policy_denied", message: "the release gate withheld the reply: a write the script asked for contains what looks like a GitHub token" }, report: { verification: "failed", recordsWritten: 0 } });
    expect([sent, held, reviewed]).toEqual([[], [], []]);
    // No set is recorded as about to be sent, and neither the reply nor the log repeats the secret.
    expect(kinds).toEqual(["run_started", "run_finished"]);
    expect(JSON.stringify(output) + log).not.toContain(TOKEN);
  });

  it("is found in a field's name too", async () => {
    expect((await run([["github_create_issue", { [TOKEN]: 1 }]])).output).toMatchObject({ status: "error", error: { code: "policy_denied" } });
  });

  it("changes nothing for a set that holds none", async () => {
    const { output, sent } = await run([["github_create_issue", { title: "a" }]]);
    expect(output).toMatchObject({ status: "completed", report: { recordsWritten: 1 } });
    expect(sent).toEqual(["create_issue"]);
  });

  it("is not reported where the set is dropped anyway: a run that failed keeps its own error, and one that read too much says only that", async () => {
    const secret = ["github_create_issue", { body: TOKEN }] as const;
    expect((await run([secret], { fails: true })).output).toMatchObject({ status: "error", error: { code: "script_error" } });
    const above = await run([["github_get_file", {}], secret], { read: "confidential" });
    expect(JSON.stringify(above.output)).not.toContain("GitHub token");
    expect(above.sent).toEqual([]);
  });
});
