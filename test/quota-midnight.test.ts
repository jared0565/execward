/**
 * Calls counted ahead against a daily limit belong to the day they were counted in
 * (finding F6 of docs/reviews/3.1.3-write-door-review.md, and 2-F6 of
 * docs/reviews/G.10-writes-review.md). Past midnight they are neither spent nor
 * handed back.
 */
import { describe, expect, it } from "vitest";
import { brokerHost } from "../src/broker/broker";
import { memoryPolicyStore } from "../src/broker/policy-store";
import { DAY, memoryQuotaStore } from "../src/broker/quotas";
import { record } from "./fixtures/policy";

const DEFINITION = { description: "t", inputSchema: { type: "object", additionalProperties: true } };
const START = 1000 * DAY + 60_000;
const LIMIT = 5;

function world() {
  const clock = { now: START };
  const store = memoryQuotaStore();
  const host = () =>
    brokerHost({
      store: memoryPolicyStore([record("list_issues", { quotas: { callsPerDay: LIMIT } })]),
      upstream: async () => ({ ok: true }),
      definitionFor: async () => DEFINITION,
      quotas: { store, project: "demo", now: () => clock.now },
    });
  /** The day's count for the project, read without changing it. */
  const countedToday = () => store.add("calls:demo", DAY, 0, clock.now);
  return { clock, host, countedToday };
}

describe("daily call counts across midnight", () => {
  it("does not spend, on the new day, a call counted on the day before", async () => {
    const { clock, host } = world();
    const run = host();
    // Two calls count three: one, then a block of two. One is left over.
    await run.callTool("github_list_issues", {});
    await run.callTool("github_list_issues", {});
    clock.now += DAY;
    // The new day allows five calls and no more. The call left over from yesterday is not a sixth.
    for (let made = 0; made < LIMIT; made += 1) await run.callTool("github_list_issues", {});
    await expect(run.callTool("github_list_issues", {})).rejects.toThrow("quota_exceeded");
  });

  it("does not hand back to the new day a call counted on the day before", async () => {
    const { clock, host, countedToday } = world();
    const run = host();
    await run.callTool("github_list_issues", {});
    await run.callTool("github_list_issues", {});
    expect(await countedToday()).toBe(3);
    clock.now += DAY;
    await run.close?.();
    // Nothing was counted today, so nothing is taken off today's count.
    expect(await countedToday()).toBe(0);
  });

  it("still hands back, the same day, what was counted and not used", async () => {
    const { host, countedToday } = world();
    const run = host();
    await run.callTool("github_list_issues", {});
    await run.callTool("github_list_issues", {});
    await run.close?.();
    expect(await countedToday()).toBe(2);
  });
});
