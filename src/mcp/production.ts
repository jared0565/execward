/**
 * The MCP server as production serves it (task 2.1.2, FR-25, FR-10).
 *
 * Sign-in is Cloudflare Access, as for the console, by the project owner's
 * decision on 2026-11-24. The MCP address has its own Access application.
 * A CLI signs the owner in through a browser; Access gives the CLI a token
 * that works only for this address, checks it on every request, and hands the
 * Worker `ctx.access`. The Worker never sees the CLI's token and never passes
 * any token on.
 *
 * What is checked here, each failing closed:
 * - The request came to the MCP address and to the MCP path.
 * - It did not come from a web page. A CLI sends no `Origin`; a page does.
 * - Access authenticated it for the MCP application, not for the console or
 *   anything else: the audiences differ, so a sign-in to one is not a sign-in
 *   to the other, in either direction.
 * - The person is the owner. A service token is refused.
 *
 * What Access does not give, and ExecWard does instead: there are no
 * permission levels in the sign-in. What a client may do is decided by the
 * policy table on every call. See docs/decisions/2.1.2-cli-sign-in.md.
 */
import { auditLog, d1AuditStore, type AuditDatabase } from "../audit/log";
import { providerCeiling } from "../broker/exposure";
import { d1PolicyStore, type D1Like } from "../broker/policy-store";
import { directTools, wantsDirectTools, type DirectTool } from "../code-tool/direct";
import type { PolicyRecord } from "../contracts/policy";
import { githubUpstream } from "../connectors/github";
import { githubAllPins, githubToolEffect, githubWriteSend, githubWriteTargets } from "../connectors/github-writes";
import { githubAppToken, type GithubAppSettings } from "../connectors/github-app";
import { principalFromAccess, type AccessContext } from "../console/access";
import type { WorkerLoader } from "../executor/dynamic-worker";
import { meter, type MeterSink } from "../meter/meter";
import { alertingSink, type AlertDeps } from "../metrics/alerts";
import { logMetricsSink } from "../metrics/metrics";
import { bindingMailer, CONSOLE_URL } from "../console/mailer";
import { outboundFetch } from "../net/outbound";
import { registry } from "../registry/registry";
import { codeToolService, type CodeToolService, type WritesWiring } from "../service";
import { commitChangeSet, type CommitDeps, type CommitOutcome } from "../broker/commit";
import { ownerGrant, ownerProject } from "../broker/own-projects";
import { grantedDoor, type WriteDoor } from "../broker/write-door";
import { quotaWriteLedger } from "../broker/write-ledger";
import { callGate } from "../console/control";
import { heldWritesLookup } from "../console/held-writes";
import { attemptKey, callerAttemptGates } from "../code-tool/stored-attempts";
import type { AttemptGate } from "../code-tool/attempts";
import { blockChangedTool, escalationQueue, triggerFor, type HeldSetCommitter } from "../console/escalations";
import { d1AttemptStore, d1ControlStore, d1EscalationStore, d1ProjectStore, d1QuotaStore, d1SettingsSeenStore, d1StatsStore, type StateDatabase } from "../storage/d1-stores";
import { productionReviewer } from "../verify/production";
import { quotaNetSavingStore } from "../meter/net-saving";
import { statsRowOf } from "../meter/stats";
import { switchNotices } from "./switch-notice";
import { mcpAdapter, MCP_PATH } from "./adapter";

/** The one address the MCP server answers at. */
export const MCP_HOST = "mcp.execward.com";

export interface McpEnv {
  readonly LOADER: unknown;
  readonly DB: unknown;
  readonly MCP_ACCESS_AUD?: string;
  readonly OWNER_EMAIL?: string;
  /** The email binding (task 1.6.7). Without it and the owner's address, alerts are logged and not emailed. */
  readonly EMAIL?: unknown;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_INSTALLATION_ID?: string;
  readonly GITHUB_APP_PRIVATE_KEY?: string;
  /** The key verification's own model calls use (task 2.2.1). Without it, nothing is reviewed. */
  readonly VERIFY_OPENAI_API_KEY?: string;
}

/**
 * The GitHub App's settings as the latest request's environment gives them, and the one
 * token source that reads them. The source lives as long as this isolate, so an
 * installation token is minted about once an hour and not once a request.
 */
let githubSettings: GithubAppSettings = { appId: undefined, installationId: undefined, privateKeyPem: undefined };
const githubToken = githubAppToken({ settings: () => githubSettings, fetch: outboundFetch(), now: () => Date.now() });

/** The GitHub credential for this deployment: a token minted from the App's settings, or none. */
export function githubTokenFor(env: McpEnv): () => Promise<string | undefined> {
  githubSettings = { appId: env.GITHUB_APP_ID, installationId: env.GITHUB_APP_INSTALLATION_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY };
  return githubToken;
}

/** Each run's token estimate, as one line in the platform's log, beside its metric line. */
const logMeterSink: MeterSink = {
  async write(record) {
    try {
      console.log({ event: "execward_meter", ...record });
    } catch {
      // A lost line never fails a run.
    }
  },
};

/** The header a CLI's config sets to say which model it is running (task 2.1.6). */
export const MODEL_HEADER = "x-execward-model";
export const SESSION_HEADER = "mcp-session-id";
/** The header a CLI's config may set to name itself. Without it, the name is taken from `User-Agent`. */
export const CLIENT_HEADER = "x-execward-client";

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

/**
 * What the calling CLI says about itself, for grouping reports (task 2.1.6). MCP
 * requests carry no model field, so each CLI's own config passes the name in a header.
 *
 * These are the client's own words, unchecked. They label a report line and decide
 * nothing: not who the caller is, not what it may read. A value that is not a plain
 * short name is dropped.
 */
export function callerLabels(request: Request): Record<string, string> {
  const labels: Record<string, string> = {};
  // A client that keeps a session says so with the MCP session header. Most do not: this server issues none.
  const session = request.headers.get(SESSION_HEADER)?.trim();
  if (session !== undefined && LABEL.test(session)) labels.session = session;
  const model = request.headers.get(MODEL_HEADER)?.trim();
  if (model !== undefined && LABEL.test(model)) labels.model = model;
  // "claude-code/2.1.0 (...)" gives "claude-code".
  const client = request.headers.get(CLIENT_HEADER)?.trim() ?? request.headers.get("user-agent")?.trim().split(/[\s/]/)[0];
  if (client !== undefined && LABEL.test(client)) labels.client = client;
  return labels;
}

/** What production's alerts need: the email binding when it is set up, and the shared counters. */
export function productionAlerts(env: McpEnv, now: () => number): AlertDeps {
  const mailer = bindingMailer(env.EMAIL, env.OWNER_EMAIL);
  return { ...(mailer === undefined ? {} : { mailer }), baseUrl: CONSOLE_URL, counts: d1QuotaStore(env.DB as StateDatabase), now };
}

/**
 * Recording a script's writes, on the production database (task 3.1.3). Only a project in
 * `OWNER_PROJECTS` may write. A set that needs the owner is put in the owner's queue, held
 * for the signed-in user; the same user, in the same project, can ask what became of it.
 */
export function productionWrites(env: McpEnv, now: () => number): WritesWiring {
  const db = env.DB as StateDatabase & AuditDatabase;
  const escalations = d1EscalationStore(db);
  const lookup = heldWritesLookup(escalations, now);
  return {
    projectMayWrite: (project) => ownerProject(project),
    async hold(held, user) {
      const queue = escalationQueue({ store: escalations, control: d1ControlStore(db), audit: auditLog(d1AuditStore(db), now), now, newId: () => crypto.randomUUID() });
      const item = await queue.raise({
        trigger: "tier2_action",
        project: held.project,
        runId: held.runId,
        report: held.report,
        changeSet: { hash: held.hash, writes: held.writes, ...(held.newDependencies ? { newDependencies: held.newDependencies } : {}) },
        heldFor: { user },
        // Every check passed, or the set would not have been held. Where each call goes is the owner's to read.
        context: { everyCheckPassed: true },
      });
      return item.id;
    },
    heldWrites: (id, asker) => lookup(id, asker),
    door: (project) => productionWriteDoor(project),
  };
}

/**
 * The door one project's writes go through in production: GitHub's own door for writes
 * (not the one for reads), and the project's grant from the source. A project with no
 * grant is refused every write.
 */
export function productionWriteDoor(project: string): WriteDoor {
  // GitHub's own door for writes (src/connectors/github-writes.ts), through the guarded fetch.
  const connector = { token: githubToken, fetch: outboundFetch() };
  return grantedDoor(ownerGrant(project), githubWriteSend(connector), githubWriteTargets(connector));
}

/**
 * Sends a held set the owner approved in the console (tasks 3.1.4 and 3.1.3). Everything is
 * read again now: whether the project may still write, what its client has asked for, each
 * tool's record and definition, the owner's switches, the record of writes already sent.
 * It never throws.
 */
export function productionHeldSetCommitter(env: McpEnv, now: () => number): HeldSetCommitter {
  const db = env.DB as StateDatabase & AuditDatabase;
  const dropped = (why: string): CommitOutcome => ({ status: "dropped", error: { code: "policy_denied", message: `the change set was dropped and nothing was written: ${why}` } });
  return async (held) => {
    let deps: CommitDeps;
    try {
      // The list may have changed since the set was held. Nothing below is reached for a project off it.
      if (!ownerProject(held.project)) return dropped("this project's runs may not write");
      const project = await d1ProjectStore(db).get(held.project);
      if (project === undefined) return dropped("the project has no record");
      if (project.clientChoice?.aiUse === "off") return dropped("the project's client has asked for no AI use");
      githubSettings = { appId: env.GITHUB_APP_ID, installationId: env.GITHUB_APP_INSTALLATION_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY };
      const pins = await githubAllPins();
      const pinned = registry({ pins, current: async (path) => pins.find((pin) => pin.path === path)?.definition });
      deps = {
        store: d1PolicyStore(env.DB as D1Like),
        door: productionWriteDoor(held.project),
        definitionFor: (record) => pinned.definitionFor(record),
        // Read from the database each time it is asked: an approval is rare, and a switch thrown a moment ago must count.
        control: callGate(d1ControlStore(db), held.project),
        ledger: quotaWriteLedger(d1QuotaStore(db), { project: held.project, runId: held.runId }, now),
      };
    } catch {
      // Nothing has been sent: every line above only reads.
      return dropped("what is needed to send it could not be read");
    }
    return commitChangeSet(held.writes, deps, { hash: held.hash });
  };
}

/** The code tool with every store on the production database. */
export async function productionService(env: McpEnv, now: () => number, labels: Readonly<Record<string, string>> = {}): Promise<CodeToolService> {
  const db = env.DB as StateDatabase & AuditDatabase;
  // Loaded when first needed: the sandbox module exists only inside the Workers runtime.
  const { dynamicWorkerExecutor } = await import("../executor/dynamic-worker");
  githubSettings = { appId: env.GITHUB_APP_ID, installationId: env.GITHUB_APP_INSTALLATION_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY };
  // The GitHub tools' definitions are pinned from this build. Which of them may be called is the policy table's say.
  const pins = await githubAllPins();
  const pinned = registry({ pins, current: async (path) => pins.find((pin) => pin.path === path)?.definition });
  return codeToolService({
    executor: dynamicWorkerExecutor(env.LOADER as WorkerLoader),
    policy: d1PolicyStore(env.DB as D1Like),
    projects: d1ProjectStore(db),
    // Here the project's name is the calling model's own word, so only a project on record is run.
    requireKnownProject: true,
    // Task 3.1.3: on for the owner's own projects only (src/broker/own-projects.ts). No tool on
    // production's list writes, and the GitHub connector sends only GET, so nothing is written yet.
    writes: productionWrites(env, now),
    quotas: d1QuotaStore(db),
    audit: d1AuditStore(db),
    control: d1ControlStore(db),
    // GitHub, read-only, through the guarded fetch. Until the App's three settings are stored, every call
    // fails with "no credential"; until a tool is in the policy table, no call gets this far.
    upstream: githubUpstream({ token: githubToken, fetch: outboundFetch() }),
    // The connector's own word on what each tool does: a record cannot make a write into a read.
    effectOf: githubToolEffect,
    definitionFor: (record) => pinned.definitionFor(record),
    docsFor: (path) => pinned.docsFor(path),
    // No level named: the default, summary since Gate 1.
    meter: meter({ sink: logMeterSink, ...(Object.keys(labels).length === 0 ? {} : { labels }) }),
    // Task 3.1.10: a run that ends on one of five codes also raises an alert. The line is always
    // logged; the email is sent at most once an hour for each kind.
    metrics: alertingSink(logMetricsSink(), productionAlerts(env, now)),
    now,
    newRunId: () => crypto.randomUUID(),
    // FR-48: the reviewer, on its own key, host list and budget. With no key stored it is refused
    // before anything is sent, and results stay `unreviewed`.
    // The net saving after verification, by kind of run, for the owner's console (task 2.2.5).
    // And one row per run for the stats report (task 2.3.1). Each is kept apart: one failing does not lose the other.
    netSaving: async (entry) => {
      await Promise.allSettled([quotaNetSavingStore(d1QuotaStore(db)).add(entry, now()), d1StatsStore(db).write(statsRowOf(entry.record, now(), entry.verification))]);
    },
    // While the daily check has the reviewer switched off (task 2.2.4), it is not asked either.
    // Which reviewer is asked depends on the project's review level (task 4.2.7).
    review: productionReviewer({ env, quotas: d1QuotaStore(db), now }).forRuns.review,
    // FR-43: a critical figure that does not match goes to the owner's queue, and the result is held.
    async onCrossCheckDisagreement(held) {
      const queue = escalationQueue({ store: d1EscalationStore(db), control: d1ControlStore(db), audit: auditLog(d1AuditStore(db), now), now, newId: () => crypto.randomUUID() });
      // The server's own working is the deterministic result the menu's recommendation asks about.
      const item = await queue.raise({ trigger: "cross_check_disagreement", project: held.project, runId: held.runId, report: held.report, figures: held.figures, context: { deterministicResultExists: true } });
      return item.id;
    },
  });
}

/**
 * Where one caller stands in one project: failed runs in a row, kept in the database
 * because each request may reach a different copy of the Worker (task 2.1.5). A
 * closure goes to the owner's queue, and reopens when the owner deals with it. A
 * security failure closes every project to the caller, not only the one it happened in.
 */
export function productionAttempts(env: McpEnv, callerId: string, now: () => number): (project: string) => Promise<AttemptGate> {
  const db = env.DB as StateDatabase & AuditDatabase;
  const escalations = d1EscalationStore(db);
  const queue = escalationQueue({ store: escalations, control: d1ControlStore(db), audit: auditLog(d1AuditStore(db), now), now, newId: () => crypto.randomUUID() });
  const store = d1AttemptStore(db);
  const stillOpen = async (id: string): Promise<boolean> => {
    const item = await escalations.get(id);
    return item !== undefined && item.status === "open" && (item.expiresAt === null || item.expiresAt > now());
  };
  // A security failure in one project closes every project to this caller (./stored-attempts.ts).
  return callerAttemptGates(
    {
      store,
      now,
      async raise(project, escalation) {
        const trigger = triggerFor(escalation);
        if (trigger === undefined) return undefined;
        // The tool's name comes from the broker as a field, never out of the error's words. With it
        // the queue can block a tool whose definition changed, as its item says it has.
        return (await queue.raise({ trigger, project, runId: escalation.runId, error: escalation.error, ...(escalation.tool === undefined ? {} : { context: { toolPath: escalation.tool } }) })).id;
      },
      // Every changed definition blocks its tool, not only the one whose run tells the owner.
      onChangedDefinition: (tool) => blockChangedTool({ control: d1ControlStore(db), audit: auditLog(d1AuditStore(db), now) }, tool, "definition changed"),
      stillOpen,
    },
    callerId,
  );
}

/**
 * Whether the policy table lists a tool that writes and that a script may call. It decides
 * what a client is told about the `code` tool, and nothing else: whether a write is
 * recorded is the broker's say for each run. A table that cannot be read answers no; the
 * run that follows is then refused anyway.
 */
export async function writeToolListed(records: () => Promise<readonly PolicyRecord[]>): Promise<boolean> {
  try {
    return (await records()).some((record) => record.tier !== 0 && record.callerRule !== "direct");
  } catch {
    return false;
  }
}

/**
 * The looking-around tools to list beside `code`, for a client that says it runs a model
 * the guard is for (task 2.1.9). For anyone else, and when the policy table cannot be
 * read, none: the code tool is then the only tool, as before.
 *
 * The model's name is the client's own word. Saying "haiku" gains nothing a script could
 * not already do: each direct call is run as a script, under the same checks.
 */
export async function productionDirectTools(model: string | undefined, records: () => Promise<readonly PolicyRecord[]>): Promise<readonly DirectTool[]> {
  if (!wantsDirectTools(model)) return [];
  try {
    const pins = await githubAllPins();
    // The route is not known from sign-in, so the most cautious ceiling applies, as for a run.
    return directTools(await records(), (path) => pins.find((pin) => pin.path === path)?.definition, providerCeiling("unknown"));
  } catch {
    return [];
  }
}

function refused(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}

/**
 * Answers a request that came to the MCP address. `service` is passed in by
 * tests; production builds it from the environment.
 */
export async function mcpResponse(
  request: Request,
  env: McpEnv,
  access: AccessContext | undefined,
  now: () => number,
  service?: CodeToolService,
  attemptsFor?: (callerId: string) => (project: string) => Promise<AttemptGate>,
  /** Only tests pass this. Production reads the policy table. */
  policyRecords?: () => Promise<readonly PolicyRecord[]>,
): Promise<Response> {
  if (new URL(request.url).pathname !== MCP_PATH) return refused(404, "not_found");
  // A web page must never be able to drive the tool with the owner's sign-in.
  if (request.headers.has("origin")) return refused(403, "browser_requests_refused");
  const principal = await principalFromAccess(access, { audience: env.MCP_ACCESS_AUD, ownerEmail: env.OWNER_EMAIL });
  if (principal.kind !== "owner") return refused(401, "sign_in_required");
  // Which provider the client's model runs on is not known from sign-in (task 2.1.6), so the most cautious route applies.
  // With a service passed in and no count, a test is running: each call is then counted alone.
  const attempts = attemptsFor?.(principal.id) ?? (service === undefined ? productionAttempts(env, principal.id, now) : undefined);
  // In production the caller is also told when a switch changed since their last call in the project.
  const db = env.DB as StateDatabase;
  const noticesFor =
    service === undefined ? (project: string) => switchNotices({ store: d1SettingsSeenStore(db), control: d1ControlStore(db), now }, attemptKey(principal.id, project), project) : undefined;
  const labels = callerLabels(request);
  // The policy table is read at most once for this request, for both questions asked of it.
  let read: Promise<readonly PolicyRecord[]> | undefined;
  const records = (): Promise<readonly PolicyRecord[]> => (read ??= (policyRecords ?? (() => d1PolicyStore(env.DB as D1Like).list()))());
  const listed = await productionDirectTools(labels.model, records);
  const writesListed = await writeToolListed(records);
  return mcpAdapter({ service: service ?? (await productionService(env, now, labels)) }).serve(request, {
    providerRoute: "unknown",
    // Who a held set of writes is held for: the signed-in owner, as Access gave it.
    user: principal.id,
    ...(listed.length === 0 ? {} : { directTools: listed }),
    ...(writesListed ? { writesListed: true } : {}),
    ...(attempts === undefined ? {} : { attemptsFor: attempts }),
    ...(noticesFor === undefined ? {} : { noticesFor }),
    // Production only: with a service passed in, a test decides what its service knows.
    ...(service === undefined ? { projectKnown: async (project: string) => (await d1ProjectStore(db as StateDatabase & AuditDatabase).get(project)) !== undefined } : {}),
  });
}
