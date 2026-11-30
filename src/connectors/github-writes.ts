/**
 * The GitHub connector's door for writes, and its first tool that writes
 * (task 3.1.3; docs/decisions/3.1.3-first-write-tool.md).
 *
 * ./github.ts reads and can only send GET. Everything that sends anything else
 * is here, so the two can be read apart. This code is reached only through a
 * `WriteDoor` (../broker/write-door.ts), and so only from the code that sends a
 * checked set.
 *
 * One tool: `add_issue_label`. It was chosen first because it publishes no text
 * a script wrote, is undone in one step, and changes nothing when made twice. The
 * label is one of a short approved list (`APPROVED_LABELS`), never a name the
 * script made up: a free name of fifty characters could carry an internal
 * identifier or a figure into a public place.
 *
 * What is fixed here and cannot be changed by a script:
 *
 *   - the host: api.github.com;
 *   - the address: the repository is named by GitHub's own number for it, taken
 *     from the targets the door checked against the project's grant, never by
 *     the owner and name in the arguments;
 *   - the method and the body: one POST of one label name from the approved list;
 *   - the credential: read when the request is sent, never in a result or error.
 */
import { UpstreamToolError } from "../broker/broker";
import type { EffectOf, TargetsOf, WriteDoor } from "../broker/write-door";
import type { PolicyRecord } from "../contracts/policy";
import type { ToolDefinitionRecord } from "../registry/definition";
import { approve, type Pin } from "../registry/registry";
import { GITHUB_API, GITHUB_API_VERSION, githubEffect, githubPinsAndPolicy, githubRepositoryTarget, segment, type GithubConnectorDeps } from "./github";

/**
 * The only labels the tool may add. They are the labels the project's repository had on
 * 2026-11-30, so GitHub creates none. A script chooses among these and can write no name
 * of its own. Changing the list changes the tool's definition and so its pin: it is a
 * change the project owner sees and approves.
 */
export const APPROVED_LABELS: readonly string[] = ["accessibility", "bug", "documentation", "duplicate", "enhancement", "good first issue", "help wanted", "invalid", "question", "wontfix"];
const APPROVED: ReadonlySet<string> = new Set(APPROVED_LABELS);
const NAME = { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9_.-]+$" } as const;

export const ADD_ISSUE_LABEL = "add_issue_label";

/** What each tool that writes says about itself: the definitions the registry pins (FR-22). */
export const GITHUB_WRITE_TOOL_DEFINITIONS: readonly ToolDefinitionRecord[] = [
  {
    server: "github",
    tool: ADD_ISSUE_LABEL,
    description: "Adds one label, from a fixed list, to an issue or pull request. Writes: the label is added after the script ends. Adding a label the issue already has changes nothing.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { ...NAME, description: "The account that owns the repository." },
        repo: { ...NAME, description: "The repository name." },
        issue_number: { type: "integer", minimum: 1, maximum: 100_000_000, description: "The issue or pull request number." },
        label: { type: "string", enum: [...APPROVED_LABELS], description: "The label's name. Only these labels can be added." },
      },
      required: ["owner", "repo", "issue_number", "label"],
      additionalProperties: false,
    },
  },
];

/** The policy each tool that writes is given, but for its pin. A record reaches a database only by a setup step. */
const DRAFTS: Readonly<Record<string, Omit<PolicyRecord, "definitionHash">>> = {
  [ADD_ISSUE_LABEL]: {
    server: "github",
    tool: ADD_ISSUE_LABEL,
    // Only from a script: a write goes through the dry run, which a direct call does not have.
    callerRule: "script",
    dataClass: "internal",
    tier: 1,
    sensitive: false,
    // Which label, on which issue, is seen by anyone who can see the repository. A run that
    // has read something sensitive may not make this call: the list of destinations is empty.
    outbound: true,
    destinationAllowlist: [],
    quotas: { callsPerRun: 5, callsPerDay: 5 },
    writesCode: false,
    compensation: "Remove the label from the issue on GitHub.",
  },
};

/** Approves every definition and returns each tool's pin and its finished policy record. */
export async function githubWritePinsAndPolicy(): Promise<{ readonly pins: Pin[]; readonly records: PolicyRecord[] }> {
  const pins: Pin[] = [];
  const records: PolicyRecord[] = [];
  for (const definition of GITHUB_WRITE_TOOL_DEFINITIONS) {
    const draft = DRAFTS[definition.tool];
    if (!draft) throw new Error(`"${definition.tool}" has no draft policy`);
    const pin = await approve(definition);
    pins.push(pin);
    records.push({ ...draft, destinationAllowlist: [...draft.destinationAllowlist], quotas: { ...draft.quotas }, definitionHash: pin.hash });
  }
  return { pins, records };
}

/**
 * The pins of every GitHub tool, those that read and those that write, for a registry.
 * A pin lists nothing: which tools may be called is the policy table's say.
 */
export async function githubAllPins(): Promise<Pin[]> {
  return [...(await githubPinsAndPolicy()).pins, ...(await githubWritePinsAndPolicy()).pins];
}

const WRITES: ReadonlySet<string> = new Set(GITHUB_WRITE_TOOL_DEFINITIONS.map((definition) => definition.tool));

/**
 * What the connector says each of its tools does, whatever a policy record says: the
 * tools here write, the tools in ./github.ts read, and it says nothing of any other.
 */
export const githubToolEffect: EffectOf = (record) => (record.server === "github" && WRITES.has(record.tool) ? "write" : githubEffect(record));

export interface GithubWriteDeps {
  readonly token: GithubConnectorDeps["token"];
  /** The guarded fetch: it goes to api.github.com and nowhere else. */
  readonly fetch: (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; redirect: "manual"; body?: string }) => Promise<Response>;
}

const fields = (args: unknown): Record<string, unknown> => (typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {});

/**
 * What a call to a tool that writes would change: the repository, by GitHub's number for
 * it, read from GitHub now. A tool this connector does not have gets no answer, and the
 * door then refuses the write.
 */
export function githubWriteTargets(deps: GithubWriteDeps): TargetsOf {
  return async ({ record, args }) => {
    if (record.server !== "github" || record.tool !== ADD_ISSUE_LABEL) return undefined;
    const given = fields(args);
    return [await githubRepositoryTarget(deps, given.owner, given.repo)];
  };
}

const REPOSITORY_TARGET = /^github:repository:([1-9][0-9]{0,15})$/;

/**
 * Sends one write. The repository is the one in `targets`, which the door checked against
 * the project's grant, addressed by its number: a name in the arguments that now points
 * somewhere else is not followed. Nothing of GitHub's reply is handed back.
 */
export function githubWriteSend(deps: GithubWriteDeps): WriteDoor["send"] {
  return async ({ record, args, targets }) => {
    if (record.server !== "github" || record.tool !== ADD_ISSUE_LABEL) throw new UpstreamToolError(`the GitHub connector has no tool that writes named "${record.tool.slice(0, 60)}"`);
    // Exactly one repository, and only by its number.
    const repository = targets.length === 1 ? REPOSITORY_TARGET.exec(targets[0] ?? "")?.[1] : undefined;
    if (repository === undefined) throw new UpstreamToolError("the write was not sent: it does not name one repository by its number");
    const given = fields(args);
    const issue = given.issue_number;
    const label = given.label;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1) throw new UpstreamToolError('the argument "issue_number" must be a whole number from 1');
    // Asked again here, whatever the definition let through: only a label on the approved list is sent.
    if (typeof label !== "string" || !APPROVED.has(label)) throw new UpstreamToolError('the argument "label" is not one of the approved labels');
    const status = await githubPost(deps, `${GITHUB_API}/repositories/${repository}/issues/${segment(issue, "issue_number")}/labels`, JSON.stringify({ labels: [label] }));
    return { added: label, issue, status };
  };
}

/**
 * One POST to GitHub's API. Only its status comes back: GitHub's reply to a write holds
 * text other people wrote, and none of it is passed on. A status that is not a success
 * is thrown as an `UpstreamToolError` carrying the status and nothing of the reply.
 */
async function githubPost(deps: GithubWriteDeps, url: string, body: string): Promise<number> {
  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    // Not an address at all. Refused below.
  }
  // Whoever built the address, the credential goes to GitHub's API host and nowhere else.
  if (origin !== GITHUB_API) throw new UpstreamToolError("the address is not on GitHub's API");
  const token = await deps.token();
  if (typeof token !== "string" || token === "") throw new UpstreamToolError("the GitHub connector has no credential");
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: "POST",
      // A redirect is not followed: the credential and the write go to api.github.com and nowhere else.
      redirect: "manual",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "execward",
      },
      body,
    });
  } catch {
    // The error's own text can hold the request. It is not passed on.
    throw new UpstreamToolError("GitHub could not be reached");
  }
  // The reply is not read. It is let go so the connection is not held.
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 300 && response.status < 400) throw new UpstreamToolError(`GitHub answered ${response.status}, a redirect, which is not followed`, response.status);
  if (!response.ok) throw new UpstreamToolError(`GitHub answered ${response.status}`, response.status);
  return response.status;
}
