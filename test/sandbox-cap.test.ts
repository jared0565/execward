/**
 * The cap on how many sandboxes the test Worker on Cloudflare will make (task G.16).
 *
 * Cloudflare bills each sandbox beyond the 1,000 a billing cycle that the plan includes.
 * In November 2026 the test Worker made about 21,000, and nothing in it could have
 * stopped that. See docs/decisions/G.16-test-worker-sandbox-cap.md.
 *
 * The counting runs here on SQLite, which is what the database on Cloudflare is. The
 * test Worker's entry point itself, with the real loader and a local database, is
 * tested in sandbox-cap-worker.test.ts.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { HostBridge, WorkerLoader } from "../src/executor/dynamic-worker";
import { CYCLE_STARTS_ON_DAY, SANDBOX_CAP, capWindows, sandboxCap, type CapDatabase } from "./workers/sandbox-cap";

type Value = null | number | string;

/** A database in memory, behind the few calls the cap makes. */
function database(): CapDatabase & { rows(): { day: string; total: number }[] } {
  const sqlite = new DatabaseSync(":memory:");
  return {
    prepare: (sql) => ({
      bind: (...values) => ({
        first: <T>() => Promise.resolve((sqlite.prepare(sql).get(...(values as Value[])) ?? null) as T | null),
        run: () => Promise.resolve(sqlite.prepare(sql).run(...(values as Value[]))),
      }),
    }),
    rows: () => sqlite.prepare("SELECT day, total FROM test_sandbox_count ORDER BY day").all() as { day: string; total: number }[],
  };
}

/** A database that cannot be reached. */
const broken: CapDatabase = {
  prepare: () => ({
    bind: () => ({
      first: () => Promise.reject(new Error("D1_ERROR: the database is not there")),
      run: () => Promise.reject(new Error("D1_ERROR: the database is not there")),
    }),
  }),
};

const at = (iso: string) => () => new Date(iso);
const HOST = {} as HostBridge;
const CODE = { compatibilityDate: "2026-11-13", compatibilityFlags: [], mainModule: "runner.js", modules: { "runner.js": "" }, env: {}, globalOutbound: null, limits: { cpuMs: 50 } } as const;

/** A loader that makes nothing and remembers what it was asked for. */
function realLoader(result: unknown = "the report") {
  const loaded: unknown[] = [];
  const ran: unknown[][] = [];
  const loader: WorkerLoader = {
    load: (code) => {
      loaded.push(code);
      return {
        getEntrypoint: (name) => ({
          run: (host, budget) => {
            ran.push([name, host, budget]);
            return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
          },
        }),
      };
    },
  };
  return { loader, loaded, ran };
}

/** Asks for `count` sandboxes, one after the other, and says how many were made. */
async function ask(db: CapDatabase, when: string, count: number): Promise<number> {
  const real = realLoader();
  const capped = sandboxCap(db, at(when)).loader(real.loader);
  for (let i = 0; i < count; i++) await capped.load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
  return real.loaded.length;
}

describe("the cap's numbers", () => {
  it("are the project owner's choice of 2026-12-20: 300 a day and 500 a billing cycle", () => {
    expect(SANDBOX_CAP).toEqual({ perDay: 300, perCycle: 500 });
  });

  it("take the billing cycle to start on the 19th, as Cloudflare's invoice of 2026-12-19 has it", () => {
    expect(CYCLE_STARTS_ON_DAY).toBe(19);
  });
});

describe("the day and the billing cycle a moment falls in", () => {
  it.each([
    ["the day after a cycle starts", "2026-12-20T07:00:00Z", "2026-12-20", "2026-12-19", "2026-12-21", "2027-01-19"],
    ["the first moment of a cycle", "2026-12-19T00:00:00Z", "2026-12-19", "2026-12-19", "2026-12-20", "2027-01-19"],
    ["the last moment of a cycle", "2026-12-18T23:59:59.999Z", "2026-12-18", "2026-11-19", "2026-12-19", "2026-12-19"],
    ["a cycle that started the year before", "2027-01-05T12:00:00Z", "2027-01-05", "2026-12-19", "2027-01-06", "2027-01-19"],
    ["the first of a month", "2027-03-01T00:00:00Z", "2027-03-01", "2027-02-19", "2027-03-02", "2027-03-19"],
    ["the last day of a month", "2027-01-31T10:00:00Z", "2027-01-31", "2027-01-19", "2027-02-01", "2027-02-19"],
  ])("%s", (_name, moment, day, cycleStart, nextDay, nextCycle) => {
    expect(capWindows(new Date(moment))).toEqual({ day, cycleStart, nextDay, nextCycle });
  });

  it("goes by the day in UTC, whatever the clock on the wall says", () => {
    // Half past one in the morning on the 21st in Helsinki is still the 20th in UTC.
    expect(capWindows(new Date("2026-12-21T01:30:00+02:00")).day).toBe("2026-12-20");
    // And the 21st starts in UTC half an hour later.
    expect(capWindows(new Date("2026-12-21T02:00:00+02:00")).day).toBe("2026-12-21");
  });
});

describe("counting the sandboxes, on SQLite", () => {
  it("lets a sandbox through and counts it", async () => {
    const db = database();
    expect(await ask(db, "2026-12-20T07:00:00Z", 3)).toBe(3);
    expect(db.rows()).toEqual([{ day: "2026-12-20", total: 3 }]);
  });

  it("makes exactly the day's cap, however many are asked for, and counts nothing for a refusal", async () => {
    const db = database();
    expect(await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay + 25)).toBe(SANDBOX_CAP.perDay);
    expect(db.rows()).toEqual([{ day: "2026-12-20", total: SANDBOX_CAP.perDay }]);
  });

  it("keeps the count from one request to the next", async () => {
    const db = database();
    expect(await ask(db, "2026-12-20T07:00:00Z", 200)).toBe(200);
    expect(await ask(db, "2026-12-20T19:00:00Z", 200)).toBe(100);
  });

  it("starts a new count the next day", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay);
    expect(await ask(db, "2026-12-21T00:00:00Z", 5)).toBe(5);
  });

  it("makes exactly the cycle's cap over several days, then none until the next cycle", async () => {
    const db = database();
    expect(await ask(db, "2026-12-20T07:00:00Z", 300)).toBe(300);
    expect(await ask(db, "2026-12-21T07:00:00Z", 300)).toBe(200);
    // A day that has made none is refused too: the cycle is spent.
    expect(await ask(db, "2026-12-22T07:00:00Z", 10)).toBe(0);
    expect(await ask(db, "2027-01-18T23:59:59Z", 10)).toBe(0);
    expect(db.rows()).toEqual([
      { day: "2026-12-20", total: 300 },
      { day: "2026-12-21", total: 200 },
    ]);
    expect(await ask(db, "2027-01-19T00:00:00Z", 10)).toBe(10);
  });

  it("does not hold the cycle before against this one", async () => {
    const db = database();
    await ask(db, "2026-12-17T07:00:00Z", 300);
    await ask(db, "2026-12-18T07:00:00Z", 200);
    expect(await ask(db, "2026-12-19T07:00:00Z", 300)).toBe(300);
  });

  it("makes none when the count cannot be kept", async () => {
    expect(await ask(broken, "2026-12-20T07:00:00Z", 3)).toBe(0);
  });
});

describe("the loader the test Worker hands on", () => {
  it("makes and counts nothing until a run is asked for", async () => {
    const db = database();
    const real = realLoader();
    const cap = sandboxCap(db, at("2026-12-20T07:00:00Z"));
    cap.loader(real.loader).load(CODE).getEntrypoint("Code");
    expect(real.loaded).toEqual([]);
    expect((await cap.count()).today).toBe(0);
  });

  it("passes the code, the entry point, the host and the budget on, and returns what the sandbox returned", async () => {
    const real = realLoader({ status: "completed" });
    const capped = sandboxCap(database(), at("2026-12-20T07:00:00Z")).loader(real.loader);
    expect(await capped.load(CODE).getEntrypoint("Code").run(HOST, 4096)).toEqual({ status: "completed" });
    expect(real.loaded).toEqual([CODE]);
    expect(real.ran).toEqual([["Code", HOST, 4096]]);
  });

  it("passes a failure of the sandbox on as it is, so a platform limit still reads as one", async () => {
    const limit = new Error("Worker exceeded CPU time limit.");
    const capped = sandboxCap(database(), at("2026-12-20T07:00:00Z")).loader(realLoader(limit).loader);
    await expect(capped.load(CODE).getEntrypoint("Code").run(HOST, 1)).rejects.toBe(limit);
  });

  it("at the cap, fails the run without reaching the real loader", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay);
    const real = realLoader();
    const capped = sandboxCap(db, at("2026-12-20T08:00:00Z")).loader(real.loader);
    await expect(capped.load(CODE).getEntrypoint("Code").run(HOST, 1)).rejects.toThrow("the test Worker's cap on sandboxes");
    expect(real.loaded).toEqual([]);
  });
});

/** The same database, counting the statements sent to it. */
function counted(db: CapDatabase): CapDatabase & { statements(): number } {
  let sent = 0;
  return {
    prepare: (sql) => {
      const prepared = db.prepare(sql);
      return {
        bind: (...values) => {
          const bound = prepared.bind(...values);
          return { first: <T>() => (sent++, bound.first<T>()), run: () => (sent++, bound.run()) };
        },
      };
    },
    statements: () => sent,
  };
}

const fine = (): Response => new Response("fine");

describe("serving one request", () => {
  it("counts the first sandbox before the request is served, so its run starts with no call to the database", async () => {
    // A run's time limit starts when the executor asks for the sandbox. A call to the
    // database at that point would be taken out of the run's own time.
    const db = counted(database());
    const real = realLoader();
    const cap = sandboxCap(db, at("2026-12-20T07:00:00Z"));
    let during = -1;
    await cap.serve(real.loader, async (loader) => {
      const before = db.statements();
      await loader.load(CODE).getEntrypoint("Code").run(HOST, 1);
      during = db.statements() - before;
      return fine();
    });
    expect(during).toBe(0);
    expect(real.loaded.length).toBe(1);
    expect((await cap.count()).today).toBe(1);
  });

  it("leaves the count as it was when the request made no sandbox", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", 4);
    const cap = sandboxCap(db, at("2026-12-20T08:00:00Z"));
    const response = await cap.serve(realLoader().loader, () => Promise.resolve(fine()));
    expect(await response.text()).toBe("fine");
    expect(await cap.count()).toMatchObject({ today: 4, cycle: 4 });
  });

  it("counts each sandbox of a request that makes several", async () => {
    const real = realLoader();
    const cap = sandboxCap(database(), at("2026-12-20T07:00:00Z"));
    await cap.serve(real.loader, async (loader) => {
      for (let i = 0; i < 3; i++) await loader.load(CODE).getEntrypoint("Code").run(HOST, 1);
      return fine();
    });
    expect(real.loaded.length).toBe(3);
    expect((await cap.count()).today).toBe(3);
  });

  it("makes exactly the cap over many requests, each of which asks for several", async () => {
    const db = database();
    const real = realLoader();
    for (let request = 0; request < 80; request++) {
      await sandboxCap(db, at("2026-12-20T07:00:00Z")).serve(real.loader, async (loader) => {
        for (let i = 0; i < 4; i++) await loader.load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
        return fine();
      });
    }
    expect(real.loaded.length).toBe(SANDBOX_CAP.perDay);
    expect(db.rows()).toEqual([{ day: "2026-12-20", total: SANDBOX_CAP.perDay }]);
  });

  it("at the cap, still serves a request that needs no sandbox", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay);
    const cap = sandboxCap(db, at("2026-12-20T08:00:00Z"));
    const response = await cap.serve(realLoader().loader, () => Promise.resolve(fine()));
    expect(response.status).toBe(200);
    expect((await cap.count()).today).toBe(SANDBOX_CAP.perDay);
  });

  it("at the cap, answers 429 in place of the request's own answer when it asked for a sandbox", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay);
    const real = realLoader();
    const response = await sandboxCap(db, at("2026-12-20T08:00:00Z")).serve(real.loader, async (loader) => {
      await loader.load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
      return fine();
    });
    expect(response.status).toBe(429);
    expect(real.loaded).toEqual([]);
  });

  it("gives the place back when serving the request fails", async () => {
    const db = database();
    const cap = sandboxCap(db, at("2026-12-20T07:00:00Z"));
    await expect(cap.serve(realLoader().loader, () => Promise.reject(new Error("the harness failed")))).rejects.toThrow("the harness failed");
    expect((await cap.count()).today).toBe(0);
  });

  it("gives the place back to the day it was counted on, when midnight passes while the request is served", async () => {
    const db = database();
    let now = "2026-12-20T23:59:59Z";
    const cap = sandboxCap(db, () => new Date(now));
    await cap.serve(realLoader().loader, () => {
      now = "2026-12-21T00:00:01Z";
      return Promise.resolve(fine());
    });
    expect(db.rows().map((row) => row.total)).toEqual([0]);
  });

  it("with no database, serves a request that needs no sandbox, and answers 503 to one that asks for one", async () => {
    const real = realLoader();
    expect((await sandboxCap(broken, at("2026-12-20T07:00:00Z")).serve(real.loader, () => Promise.resolve(fine()))).status).toBe(200);
    const response = await sandboxCap(broken, at("2026-12-20T07:00:00Z")).serve(real.loader, async (loader) => {
      await loader.load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
      return fine();
    });
    expect(response.status).toBe(503);
    expect(real.loaded).toEqual([]);
  });
});

describe("what the test Worker answers", () => {
  it("leaves the answer alone while no sandbox was refused", async () => {
    const cap = sandboxCap(database(), at("2026-12-20T07:00:00Z"));
    await cap.loader(realLoader().loader).load(CODE).getEntrypoint("Code").run(HOST, 1);
    expect(await cap.refusal()).toBeUndefined();
  });

  it("answers 429 with both counts, both caps and when it opens again, once the day is spent", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", SANDBOX_CAP.perDay);
    const cap = sandboxCap(db, at("2026-12-20T08:00:00Z"));
    await cap.loader(realLoader().loader).load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
    const refusal = await cap.refusal();
    expect(refusal?.status).toBe(429);
    expect(await refusal?.json()).toEqual({
      error: "sandbox_cap_reached",
      message:
        "The test Worker made no sandbox: its cap for the day is reached. Today, 2026-12-20: 300 of 300. " +
        "The billing cycle from 2026-12-19: 300 of 500. It makes more from 2026-12-21T00:00Z. " +
        "The cap is in test/workers/sandbox-cap.ts, and raising it is the project owner's decision.",
      count: { day: "2026-12-20", today: 300, cycleStart: "2026-12-19", cycle: 300 },
      cap: { perDay: 300, perCycle: 500 },
      opensAgain: "2026-12-21T00:00Z",
    });
  });

  it("names the billing cycle, and its end, once the cycle is spent", async () => {
    const db = database();
    await ask(db, "2026-12-20T07:00:00Z", 300);
    await ask(db, "2026-12-21T07:00:00Z", 200);
    const cap = sandboxCap(db, at("2026-12-22T08:00:00Z"));
    await cap.loader(realLoader().loader).load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
    const body = (await (await cap.refusal())?.json()) as { message: string; opensAgain: string };
    expect(body.message).toContain("its cap for the billing cycle is reached. Today, 2026-12-22: 0 of 300. The billing cycle from 2026-12-19: 500 of 500.");
    expect(body.opensAgain).toBe("2027-01-19T00:00Z");
  });

  it("answers 503, and says the count could not be kept, when the database fails", async () => {
    const cap = sandboxCap(broken, at("2026-12-20T07:00:00Z"));
    await cap.loader(realLoader().loader).load(CODE).getEntrypoint("Code").run(HOST, 1).catch(() => undefined);
    const refusal = await cap.refusal();
    expect(refusal?.status).toBe(503);
    expect(await refusal?.json()).toEqual({
      error: "sandbox_count_failed",
      message: "The test Worker made no sandbox: it could not keep its count of them, and it makes none it cannot count.",
    });
  });

  it("gives the count and the caps to whoever asks", async () => {
    const db = database();
    await ask(db, "2026-12-19T07:00:00Z", 40);
    await ask(db, "2026-12-20T07:00:00Z", 7);
    const response = await sandboxCap(db, at("2026-12-20T09:00:00Z")).countResponse();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      count: { day: "2026-12-20", today: 7, cycleStart: "2026-12-19", cycle: 47 },
      cap: { perDay: 300, perCycle: 500 },
    });
  });

  it("gives a count of nothing before the first sandbox, when its table is not there yet", async () => {
    expect((await sandboxCap(database(), at("2026-12-20T09:00:00Z")).count()).cycle).toBe(0);
  });
});
