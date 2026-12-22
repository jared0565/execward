/**
 * The test Worker's entry point as it is deployed (./workers/deployed.ts), run in the
 * local Workers runtime with a local database: its gate, and its cap on sandboxes
 * (task G.16) with the real loader and the real SQL.
 *
 * What this cannot show is the cap on Cloudflare itself. That is shown the first time
 * the deployed tests run there after this code is deployed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import type { ExecutionOutcome } from "../src/executor";
import { SANDBOX_CAP, type SandboxCount } from "./workers/sandbox-cap";

// Made up here, and known only to the local runtime this file starts.
const SECRET = "local-only-".repeat(4);
const AUTHORISED = { authorization: `Bearer ${SECRET}` };
const ADDRESS = "http://test-worker.invalid";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let state: string;

beforeAll(async () => {
  // A new, empty database every time this file runs: the count is kept by the day.
  state = mkdtempSync(join(tmpdir(), "execward-cap-"));
  worker = await unstable_startWorker({
    config: "test/workers/wrangler.deployed-local.jsonc",
    bindings: { TEST_SECRET: { type: "plain_text", value: SECRET } },
    dev: { server: { port: 0 }, inspector: false, logLevel: "error", persist: state },
  });
  // The first request waits for the Worker to be built and the database opened. It is made
  // here, so that the wait counts as setup and not against the first test's time limit.
  // Reading the count makes no sandbox and counts none.
  await count();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
  // The runtime may still hold the files for a moment on Windows; a leftover temporary folder is harmless.
  try {
    rmSync(state, { recursive: true, force: true });
  } catch {
    // Left for the system to clear.
  }
});

const run = (script = "return 1 + 1;", headers: Record<string, string> = AUTHORISED) => worker.fetch(`${ADDRESS}/`, { method: "POST", headers, body: JSON.stringify({ script }) });

/**
 * Sends one script and reads the whole answer before doing anything else.
 *
 * An answer must not be set aside to be read later. What `worker.fetch` hands back wraps
 * the response the HTTP library made, and that library cancels a body nobody has read
 * once its own response is garbage-collected. A collection between the answer and the
 * read then fails the read with "Body is unusable: Body has already been read". It did,
 * once, in the push gate on 2026-12-20, when sixteen answers were gathered first and read
 * afterwards. Forcing a collection at that point failed all sixteen; reading each at once
 * failed none.
 */
async function answered(script?: string): Promise<{ status: number; refusal?: unknown }> {
  const response = await run(script);
  if (response.status === 200) {
    await response.arrayBuffer();
    return { status: 200 };
  }
  return { status: response.status, refusal: await response.json() };
}

async function count(): Promise<SandboxCount> {
  const response = await worker.fetch(`${ADDRESS}/sandbox-count`, { headers: AUTHORISED });
  if (!response.ok) throw new Error(`the count answered ${response.status}`);
  return ((await response.json()) as { count: SandboxCount }).count;
}

const utcDay = (): string => new Date().toISOString().slice(0, 10);

describe("the test Worker's deployed entry point, in the local Workers runtime", { timeout: 30_000 }, () => {
  it("refuses a request with no secret, and one with the wrong secret", async () => {
    expect((await run("return 1;", {})).status).toBe(401);
    expect((await run("return 1;", { authorization: `Bearer ${"x".repeat(44)}` })).status).toBe(401);
    expect((await worker.fetch(`${ADDRESS}/sandbox-count`)).status).toBe(401);
  });

  it("starts with a count of nothing", async () => {
    expect(await count()).toMatchObject({ today: 0, cycle: 0 });
  });

  it("runs a script as before, and counts its sandbox", async () => {
    const response = await run("return 1 + 1;");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { outcome: ExecutionOutcome }).outcome).toMatchObject({ status: "completed", result: 2 });
    expect(await count()).toMatchObject({ today: 1, cycle: 1 });
  });

  it("counts nothing for a request that makes no sandbox", async () => {
    // A script that does not parse is turned away before a sandbox is made.
    const response = await run("return (;");
    expect(((await response.json()) as { outcome: ExecutionOutcome }).outcome.status).toBe("failed");
    expect(await count()).toMatchObject({ today: 1, cycle: 1 });
  });

  it("still hands the rest of the Worker its database", async () => {
    // The harness is given a copy of the bindings with the loader swapped; the stores route uses the database.
    const response = await worker.fetch(`${ADDRESS}/stores`, {
      method: "POST",
      headers: AUTHORISED,
      body: JSON.stringify({ ops: [{ store: "quota", op: "add", args: ["runs:work", 60_000, 1, 1_800_000_000_000] }] }),
    });
    expect(((await response.json()) as { results: unknown[] }).results).toEqual([{ value: 1 }]);
    expect(await count()).toMatchObject({ today: 1, cycle: 1 });
  });

  it("makes exactly the day's cap when asked for more, many at once, and answers 429 to the rest", { timeout: 180_000 }, async () => {
    const dayBefore = utcDay();
    const extra = 20;
    const wanted = SANDBOX_CAP.perDay - 1 + extra; // One was made above.
    const statuses: number[] = [];
    const refusals: unknown[] = [];
    for (let sent = 0; sent < wanted; sent += 16) {
      for (const { status, refusal } of await Promise.all(Array.from({ length: Math.min(16, wanted - sent) }, () => answered()))) {
        statuses.push(status);
        if (status !== 200) refusals.push(refusal);
      }
    }
    // The count is kept by the day, so a run of this test across midnight UTC proves nothing either way.
    if (utcDay() !== dayBefore) return;

    expect(statuses.filter((status) => status === 200).length).toBe(SANDBOX_CAP.perDay - 1);
    expect(statuses.filter((status) => status === 429).length).toBe(extra);
    expect(refusals[0]).toMatchObject({ error: "sandbox_cap_reached", cap: { perDay: 300, perCycle: 500 }, count: { today: 300 } });
    expect(await count()).toMatchObject({ today: SANDBOX_CAP.perDay, cycle: SANDBOX_CAP.perDay });
  });

  it("goes on answering what needs no sandbox once the cap is reached", async () => {
    if ((await count()).today < SANDBOX_CAP.perDay) return; // Midnight UTC passed during the test above.
    expect((await run("return (;")).status).toBe(200);
    expect((await run("return 1;")).status).toBe(429);
  });
});
