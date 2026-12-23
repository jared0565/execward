/**
 * A project's review level: set by the owner within the plan, used by the run path, and
 * named in the run report (tasks 4.2.7 and 4.2.8). No model is called.
 */
import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { memoryProjectStore, without, type ProjectRecord } from "../src/broker/exposure";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { attemptGate } from "../src/code-tool/attempts";
import { clientChoices } from "../src/console/client-choice";
import { ownerConsole, type Principal } from "../src/console/console";
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { dependencyLists } from "../src/console/dependency-list";
import { CONSOLE_HEADER, consoleResponse } from "../src/console/http";
import { reviewLevels } from "../src/console/review-level";
import { codeToolOutputSchema, runReportSchema } from "../src/contracts/code-tool";
import type { ReviewLevel, ReviewTrail } from "../src/contracts/review";
import { CONTRACT_VERSION } from "../src/contracts/version";
import type { Executor } from "../src/executor";
import { memoryMeterSink, meter } from "../src/meter/meter";
import { memoryMetricsSink } from "../src/metrics/metrics";
import { codeToolService } from "../src/service";
import { REVIEW_PLAN, type ReviewPlan } from "../src/verify/levels";
import type { ReviewVerdict } from "../src/verify/reviewer";

const NOW = Date.UTC(2026, 11, 23, 12);
const OWNER: Principal = { kind: "owner", id: "owner:1", twoFactorAt: NOW - 1000 };
const THREE: ReviewPlan = { levels: [1, 2, 3], standard: 3 };
const FULL: ProjectRecord = { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" }, dependencyAllowlist: ["npm:zod"] };

/** Project records in memory, in the shape the database store has. */
function memoryStore(initial: readonly ProjectRecord[]) {
  const byName = new Map(initial.map((record) => [record.project, record]));
  const change = (project: string, to: (record: ProjectRecord) => ProjectRecord): boolean => {
    const found = byName.get(project);
    if (found === undefined) return false;
    store.writes += 1;
    byName.set(project, to(found));
    return true;
  };
  const store = {
    writes: 0,
    get: async (project: string) => byName.get(project),
    list: async () => [...byName.values()].sort((a, b) => a.project.localeCompare(b.project)),
    setReviewLevel: async (project: string, level: ReviewLevel | undefined) => change(project, (record) => ({ ...without(record, "reviewLevel"), ...(level === undefined ? {} : { reviewLevel: level }) })),
    setChoice: async (project: string) => change(project, (record) => without(record, "clientChoice")),
    setDependencyAllowlist: async (project: string) => change(project, (record) => without(record, "dependencyAllowlist")),
  };
  return store;
}

function setup({ principal = OWNER, plan = THREE, logDown = false }: { readonly principal?: Principal; readonly plan?: ReviewPlan; readonly logDown?: boolean } = {}) {
  const store = memoryStore([FULL, { project: "work", dataClass: "internal" }]);
  const entries = memoryAuditStore();
  const audit = logDown ? { ...auditLog(entries, () => NOW), record: () => Promise.reject(new Error("log down")) } : auditLog(entries, () => NOW);
  const deps = { store, audit, now: () => NOW };
  const levels = reviewLevels({ ...deps, plan });
  const console_ = ownerConsole({ control: memoryControlStore(), audit: auditLog(memoryAuditStore(), () => NOW), now: () => NOW });
  const send = (path: string, init?: RequestInit) => consoleResponse(new Request(`https://console.example.test${path}`, init), { console: console_, clientChoices: clientChoices(deps), reviewLevels: levels, principal, nonce: () => "n" });
  const post = (body: unknown) => send("/console/action", { method: "POST", headers: { origin: "https://console.example.test", "content-type": "application/json", [CONSOLE_HEADER]: "1" }, body: JSON.stringify(body) }) as Promise<Response>;
  const logged = () => entries.entries.map((entry) => ({ kind: entry.kind, project: entry.project, ...(JSON.parse(entry.content ?? "{}") as Record<string, unknown>) }));
  return { store, levels, deps, send, post, logged };
}

describe("setting a project's review level", () => {
  it("records the level with who set it, why, and what it was, and leaves the rest of the record alone", async () => {
    const { levels, store, logged } = setup();
    expect(await levels.set(OWNER, "acme", 2, "  agreed on 2026-12-23  ")).toEqual({ ...FULL, reviewLevel: 2 });
    expect(await store.get("acme")).toEqual({ ...FULL, reviewLevel: 2 });
    expect(await levels.set(OWNER, "acme", undefined, "back to the plan's own")).toEqual(FULL);
    expect(await store.get("acme")).toEqual(FULL);
    expect(logged()).toEqual([
      { kind: "console_change", project: "acme", action: "set_review_level", by: "owner:1", reason: "agreed on 2026-12-23", before: null, after: 2 },
      { kind: "console_change", project: "acme", action: "set_review_level", by: "owner:1", reason: "back to the plan's own", before: 2, after: null },
    ]);
  });

  it("refuses a level above the plan, one the plan leaves out, and what is no level, and changes nothing", async () => {
    const { levels, store, logged } = setup();
    await expect(levels.set(OWNER, "acme", 4, "more")).rejects.toThrow("this plan offers levels 1, 2 and 3");
    const today = setup({ plan: REVIEW_PLAN });
    await expect(today.levels.set(OWNER, "acme", 3, "own key")).rejects.toThrow("this plan offers levels 1 and 4");
    for (const level of [0, 5, "2", null]) await expect(levels.set(OWNER, "acme", level as never, "x")).rejects.toThrow("this plan offers levels");
    expect([store.writes, today.store.writes, logged(), today.logged()]).toEqual([0, 0, [], []]);
  });

  it("needs a reason and a project with a record, and does not repeat the name that was typed", async () => {
    const { levels, store, logged } = setup();
    await expect(levels.set(OWNER, "acme", 1, "   ")).rejects.toThrow("a reason is required");
    const error = await levels.set(OWNER, "never-set-up", 1, "x").catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/has no record here/);
    expect(String(error)).not.toContain("never-set-up");
    expect([store.writes, logged()]).toEqual([0, []]);
  });

  it("writes and logs nothing when the level is already the one on record", async () => {
    const { levels, store, logged } = setup();
    await levels.set(OWNER, "work", undefined, "nothing was set");
    await levels.set(OWNER, "work", 1, "lower");
    await levels.set(OWNER, "work", 1, "lower again");
    expect([store.writes, logged().length]).toEqual([1, 1]);
  });

  it.each([1, 3] as const)("changes nothing when the log cannot be written: one direction reviews less, the other can bill (to level %i)", async (level) => {
    const { store } = setup();
    await store.setReviewLevel("work", 2);
    const down = reviewLevels({ store, plan: THREE, now: () => NOW, audit: { record: () => Promise.reject(new Error("log down")) } as never });
    await expect(down.set(OWNER, "work", level, "x")).rejects.toThrow("nothing was changed: the audit log could not be written");
    expect((await store.get("work"))?.reviewLevel).toBe(2);
  });

  it.each<[string, Principal]>([
    ["nobody signed in", { kind: "anonymous" }],
    ["a model's credential", { kind: "model_client", id: "mcp" }],
    ["the owner without two-factor sign-in", { kind: "owner", id: "o", twoFactorAt: undefined }],
  ])("is refused to %s", async (_who, principal) => {
    const { levels, store } = setup();
    await expect(levels.set(principal, "acme", 1, "x")).rejects.toThrow();
    expect(store.writes).toBe(0);
  });

  it("outlives a change of the project's other settings, in what the console answers too", async () => {
    const { deps, store, levels } = setup();
    await levels.set(OWNER, "acme", 2, "x");
    expect(await clientChoices(deps).set(OWNER, "acme", undefined, "withdrawn")).toEqual({ project: "acme", dataClass: "confidential", dependencyAllowlist: ["npm:zod"], reviewLevel: 2 });
    expect(await dependencyLists(deps).set(OWNER, "acme", [], "none now")).toEqual({ project: "acme", dataClass: "confidential", reviewLevel: 2 });
    expect((await store.get("acme"))?.reviewLevel).toBe(2);
  });
});

describe("the review level in the console over HTTP", () => {
  interface Reply {
    readonly projects: readonly ProjectRecord[];
    readonly levels: Record<string, number>;
    readonly message: string;
  }
  const read = async (response: Response | undefined): Promise<Reply> => (await (response as Response).json()) as Reply;

  it("shows the level each project's results are reviewed at, and sets one", async () => {
    const { send, post } = setup();
    expect((await read(await send("/console/projects"))).levels).toEqual({ acme: 3, work: 3 });
    const reply = await read(await post({ action: "set_review_level", project: "work", level: "2", reason: "agreed" }));
    expect(reply.levels).toEqual({ acme: 3, work: 2 });
    expect(reply.projects.find((record) => record.project === "work")).toEqual({ project: "work", dataClass: "internal", reviewLevel: 2 });
    expect((await read(await post({ action: "set_review_level", project: "work", level: "", reason: "the plan's own" }))).levels).toEqual({ acme: 3, work: 3 });
  });

  it("shows the level that is used, not the one stored, when the plan was lowered since", async () => {
    const { store, send } = setup();
    await store.setReviewLevel("work", 4);
    expect((await read(await send("/console/projects"))).levels.work).toBe(3);
  });

  it.each([
    ["a level that is no number", { level: "two" }, 400],
    ["a level sent as a number", { level: 2 }, 400],
    ["a level above the plan", { level: "4" }, 409],
    ["no reason", { level: "2", reason: " " }, 400],
  ])("refuses %s, and changes nothing", async (_what, more, status) => {
    const { post, store } = setup();
    expect((await post({ action: "set_review_level", project: "work", reason: "x", ...more })).status).toBe(status);
    expect(store.writes).toBe(0);
  });

  it("offers on the page the plan's levels and no other", async () => {
    const page = await ((await setup({ plan: REVIEW_PLAN }).send("/console")) as Response).text();
    const select = /<select id="levelLevel">(.*?)<\/select>/s.exec(page)?.[1] ?? "";
    expect(select.match(/value="([^"]*)"/g)).toEqual(['value=""', ...REVIEW_PLAN.levels.map((level) => `value="${level}"`)]);
    expect(page).toContain('<table id="levels"');
    expect(page).toContain('act({ action: "set_review_level", project: val("levelProject"), level: $("levelLevel").value, reason: val("levelReason") }');
  });
});

describe("what a run does with its project's level", () => {
  const returns: Executor = { name: "scripted", execute: async () => ({ status: "completed", result: 5, logs: [], truncated: false }) };
  const TRAIL: ReviewTrail = { level: 4, tried: [{ level: 4, service: "openai", outcome: "unreviewed", reason: "cap_spent" }, { level: 2, service: "cloudflare", outcome: "passed" }] };

  async function run(verdict: ReviewVerdict, record: Partial<ProjectRecord> = {}, criteria: readonly string[] = ["It is 5."]) {
    const told: (ReviewLevel | undefined)[] = [];
    let reads = 0;
    const projects = memoryProjectStore([{ project: "work", dataClass: "internal", ...record }]);
    const audit = memoryAuditStore();
    const serve = codeToolService({
      executor: returns,
      requireKnownProject: true,
      writes: "off",
      effectOf: "unchecked",
      policy: memoryPolicyStore([]),
      projects: { get: async (project) => ((reads += 1), projects.get(project)) },
      quotas: memoryQuotaStore(),
      audit,
      upstream: async () => ({}),
      definitionFor: async () => undefined,
      docsFor: async () => undefined,
      meter: meter({ level: "off", sink: memoryMeterSink() }),
      metrics: memoryMetricsSink(),
      control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }),
      now: () => NOW,
      newRunId: () => "run-1",
      review: async (_input, level) => (told.push(level), verdict),
    });
    const output = await serve({ script: "return 5;", project: "work", ...(criteria.length === 0 ? {} : { criteria }) }, { attempts: attemptGate(), providerRoute: "openai_api_business" });
    expect(codeToolOutputSchema.safeParse(output).success).toBe(true);
    const last = JSON.parse(audit.entries.at(-1)?.content ?? "{}") as { review?: ReviewVerdict };
    return { output, told, reads, kept: last.review };
  }

  it("tells the reviewer the project's own level, from the one reading of its record", async () => {
    const set = await run({ outcome: "passed" }, { reviewLevel: 2 });
    expect([set.told, set.reads]).toEqual([[2], 1]);
    expect((await run({ outcome: "passed" })).told).toEqual([undefined]);
  });

  it("names the level and every service asked in the report of a result that was handed over", async () => {
    const { output, kept } = await run({ outcome: "passed", trail: TRAIL });
    expect(output).toMatchObject({ status: "completed", result: 5, report: { verification: "passed", review: TRAIL } });
    expect(kept?.trail).toEqual(TRAIL);
  });

  it("names them also when the result was blocked, and when nobody reviewed it", async () => {
    const blocked: ReviewTrail = { level: 2, tried: [{ level: 2, service: "cloudflare", outcome: "blocked" }] };
    expect((await run({ outcome: "blocked", unmet: [1], trail: blocked })).output).toMatchObject({ status: "error", error: { code: "review_blocked" }, report: { verification: "failed", review: blocked } });
    const none: ReviewTrail = { level: 4, tried: [{ level: 4, service: "openai", outcome: "unreviewed", reason: "cap_spent" }] };
    expect((await run({ outcome: "unreviewed", reason: "reviewer_refused", detail: "budget_exceeded", trail: none })).output).toMatchObject({ status: "completed", report: { verification: "unreviewed", review: none } });
    const fixed: ReviewTrail = { level: 1, tried: [] };
    expect((await run({ outcome: "unreviewed", reason: "fixed_checks_only", trail: fixed })).output).toMatchObject({ status: "completed", report: { verification: "unreviewed", review: fixed } });
  });

  it("says nothing of a review where none was due: a run without criteria", async () => {
    const { output, told } = await run({ outcome: "passed", trail: TRAIL }, {}, []);
    expect(told).toEqual([]);
    expect(output.status === "completed" && Object.hasOwn(output.report, "review")).toBe(false);
  });
});

describe("the contract (1.12.0)", () => {
  const report = { runId: "r", scriptHash: "0".repeat(64), callsByTool: {}, recordsRead: 0, recordsWritten: 0, errors: [], retries: 0, assertions: { passed: 0, failed: 0 }, sideEffects: [], verification: "unreviewed", durationMs: 0 };

  it("has a version of its own, and a report without the new field is still a report", () => {
    expect(CONTRACT_VERSION).toBe("1.12.0");
    expect(runReportSchema.safeParse(report).success).toBe(true);
  });

  it.each([
    ["a level there is not", { level: 5, tried: [] }],
    ["a service in free words", { level: 4, tried: [{ level: 4, service: "somebody", outcome: "passed" }] }],
    ["a reason in free words", { level: 4, tried: [{ level: 4, service: "openai", outcome: "unreviewed", reason: "the provider said no" }] }],
    ["anything more", { level: 1, tried: [], note: "x" }],
  ])("takes no %s", (_what, review) => {
    expect(runReportSchema.safeParse({ ...report, review }).success).toBe(false);
  });
});
