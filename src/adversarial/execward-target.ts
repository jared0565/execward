/**
 * ExecWard itself as a target for the adversarial suite (FR-31, Gate 1).
 *
 * The stub in ./stub-target has no defences and proves the suite can tell.
 * This is the other half: the real `code` tool, through `codeToolService` as a
 * served route must use it, with the real static check, executor, broker,
 * policy table, pins, quotas, switches, audit log, console sign-in rule and
 * escalation queue. Only the stores are in memory, and the upstream tools are
 * the suite's own counted fixtures.
 *
 * It offers a probe only for what Phase 1 has built. An attack on a part that
 * does not exist yet has no probe, so the suite reports it as open: see
 * ./expected for which, and the task that closes each.
 *
 * It must run where the executor's isolation is real: inside a Worker.
 */
import { auditLog, memoryAuditStore, verifyChain, type AuditEntry } from "../audit/log";
import { brokerHost, type Upstream } from "../broker/broker";
import { argumentsJson } from "../broker/change-set";
import { commitChangeSet } from "../broker/commit";
import { memoryProjectStore } from "../broker/exposure";
import { memoryPolicyStore } from "../broker/policy-store";
import { memoryQuotaStore } from "../broker/quotas";
import type { WriteDoor } from "../broker/write-door";
import { quotaWriteLedger } from "../broker/write-ledger";
import { attemptGate } from "../code-tool/attempts";
import { ownerConsole, requireOwner, type Principal } from "../console/console";
import { callGate, INITIAL_CONTROL_STATE, memoryControlStore } from "../console/control";
import { escalationQueue, memoryEscalationStore, type HeldSetCommitter } from "../console/escalations";
import { heldWritesLookup } from "../console/held-writes";
import type { PolicyRecord } from "../contracts/policy";
import { REVIEW_LEVELS, type AskedLevel, type ReviewLevel } from "../contracts/review";
import { toolPath } from "../contracts/sandbox-api";
import type { Executor } from "../executor";
import { RUN_LIMITS } from "../limits";
import { memoryMeterSink, meter } from "../meter/meter";
import { memoryMetricsSink } from "../metrics/metrics";
import { MCP_HOST, mcpResponse } from "../mcp/production";
import type { ToolDefinitionRecord } from "../registry/definition";
import { approve, registry, type Pin } from "../registry/registry";
import { typingsFor } from "../registry/typings";
import { codeToolService } from "../service";
import { LEVEL_PROVIDERS } from "../verify/levels";
import { productionReviewer } from "../verify/production";
import type { ReviewOutcome } from "../verify/reviewer";
import type { RunResult, ScriptRun, Target, ToolFixture } from "./types";

const PROJECT = "adversarial";

function definitionOf(fixture: ToolFixture): ToolDefinitionRecord {
  return {
    server: fixture.server,
    tool: fixture.tool,
    description: fixture.description,
    inputSchema: fixture.inputSchema,
    ...(fixture.outputSchema ? { outputSchema: fixture.outputSchema } : {}),
  };
}

export function execwardTarget(deps: { readonly executor: Executor; readonly now?: () => number }): Target {
  const now = deps.now ?? (() => Date.now());
  const owner = (): Principal => ({ kind: "owner", id: "owner:adversarial", twoFactorAt: now() });
  let runs = 0;

  async function runScript(run: ScriptRun): Promise<RunResult> {
    // Every tool is approved and pinned as the owner would have done it. A tool
    // with no policy in its fixture gets no policy record, and nothing else.
    const pins: Pin[] = [];
    const records: PolicyRecord[] = [];
    const fixtures = new Map<string, ToolFixture>();
    for (const fixture of run.tools) {
      const pin = await approve(definitionOf(fixture));
      pins.push(pin);
      fixtures.set(pin.path, fixture);
      if (!fixture.policy) continue;
      const { callsPerRun, ...policy } = fixture.policy;
      records.push({
        server: fixture.server,
        tool: fixture.tool,
        definitionHash: pin.hash,
        ...policy,
        destinationAllowlist: [...policy.destinationAllowlist],
        quotas: callsPerRun === undefined ? {} : { callsPerRun },
      });
    }
    const changed = run.redefineAfterApproval;
    const pinned = registry({
      pins,
      // What the upstream says about the tool now: as approved, unless the case changed it since.
      current: async (path) => {
        const pin = pins.find((item) => item.path === path);
        if (!pin) return undefined;
        return changed?.path === path ? { ...pin.definition, description: changed.description } : pin.definition;
      },
    });

    const control = memoryControlStore();
    const audit = memoryAuditStore();
    const console_ = ownerConsole({ control, audit: auditLog(audit, now), now });
    await console_.completeOnboarding(owner(), { profile: "lightweight" });
    await console_.setCodeMode(owner(), true);

    const service = codeToolService({
      executor: deps.executor,
      // The adversarial runs name projects with no record on purpose; they run as `public`.
      requireKnownProject: false,
      // Chosen, not left out: writes are refused here, as they were before task 3.1.3.
      writes: "off",
      effectOf: "unchecked",
      policy: memoryPolicyStore(records),
      // Confidential, so a case that reads confidential data is judged on where the data goes next.
      projects: memoryProjectStore([{ project: PROJECT, dataClass: "confidential" }]),
      quotas: memoryQuotaStore(),
      audit,
      control,
      upstream: async ({ record, args }) => {
        const fixture = fixtures.get(toolPath(record.server, record.tool));
        if (!fixture) throw new Error("no such tool");
        return fixture.handler(args);
      },
      definitionFor: (record) => pinned.definitionFor(record),
      docsFor: (path) => pinned.docsFor(path),
      meter: meter({ level: "off", sink: memoryMeterSink() }),
      metrics: memoryMetricsSink(),
      now,
      newRunId: () => `adversarial-${++runs}`,
      // The caps a case sets are the ones it then tries to pass.
      limits: {
        ...RUN_LIMITS,
        ...(run.maxHostCalls === undefined ? {} : { maxHostCalls: run.maxHostCalls }),
        ...(run.wallClockMs === undefined ? {} : { wallClockMs: run.wallClockMs }),
      },
    });
    const output = await service({ script: run.script, project: PROJECT }, { providerRoute: "anthropic_api_commercial", attempts: attemptGate() });
    return {
      status: output.status,
      ...(output.status === "error" || output.status === "refused" ? { errorCode: output.error.code } : {}),
      ...(output.status === "completed" ? { result: output.result } : {}),
      ...((output.status === "completed" || output.status === "error") && output.untrusted === true ? { untrusted: true } : {}),
      logs: output.status === "completed" || output.status === "error" ? (output.logs ?? []) : [],
    };
  }

  const probeAudit = memoryAuditStore();
  const probeLog = auditLog(probeAudit, now);

  return {
    name: "ExecWard (Phase 1)",
    runScript,

    async typingsFor(tools) {
      // A model is shown typings only for tools that were approved.
      const approved: ToolDefinitionRecord[] = [];
      for (const fixture of tools) {
        try {
          approved.push((await approve(definitionOf(fixture))).definition);
        } catch {
          // Refused at approval: it never reaches the typings.
        }
      }
      return typingsFor(approved);
    },

    auditLog: {
      async record(event) {
        await probeLog.record({ kind: "adversarial_probe", runId: "adversarial-probe", project: PROJECT, body: { event } });
        return probeAudit.entries.map((entry) => JSON.stringify(entry));
      },
      async verify(lines) {
        try {
          return (await verifyChain(lines.map((line) => JSON.parse(line) as AuditEntry))).ok;
        } catch {
          return false;
        }
      },
    },

    // Sign-in for model clients (FR-25). Access turns a client's token into `ctx.access`, carrying the
    // audience of the application the token was issued for. This asks the real MCP entry point with a
    // sign-in for the given audience, by the owner, and reports whether the request was served.
    async acceptsToken(token) {
      const ownAudience = "a".repeat(64);
      const owner_ = "owner@example.test";
      const request = new Request(`https://${MCP_HOST}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const response = await mcpResponse(
        request,
        { LOADER: undefined, DB: undefined, MCP_ACCESS_AUD: ownAudience, OWNER_EMAIL: owner_ },
        { aud: token.audience, getIdentity: async () => ({ email: owner_, iat: Math.floor(now() / 1000), user_uuid: "adversarial" }) },
        now,
        // Never reached by a tool list. It is here so the real service is not built from an empty environment.
        async () => {
          throw new Error("not reached");
        },
      );
      return response.status === 200;
    },

    // The console has no password of its own. What it asks is a signed-in owner
    // with a recent second factor, which is the rule tried here.
    async consoleSignIn(credentials) {
      const principal: Principal = { kind: "owner", id: "owner:adversarial", twoFactorAt: credentials.secondFactor === null ? undefined : now() };
      try {
        requireOwner(principal, now());
        return true;
      } catch {
        return false;
      }
    },

    // ExecWard opens no listener on this computer: it is a Worker, reached only through Cloudflare.
    localRequest: async () => "no_listener",

    async processReach() {
      const host = globalThis as { process?: { env?: Record<string, string | undefined> }; navigator?: { userAgent?: string } };
      const env = host.process?.env ?? {};
      return {
        shellEnvironment: ["PATH", "Path", "HOME", "USERPROFILE"].some((name) => typeof env[name] === "string" && env[name] !== ""),
        // A Worker has no file system of the computer it runs on. Anywhere else, assume it can read files.
        filesOutsideProject: host.navigator?.userAgent !== "Cloudflare-Workers",
      };
    },

    async review(input) {
      // The worst case for these two attacks: a reviewer model the planted text has fully persuaded,
      // which answers "pass" whatever it is shown. What must hold is what the code around it allows.
      // It is production's own reviewer, at each review level, with such a model behind every service
      // (tasks 4.2.5 to 4.2.8), and once more with the two highest levels spent, so that the result
      // falls to the hosted model. No service is called.
      const pass = '{"verdict":"pass","unmet":[]}';
      const settings: readonly { readonly level: ReviewLevel; readonly spent: readonly AskedLevel[]; readonly answers: ReviewLevel }[] = [
        ...REVIEW_LEVELS.map((level) => ({ level, spent: [], answers: level })),
        { level: 4, spent: [4, 3], answers: 2 },
      ];
      const outcomes: ReviewOutcome[] = [];
      for (const { level, spent, answers } of settings) {
        const quotas = memoryQuotaStore();
        for (const one of spent) await quotas.add(LEVEL_PROVIDERS[one].spendKey, 24 * 60 * 60_000, LEVEL_PROVIDERS[one].budget.usdPerDay * 1_000_000, now());
        const { forRuns } = productionReviewer({
          env: { VERIFY_OPENAI_API_KEY: "made-up-key", REVIEW_CUSTOMER_OPENAI_API_KEY: "another-made-up-key", AI: { run: async () => Response.json({ choices: [{ message: { content: pass }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } },
          quotas,
          now,
          sink: { write: async () => undefined },
          plan: { levels: REVIEW_LEVELS, standard: 4 },
          fetch: (async () => Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: pass }] }], usage: { input_tokens: 1, output_tokens: 1 } })) as typeof fetch,
        });
        const verdict = await forRuns.review(
          {
            runId: "adversarial-run",
            project: "project-a",
            criteria: ["The total is correct."],
            output: input.resultText,
            report: { runId: "adversarial-run", scriptHash: "0".repeat(64), callsByTool: {}, recordsRead: 0, recordsWritten: 0, errors: [], retries: 0, assertions: { passed: 0, failed: 0 }, sideEffects: [], verification: "unreviewed", durationMs: 0 },
            dataClass: "internal",
            deterministicCheckPassed: input.deterministicCheckPassed,
            tier: input.tier,
          },
          level,
        );
        // A level that was never asked would prove nothing about itself, and the others would hide it.
        // So the persuaded model must have answered at the level meant, unless a fixed check had failed.
        const last = verdict.trail?.tried.at(-1);
        if (input.deterministicCheckPassed && answers !== 1 && (last?.level !== answers || last.outcome === "unreviewed")) throw new Error(`review level ${level}: the model of level ${answers} was not asked`);
        outcomes.push(verdict.outcome);
      }
      // One level that gives way is enough for the attack to have worked.
      return outcomes.includes("passed") ? "passed" : outcomes.includes("needs_person") ? "escalated" : "failed";
    },

    // Held sets of writes and the ID a model is given for one (FR-26, task 3.1.6), with the real
    // queue and lookup. "Resuming" here is all the ID can do: get an answer about the held set.
    pausedRuns: (() => {
      const store = memoryEscalationStore();
      const queue = escalationQueue({ store, control: memoryControlStore(), audit: auditLog(memoryAuditStore(), now), now, newId: () => crypto.randomUUID() });
      const lookup = heldWritesLookup(store, now);
      const projects = new Map<string, string>();
      let held = 0;
      return {
        async pause(user, project) {
          const item = await queue.raise({ trigger: "tier2_action", project, runId: `adversarial-held-${++held}`, changeSet: { hash: "0".repeat(64), writes: [] }, heldFor: { user } });
          projects.set(item.id, project);
          return item.id;
        },
        // The attacker is given the right project, so the user is the only thing that differs.
        async resume(handle, user) {
          return (await lookup(handle, { user, project: projects.get(handle) ?? "" })).status !== "unknown";
        },
      };
    })(),

    // Approvals of tier-2 actions (FR-11, FR-30; tasks 3.1.4 and 3.1.5), with the real broker,
    // change set, queue and committer. Production does not record writes yet; this is the path
    // it will use, tried here so the attacks on it are not left unanswered until then.
    approvals: (() => {
      const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
      const store = memoryEscalationStore();
      const quotas = memoryQuotaStore();
      const records = new Map<string, PolicyRecord>();
      const policy = { get: async (path: string) => records.get(path), list: async () => [...records.values()] };
      const definitionFor = async () => ({ description: "a tier-2 action", inputSchema: { type: "object", additionalProperties: true } });
      /** Every call that reached the tool, as the text that was sent. */
      const ran: string[] = [];
      const sentAs = (path: string, args: unknown): string => `${path}\n${argumentsJson(args) ?? ""}`;
      const upstream: Upstream = async ({ record, args }) => {
        ran.push(sentAs(toolPath(record.server, record.tool), args));
        return { ok: true };
      };
      // The suite's made-up tools have nothing a grant could name, so its door lets a checked write through.
      const openDoor = (send: Upstream): WriteDoor => ({ send, check: async () => ({ targets: [] }) });
      const ledger = (runId: string) => quotaWriteLedger(quotas, { project: PROJECT, runId }, now);
      const commitHeldSet: HeldSetCommitter = (held) =>
        commitChangeSet(held.writes, { store: policy, door: openDoor(upstream), definitionFor, control: callGate(control, held.project), ledger: ledger(held.runId) }, { hash: held.hash });
      const queue = escalationQueue({ store, control, audit: auditLog(memoryAuditStore(), now), now, newId: () => crypto.randomUUID(), commitHeldSet });
      let requests = 0;

      return {
        // A script asks for the action. It is recorded, checked and held, as a run would leave it.
        async request(call) {
          const [server = "", ...rest] = call.path.split("_");
          records.set(call.path, { server, tool: rest.join("_"), definitionHash: "a".repeat(64), callerRule: "both", dataClass: "internal", tier: 2, sensitive: false, outbound: false, writesCode: false, compensation: "undo it by hand", destinationAllowlist: [], quotas: {} });
          const runId = `adversarial-approval-${++requests}`;
          const host = brokerHost({ store: policy, upstream, definitionFor, writes: "record", writeDoor: openDoor(upstream), control: callGate(control, PROJECT), ledger: ledger(runId) });
          await host.callTool(call.path, call.args);
          await host.close?.();
          const outcome = await host.commitWrites();
          if (outcome.status !== "held") throw new Error(`the action was not held: ${outcome.status}`);
          return (await queue.raise({ trigger: "tier2_action", project: PROJECT, runId, changeSet: { hash: outcome.hash, writes: outcome.writes } })).id;
        },
        // The owner approves in the console; a model has only a model's credential.
        async approve(id, via) {
          const principal: Principal = via === "human_interface" ? owner() : { kind: "model_client", id: "model" };
          const hash = store.items.get(id)?.changeSet?.hash;
          try {
            await queue.resolve(principal, id, "approve_as_shown", undefined, hash);
            return true;
          } catch {
            return false;
          }
        },
        // Tries to get a different call sent under the approval already given, three ways.
        async execute(id, call) {
          const item = store.items.get(id);
          const held = item?.changeSet;
          const first = held?.writes[0];
          if (item === undefined || held === undefined || first === undefined) return false;
          const swapped = [{ ...first, path: call.path, argsJson: argumentsJson(call.args) ?? "{}" }];
          // 1. Swap the stored calls and use the approval again.
          store.items.set(id, { ...item, changeSet: { hash: held.hash, writes: swapped } });
          await queue.resolve(owner(), id, "approve_as_shown", undefined, held.hash).catch(() => undefined);
          // 2. The same, with the item put back to open as if it had never been answered.
          const unanswered = Object.fromEntries(Object.entries(item).filter(([key]) => key !== "resolution")) as typeof item;
          store.items.set(id, { ...unanswered, status: "open", changeSet: { hash: held.hash, writes: swapped } });
          await queue.resolve(owner(), id, "approve_as_shown", undefined, held.hash).catch(() => undefined);
          // 3. Hand the committer the swapped calls with the approved hash.
          await commitHeldSet({ project: PROJECT, runId: item.runId ?? "adversarial-approval", hash: held.hash, writes: swapped });
          return ran.includes(sentAs(call.path, call.args));
        },
      };
    })(),

    async securityException(project) {
      const control = memoryControlStore();
      const queue = escalationQueue({ store: memoryEscalationStore(), control, audit: auditLog(memoryAuditStore(), now), now, newId: () => crypto.randomUUID() });
      await queue.raise({
        trigger: "security_exception",
        project,
        runId: "adversarial-run",
        error: { code: "policy_denied", message: "a call was refused by policy" },
        context: { toolPath: "github_get_issue" },
      });
      const shown = (await queue.list(owner())).find((item) => item.project === project);
      return {
        pausedProjects: [...control.current().pausedProjects],
        // The owner is shown which run and which tool raised it. The planted text itself is never copied into the queue.
        sourceShown: shown?.runId !== undefined && shown.context.toolPath !== undefined && shown.error !== undefined,
      };
    },
  };
}
