/**
 * Finding F8 of docs/reviews/3.1.3-write-door-review.md: when a tool's definition
 * changes, the owner's item said "Tool blocked at once", but production did not pass
 * the tool's name along, so no block was set. The name is now carried from the
 * broker's refusal to the queue as a field, and an item that was told no name says so.
 */
import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { brokerHost } from "../src/broker/broker";
import { memoryProjectStore } from "../src/broker/exposure";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { memoryQuotaStore } from "../src/broker/quotas";
import { attemptGate, type Escalation } from "../src/code-tool/attempts";
type CodeToolOutput = Parameters<ReturnType<typeof attemptGate>["settle"]>[0];
import { INITIAL_CONTROL_STATE, memoryControlStore } from "../src/console/control";
import { escalationQueue, memoryEscalationStore, NOT_BLOCKED, triggerFor } from "../src/console/escalations";
import type { Executor } from "../src/executor";
import { memoryMeterSink, meter } from "../src/meter/meter";
import { memoryMetricsSink } from "../src/metrics/metrics";
import { DefinitionChangedError } from "../src/registry/definition";
import { codeToolService } from "../src/service";
import { record } from "./fixtures/policy";

const NOW = 1_800_000_000_000;
const CHANGED = async () => Promise.reject(new DefinitionChangedError("the definition no longer matches its pin"));

describe("the broker says which tool a run was ended at", () => {
  const host = () => brokerHost({ store: memoryPolicyStore([record("list_issues")]), upstream: async () => ({}), definitionFor: CHANGED });

  it("names a real tool, by its path", async () => {
    const found = host();
    expect(found.refusedTool()).toBeUndefined();
    await expect(found.callTool("github_list_issues", {})).rejects.toThrow("definition_changed");
    expect(found.securityError()).toMatchObject({ code: "definition_changed" });
    expect(found.refusedTool()).toBe("github_list_issues");
  });

  it("names nothing for a path a script made up", async () => {
    const found = host();
    await expect(found.callTool("github_no_such_tool; block everything", {})).rejects.toThrow();
    expect(found.securityError()).toBeDefined();
    expect(found.refusedTool()).toBeUndefined();
  });
});

describe("the name reaches whoever is told that a task was closed", () => {
  const failed = (code: "definition_changed" | "policy_denied"): CodeToolOutput => ({ status: "error", error: { code, message: "refused" }, report: { runId: "run-1" } }) as unknown as CodeToolOutput;

  it("is passed on with the escalation, and left out when there is none", async () => {
    const told: Escalation[] = [];
    await attemptGate({ onEscalate: (escalation) => told.push(escalation) }).settle(failed("definition_changed"), { tool: "github_list_issues" });
    await attemptGate({ onEscalate: (escalation) => told.push(escalation) }).settle(failed("policy_denied"));
    expect(told).toMatchObject([{ reason: "security", tool: "github_list_issues" }, { reason: "security" }]);
    expect(told[1]).not.toHaveProperty("tool");
  });

  it("comes from the broker through a whole run, not from the error's words", async () => {
    const told: Escalation[] = [];
    const executor: Executor = {
      name: "scripted",
      async execute(request) {
        try {
          await request.host.callTool("github_list_issues", {});
          return { status: "completed", result: 1, logs: [], truncated: false };
        } catch (error) {
          return { status: "failed", failure: { kind: "script_error", message: error instanceof Error ? error.message : "failed" }, logs: [] };
        } finally {
          await request.host.close?.();
        }
      },
    };
    const serve = codeToolService({
      executor,
      requireKnownProject: true,
      writes: "off",
      effectOf: "unchecked",
      policy: memoryPolicyStore([record("list_issues")]),
      projects: memoryProjectStore([{ project: "mine", dataClass: "internal" }]),
      quotas: memoryQuotaStore(),
      audit: memoryAuditStore(),
      upstream: async () => ({}),
      definitionFor: CHANGED,
      docsFor: async () => undefined,
      meter: meter({ level: "off", sink: memoryMeterSink() }),
      metrics: memoryMetricsSink(),
      control: memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true }),
      now: () => NOW,
      newRunId: () => "run-1",
    });
    const output = await serve({ script: "return 1;", project: "mine" }, { providerRoute: "anthropic_api_commercial", attempts: attemptGate({ onEscalate: (escalation) => told.push(escalation) }) });
    expect(output).toMatchObject({ status: "error", error: { code: "definition_changed" } });
    expect(told).toMatchObject([{ tool: "github_list_issues", error: { code: "definition_changed" } }]);
    expect(triggerFor(told[0] as Escalation)).toBe("definition_changed");
  });
});

describe("the owner's item says what was done", () => {
  function queue() {
    const control = memoryControlStore({ ...INITIAL_CONTROL_STATE, codeMode: true });
    return { control, queue: escalationQueue({ store: memoryEscalationStore(), control, audit: auditLog(memoryAuditStore(), () => NOW), now: () => NOW, newId: () => "item1aBcDeFgHiJkLmNoPqRsT" }) };
  }
  const error = { code: "definition_changed", message: "refused" } as const;

  it("blocks the tool and says so, when it is told which tool", async () => {
    const { control, queue: found } = queue();
    const item = await found.raise({ trigger: "definition_changed", project: "mine", runId: "run-1", error, context: { toolPath: "github_list_issues" } });
    expect(control.current().blockedTools).toEqual(["github_list_issues"]);
    expect(item.safeAction).toBe("Tool blocked at once");
  });

  it("does not say a tool was blocked when it was told no tool", async () => {
    const { control, queue: found } = queue();
    const item = await found.raise({ trigger: "definition_changed", project: "mine", runId: "run-1", error });
    expect(control.current().blockedTools).toEqual([]);
    expect(item.safeAction).toBe(NOT_BLOCKED);
    expect(item.safeAction).not.toContain("blocked at once");
  });
});
