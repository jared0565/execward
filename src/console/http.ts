/**
 * The owner console over HTTP (tasks 1.6.1, 1.6.2, 1.6.3, 1.6.5; FR-49).
 *
 * Three addresses: the page, the current state, and one for actions. Each
 * goes through `ownerConsole`, which refuses anyone but the owner with recent
 * two-factor sign-in. This file adds what a browser needs on top: an action
 * must come from the console's own page, and the page may load nothing from
 * anywhere else.
 */
import { repositoryName, type WriteCheckResult } from "../connectors/github-write-check";
import type { NetSavingReport } from "../meter/net-saving";
import type { StatsReport } from "../meter/stats";
import { renderArguments } from "../broker/change-set";
import { DependencyListError, typedDependencyList } from "../broker/dependency-list";
import type { ClientChoice, ProjectRecord } from "../broker/exposure";
import { MAX_WRITE_TARGETS } from "../broker/write-door";
import { DATA_CLASSES, type DataClass } from "../contracts/policy";
import { REVIEW_LEVELS } from "../contracts/review";
import type { ClientChoices } from "./client-choice";
import { ConsoleAccessError, ConsoleChangeError, type OwnerConsole, type Principal } from "./console";
import type { ControlState } from "./control";
import type { DependencyLists } from "./dependency-list";
import type { EscalationItem, EscalationQueue } from "./escalations";
import { TEST_EMAIL } from "./mailer";
import type { Mailer } from "./notify";
import { consolePage } from "./page";
import type { ReviewLevels } from "./review-level";

export const CONSOLE_PATH = "/console";
/** A header a page on another site cannot add to a request without the browser asking first. */
export const CONSOLE_HEADER = "x-execward-console";
const MAX_BODY_CHARS = 4000;
const MAX_FIELD_CHARS = 200;
/** A typed list of package names. The whole request may be 4,000 characters. */
const MAX_NAMES_CHARS = 3000;

/**
 * What the page is given about a queue item: enough to decide, and no more. The run's
 * report and the error's own text stay in the audit log; they can hold a client's data.
 */
export interface QueueItemView {
  readonly id: string;
  readonly trigger: string;
  readonly project: string;
  readonly createdAt: number;
  readonly urgent: boolean;
  readonly expiresAt: number | null;
  /** When the owner chose to keep it as it is. The item stays open until a choice that closes it. */
  readonly acknowledgedAt?: number;
  readonly errorCode?: string;
  readonly toolPath?: string;
  /** For a cross-check disagreement: the figures, with what the script said and what the server got. */
  readonly figures?: readonly { readonly name: string; readonly op: string; readonly rows: number; readonly declared: number; readonly recomputed: number; readonly agrees: boolean }[];
  /**
   * For a held change set: every write exactly as it will be sent (FR-11). This is the one
   * place the page is given what a run wrote, because the owner cannot approve a call they
   * have not read. The arguments are the broker's rendering of the stored text (FR-30).
   */
  readonly changeSet?: {
    /** Sent back with an approval, so that what was read is what is approved. */
    readonly hash: string;
    readonly writes: readonly { readonly index: number; readonly path: string; readonly server: string; readonly tool: string; readonly tier: number; readonly arguments: string; readonly targets: readonly string[] }[];
    /** The dependencies the set adds or changes, kept only if they are plain package names. */
    readonly newDependencies?: readonly string[];
  };
  readonly safeAction: string;
  readonly recommended: { readonly optionId: string; readonly rule: string };
  readonly options: readonly { readonly id: string; readonly label: string; readonly effect: string; readonly reversible: boolean; readonly needsReason: boolean }[];
}

/** The projects, and the level each one's results are reviewed at within the plan, whatever level is stored. */
function projectsView(deps: { readonly reviewLevels?: ReviewLevels }, projects: readonly ProjectRecord[]) {
  const { reviewLevels } = deps;
  return { projects, ...(reviewLevels === undefined ? {} : { levels: Object.fromEntries(projects.map((record) => [record.project, reviewLevels.levelOf(record)])) }) };
}

/** A target as the door for writes names one: a kind and a number or plain name, such as `github:repository:12`. */
const PLAIN_TARGET = /^[a-z0-9-]{1,30}:[a-z0-9-]{1,30}:[A-Za-z0-9._-]{1,100}$/;

/**
 * What a held write would change, for the owner to read (a note in the review of the door
 * for writes). The door worked the targets out; the page is still given only ones that are
 * plain, so a stored set cannot put other text in front of the owner. One that is not is
 * shown as that, never left out: the owner must not read a shorter list than the write has.
 */
export function shownTargets(targets: unknown): string[] {
  if (!Array.isArray(targets)) return [];
  const shown: string[] = [];
  for (let at = 0; at < targets.length && at < MAX_WRITE_TARGETS; at += 1) {
    const target: unknown = targets[at];
    shown.push(typeof target === "string" && PLAIN_TARGET.test(target) ? target : "(a target that cannot be shown)");
  }
  if (targets.length > MAX_WRITE_TARGETS) shown.push("(and more than a write may have)");
  return shown;
}

export function queueItemView(item: EscalationItem): QueueItemView {
  return {
    id: item.id,
    trigger: item.trigger,
    project: item.project,
    createdAt: item.createdAt,
    urgent: item.urgent,
    expiresAt: item.expiresAt,
    ...(item.acknowledgedAt === undefined ? {} : { acknowledgedAt: item.acknowledgedAt }),
    ...(item.error === undefined ? {} : { errorCode: item.error.code }),
    ...(item.context.toolPath === undefined ? {} : { toolPath: item.context.toolPath }),
    ...(item.figures === undefined ? {} : { figures: item.figures.map((figure) => ({ name: figure.name, op: figure.op, rows: figure.rows, declared: figure.declared, recomputed: figure.recomputed, agrees: figure.agrees })) }),
    ...(item.changeSet === undefined
      ? {}
      : {
          changeSet: {
            hash: item.changeSet.hash,
            writes: item.changeSet.writes.map((write) => ({ index: write.index, path: write.path, server: write.server, tool: write.tool, tier: write.tier, arguments: renderArguments(write.argsJson), targets: shownTargets(write.targets) })),
            ...(item.changeSet.newDependencies?.length ? { newDependencies: item.changeSet.newDependencies.filter((name) => /^npm:[a-z0-9@/._-]{1,214}$/.test(name)).slice(0, 50) } : {}),
          },
        }),
    safeAction: item.safeAction,
    recommended: item.recommended,
    options: item.options.map((option) => ({ id: option.id, label: option.label, effect: option.effect, reversible: option.reversible, needsReason: option.needsReason === true })),
  };
}

export interface ConsoleHttpDeps {
  readonly console: OwnerConsole;
  /** The escalation queue (tasks 1.6.6, 1.6.9). Without it the console has no queue address. */
  readonly queue?: EscalationQueue;
  /** Sends the link-only emails (task 1.6.7). Absent when email is not set up. */
  readonly mailer?: Mailer;
  /** Tries one write with the GitHub credential, which GitHub must refuse (task 2.1.10). */
  readonly githubWriteCheck?: (owner: string, repo: string) => Promise<WriteCheckResult>;
  /** The net saving after verification, by kind of run (task 2.2.5). Without it the console has no saving address. */
  readonly netSaving?: () => Promise<NetSavingReport>;
  /** The stats report: runs by session, project, client and model (task 2.3.1). Without it the console has no stats address. */
  readonly stats?: () => Promise<StatsReport>;
  /** What each project's client has asked for (task G.13). Without it the console has no projects address. */
  readonly clientChoices?: ClientChoices;
  /** The dependencies each project may add (task 3.2.2). The projects address, which lists them, comes with `clientChoices`. */
  readonly dependencyLists?: DependencyLists;
  /** The review level of each project (task 4.2.7). It too is listed at the projects address. */
  readonly reviewLevels?: ReviewLevels;
  readonly principal: Principal;
  /** A fresh random value per response, for the page's one script and one style block. */
  readonly nonce: () => string;
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    ...extra,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: headers({ "content-type": "application/json; charset=utf-8", "content-security-policy": "default-src 'none'" }) });
}

function refused(error: unknown): Response {
  if (error instanceof ConsoleAccessError) return json({ error: "forbidden", message: error.message }, 403);
  if (error instanceof ConsoleChangeError) return json({ error: "not_changed", message: error.message }, 409);
  // Anything else is ours. Its text is not for the browser.
  return json({ error: "failed", message: "the console could not do that" }, 500);
}

class BadRequest extends Error {}

function field(body: Record<string, unknown>, name: string, { required = true }: { required?: boolean } = {}): string {
  const value = body[name];
  if (value === undefined && !required) return "";
  if (typeof value !== "string") throw new BadRequest(`"${name}" must be text`);
  const text = value.trim();
  if (required && text === "") throw new BadRequest(`"${name}" is required`);
  if (text.length > MAX_FIELD_CHARS) throw new BadRequest(`"${name}" is too long`);
  return text;
}

async function act(console_: OwnerConsole, principal: Principal, body: Record<string, unknown>): Promise<ControlState> {
  const action = field(body, "action");
  switch (action) {
    case "kill":
      return console_.kill(principal, field(body, "reason", { required: false }));
    case "clear_kill":
      return console_.clearKill(principal, field(body, "reason"));
    case "code_mode_on":
      return console_.setCodeMode(principal, true);
    case "code_mode_off":
      return console_.setCodeMode(principal, false);
    case "complete_onboarding": {
      const profile = field(body, "profile");
      if (profile !== "lightweight" && profile !== "formal") throw new BadRequest("choose a governance profile: lightweight or formal");
      // Every other onboarding field keeps its safe default from here.
      return console_.completeOnboarding(principal, { profile });
    }
    case "pause_project":
      return console_.pauseProject(principal, field(body, "project"), field(body, "reason"));
    case "resume_project":
      return console_.resumeProject(principal, field(body, "project"), field(body, "reason"));
    case "block_tool":
      return console_.blockTool(principal, field(body, "tool"), field(body, "reason"));
    case "unblock_tool":
      return console_.unblockTool(principal, field(body, "tool"), field(body, "reason"));
    default:
      throw new BadRequest("that is not a console action");
  }
}

const WRITE_CHECK_MESSAGES: Record<WriteCheckResult["outcome"], string> = {
  refused: "GitHub refused the write. The credential can only read.",
  accepted: "WARNING: GitHub ACCEPTED the write. The credential's permissions are wrong. Fix them on GitHub now.",
  no_credential: "There is no GitHub credential to try with.",
  inconclusive: "No answer either way. Check that the repository is one the GitHub App is installed on.",
};

/** Why a request to change something did not come from the console's own page, or `undefined` when it did. */
function notFromThePage(request: Request, url: URL): string | undefined {
  if (request.headers.get("origin") !== url.origin) return "the request did not come from the console";
  if (request.headers.get(CONSOLE_HEADER) !== "1") return "the request did not come from the console";
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "the request must be JSON";
  return undefined;
}

/** Answers a request under `/console`, or returns `undefined` when the address is not the console's. */
export async function consoleResponse(request: Request, deps: ConsoleHttpDeps): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== CONSOLE_PATH && !path.startsWith(`${CONSOLE_PATH}/`)) return undefined;

  try {
    if (path === CONSOLE_PATH && request.method === "GET") {
      // The gate comes first: the page is not shown to anyone who could not use it.
      await deps.console.state(deps.principal);
      const nonce = deps.nonce();
      const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      return new Response(consolePage(nonce, deps.reviewLevels?.choices), { headers: headers({ "content-type": "text/html; charset=utf-8", "content-security-policy": policy }) });
    }
    if (path === `${CONSOLE_PATH}/state` && request.method === "GET") {
      return json({ state: await deps.console.state(deps.principal) });
    }
    if (path === `${CONSOLE_PATH}/queue` && request.method === "GET" && deps.queue !== undefined) {
      const items = await deps.queue.list(deps.principal);
      return json({ items: items.map(queueItemView), proposals: await deps.queue.proposals(deps.principal) });
    }
    if (path === `${CONSOLE_PATH}/saving` && request.method === "GET" && deps.netSaving !== undefined) {
      // The gate comes first, as for the page: the figures are the owner's.
      await deps.console.state(deps.principal);
      return json({ saving: await deps.netSaving() });
    }
    if (path === `${CONSOLE_PATH}/stats` && request.method === "GET" && deps.stats !== undefined) {
      await deps.console.state(deps.principal);
      return json({ stats: await deps.stats() });
    }
    if (path === `${CONSOLE_PATH}/projects` && request.method === "GET" && deps.clientChoices !== undefined) {
      return json(projectsView(deps, await deps.clientChoices.list(deps.principal)));
    }
    if (path === `${CONSOLE_PATH}/action` && request.method === "POST") {
      // Who is asking is settled before anything the request carries is read.
      await deps.console.state(deps.principal);
      const problem = notFromThePage(request, url);
      if (problem !== undefined) return json({ error: "forbidden", message: problem }, 403);
      const text = await request.text();
      if (text.length > MAX_BODY_CHARS) return json({ error: "bad_request", message: "the request is too long" }, 400);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ error: "bad_request", message: "the request is not JSON" }, 400);
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return json({ error: "bad_request", message: "the request is not a JSON object" }, 400);
      const sent = body as Record<string, unknown>;
      if (sent.action === "resolve" && deps.queue !== undefined) {
        // The owner's choice on a queue item. The queue checks the principal again and applies the choice.
        // For a held change set the page also sends the hash of the set it showed (FR-30).
        const resolved = await deps.queue.resolve(
          deps.principal,
          field(sent, "id"),
          field(sent, "option"),
          field(sent, "reason", { required: false }) || undefined,
          field(sent, "hash", { required: false }) || undefined,
        );
        const result = resolved.changeSet?.result;
        return json({ state: await deps.console.state(deps.principal), resolved: { id: resolved.id, status: resolved.status, ...(result === undefined ? {} : { changeSet: result }) } });
      }
      if (sent.action === "set_client_choice") {
        if (deps.clientChoices === undefined) return json({ error: "not_changed", message: "client choices are not set up" }, 409);
        const aiUse = field(sent, "aiUse");
        if (aiUse !== "on" && aiUse !== "off") throw new BadRequest('"aiUse" must be "on" or "off"');
        const limit = field(sent, "limit", { required: false });
        if (limit !== "" && !DATA_CLASSES.includes(limit as DataClass)) throw new BadRequest('"limit" must be a data class, or left empty');
        // AI use on with no limit is no choice at all: the record goes back to having none.
        const choice: ClientChoice | undefined = aiUse === "on" && limit === "" ? undefined : { aiUse, ...(limit === "" ? {} : { limit: limit as DataClass }) };
        await deps.clientChoices.set(deps.principal, field(sent, "project"), choice, field(sent, "reason"));
        return json({ state: await deps.console.state(deps.principal), ...projectsView(deps, await deps.clientChoices.list(deps.principal)) });
      }
      if (sent.action === "set_dependency_list") {
        if (deps.dependencyLists === undefined || deps.clientChoices === undefined) return json({ error: "not_changed", message: "dependency lists are not set up" }, 409);
        // Longer than other fields: a list of names. Still well inside the request's own limit.
        const typed = sent.names;
        if (typeof typed !== "string") throw new BadRequest('"names" must be text');
        if (typed.length > MAX_NAMES_CHARS) throw new BadRequest('"names" is too long');
        let names: readonly string[];
        try {
          names = typedDependencyList(typed);
        } catch (error) {
          throw new BadRequest(error instanceof DependencyListError ? error.message : '"names" is not a list of package names');
        }
        await deps.dependencyLists.set(deps.principal, field(sent, "project"), names, field(sent, "reason"));
        return json({ state: await deps.console.state(deps.principal), ...projectsView(deps, await deps.clientChoices.list(deps.principal)) });
      }
      if (sent.action === "set_review_level") {
        if (deps.reviewLevels === undefined || deps.clientChoices === undefined) return json({ error: "not_changed", message: "review levels are not set up" }, 409);
        // Left empty, the project goes back to the plan's standard level.
        const typed = field(sent, "level", { required: false });
        const level = REVIEW_LEVELS.find((one) => String(one) === typed);
        if (typed !== "" && level === undefined) throw new BadRequest('"level" must be a review level, or left empty');
        await deps.reviewLevels.set(deps.principal, field(sent, "project"), level, field(sent, "reason"));
        return json({ state: await deps.console.state(deps.principal), ...projectsView(deps, await deps.clientChoices.list(deps.principal)) });
      }
      if (sent.action === "test_email") {
        if (deps.mailer === undefined) return json({ error: "not_changed", message: "email is not set up" }, 409);
        try {
          await deps.mailer.send(TEST_EMAIL);
        } catch {
          return json({ error: "not_sent", message: "the email could not be sent" }, 502);
        }
        return json({ state: await deps.console.state(deps.principal), sent: true });
      }
      if (sent.action === "github_write_check") {
        if (deps.githubWriteCheck === undefined) return json({ error: "not_changed", message: "GitHub is not connected" }, 409);
        const name = repositoryName(field(sent, "repository"));
        if (name === undefined) throw new BadRequest('the repository must be written as "owner/name"');
        const result = await deps.githubWriteCheck(name.owner, name.repo);
        return json({ state: await deps.console.state(deps.principal), writeCheck: result, message: WRITE_CHECK_MESSAGES[result.outcome] });
      }
      return json({ state: await act(deps.console, deps.principal, sent) });
    }
  } catch (error) {
    if (error instanceof BadRequest) return json({ error: "bad_request", message: error.message }, 400);
    return refused(error);
  }
  return json({ error: "not_found" }, 404);
}
