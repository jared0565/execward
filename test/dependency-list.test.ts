import { describe, expect, it } from "vitest";
import { auditLog, memoryAuditStore } from "../src/audit/log";
import { dependencyList, DependencyListError, listedName, MAX_LISTED_DEPENDENCIES, storedDependencyList, typedDependencyList } from "../src/broker/dependency-list";
import type { ClientChoice, ProjectRecord } from "../src/broker/exposure";
import { clientChoices } from "../src/console/client-choice";
import { ownerConsole, type Principal } from "../src/console/console";
import { memoryControlStore } from "../src/console/control";
import { dependencyLists, projectDependencyAllowlist } from "../src/console/dependency-list";
import { CONSOLE_HEADER, consoleResponse } from "../src/console/http";

const NOW = Date.UTC(2026, 10, 29, 12);
const OWNER: Principal = { kind: "owner", id: "owner:1", twoFactorAt: NOW - 1000 };

describe("what a list of dependencies is (task 3.2.2)", () => {
  it("writes every name as npm:name, each once, in order", () => {
    expect(dependencyList(["zod", "npm:date-fns", "@acme/ui", "zod", "npm:zod"])).toEqual(["npm:@acme/ui", "npm:date-fns", "npm:zod"]);
    expect(dependencyList([])).toEqual([]);
  });

  it("takes only plain package names", () => {
    for (const name of ["zod", "npm:zod", "@scope/name", "a.b-c_d", "7zip"]) expect(listedName(name), name).toBe(`npm:${name.replace(/^npm:/, "")}`);
    for (const name of ["", "npm:", "Zod", "zod@1.2.3", "zod@latest", "https://example.com/x.tgz", "github:user/repo", "user/repo", "../zod", "file:../zod", "npm:npm:zod", "pypi:requests", "@scope", "@/name", "a b", ".hidden", "_private", "x".repeat(215), 7, null, undefined, ["zod"]]) {
      expect(listedName(name), JSON.stringify(name)).toBeUndefined();
    }
  });

  it("refuses a list with anything in it that is not a name, without repeating what was typed", () => {
    for (const names of [["zod", "zod@latest"], ["<script>"], [7], "zod", { 0: "zod" }, null]) {
      const error = (() => {
        try {
          dependencyList(names);
          return undefined;
        } catch (caught) {
          return caught;
        }
      })();
      expect(error, JSON.stringify(names)).toBeInstanceOf(DependencyListError);
      expect(String(error)).not.toContain("latest");
      expect(String(error)).not.toContain("script");
    }
  });

  it("holds at most a fixed number of names", () => {
    const names = Array.from({ length: MAX_LISTED_DEPENDENCIES + 1 }, (_, index) => `pkg-${index}`);
    expect(dependencyList(names.slice(0, MAX_LISTED_DEPENDENCIES)).length).toBe(MAX_LISTED_DEPENDENCIES);
    expect(() => dependencyList(names)).toThrow("at most");
  });

  it("reads a typed list with spaces, commas or new lines between the names", () => {
    expect(typedDependencyList("  zod, date-fns\n@acme/ui ,, npm:hono ")).toEqual(["npm:@acme/ui", "npm:date-fns", "npm:hono", "npm:zod"]);
    expect(typedDependencyList("")).toEqual([]);
    expect(typedDependencyList("   \n ")).toEqual([]);
    expect(() => typedDependencyList("zod; rm -rf")).toThrow(DependencyListError);
  });

  it("reads stored text that is not a list it would have written as an empty list, which allows nothing", () => {
    expect(storedDependencyList('["npm:date-fns","npm:zod"]')).toEqual(["npm:date-fns", "npm:zod"]);
    for (const text of [null, undefined, "", "not json", "{}", '"npm:zod"', '["zod"]', '["npm:zod","npm:date-fns"]', '["npm:zod","npm:zod"]', '["npm:zod",7]', '["npm:Zod"]', '["npm:zod@latest"]', 7]) {
      expect(storedDependencyList(text), JSON.stringify(text)).toEqual([]);
    }
  });
});

/** Project records in memory, in the shape the database store has. */
function memoryStore(initial: readonly ProjectRecord[]) {
  const byName = new Map(initial.map((record) => [record.project, record]));
  const store = {
    writes: 0,
    get: async (project: string) => byName.get(project),
    list: async () => [...byName.values()].sort((a, b) => a.project.localeCompare(b.project)),
    setChoice: async (...given: [project: string, choice: ClientChoice | undefined]) => given.length < 0,
    /** Set by a test to change the list between a request's read and its write. */
    beforeWrite: undefined as (() => void) | undefined,
    setDependencyAllowlist: async (project: string, names: readonly string[], expected: readonly string[]) => {
      store.beforeWrite?.();
      store.beforeWrite = undefined;
      const found = byName.get(project);
      if (found === undefined) return false;
      // As the database does it: written only if the list is still the one expected.
      if (JSON.stringify(found.dependencyAllowlist ?? []) !== JSON.stringify(expected)) return false;
      store.writes++;
      byName.set(project, { project, dataClass: found.dataClass, ...(found.clientChoice === undefined ? {} : { clientChoice: found.clientChoice }), ...(names.length === 0 ? {} : { dependencyAllowlist: [...names] }) });
      return true;
    },
  };
  return Object.assign(store, { replace: (record: ProjectRecord) => void byName.set(record.project, record) });
}

function setup(principal: Principal = OWNER, failingAudit = false) {
  const store = memoryStore([
    { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" } },
    { project: "work", dataClass: "internal", dependencyAllowlist: ["npm:hono", "npm:zod"] },
  ]);
  const entries = memoryAuditStore();
  const audit = failingAudit ? { ...auditLog(entries, () => NOW), record: async () => Promise.reject(new Error("log down")) } : auditLog(entries, () => NOW);
  const lists = dependencyLists({ store, audit: audit as never, now: () => NOW });
  const choices = clientChoices({ store, audit: audit as never, now: () => NOW });
  const console_ = ownerConsole({ control: memoryControlStore(), audit: auditLog(memoryAuditStore(), () => NOW), now: () => NOW });
  const send = (path: string, init?: RequestInit, withLists = true) =>
    consoleResponse(new Request(`https://console.example.test${path}`, init), { console: console_, clientChoices: choices, ...(withLists ? { dependencyLists: lists } : {}), principal, nonce: () => "n" });
  const post = (body: unknown, withLists = true) =>
    send("/console/action", { method: "POST", headers: { origin: "https://console.example.test", "content-type": "application/json", [CONSOLE_HEADER]: "1" }, body: JSON.stringify(body) }, withLists) as Promise<Response>;
  const logged = () => entries.entries.map((entry) => ({ kind: entry.kind, project: entry.project, ...(JSON.parse(entry.content ?? "{}") as Record<string, unknown>) }));
  return { store, lists, send, post, logged };
}

describe("keeping a project's list from the console (task 3.2.2)", () => {
  it("replaces the list, keeps the rest of the record, and logs what was added and removed", async () => {
    const { lists, store, logged } = setup();
    const after = await lists.set(OWNER, "work", ["zod", "date-fns"], "  needed for the dates work  ");
    expect(after).toEqual({ project: "work", dataClass: "internal", dependencyAllowlist: ["npm:date-fns", "npm:zod"] });
    expect(await store.get("work")).toEqual(after);
    expect(logged()).toEqual([{ kind: "console_change", project: "work", action: "set_dependency_list", by: "owner:1", reason: "needed for the dates work", added: ["npm:date-fns"], removed: ["npm:hono"] }]);
    const first = await lists.set(OWNER, "acme", ["@acme/ui"], "the design system");
    expect(first).toEqual({ project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" }, dependencyAllowlist: ["npm:@acme/ui"] });
  });

  it("clears the list with an empty one", async () => {
    const { lists, store, logged } = setup();
    expect(await lists.set(OWNER, "work", [], "no new packages for now")).toEqual({ project: "work", dataClass: "internal" });
    expect(await store.get("work")).toEqual({ project: "work", dataClass: "internal" });
    expect(logged()[0]).toMatchObject({ added: [], removed: ["npm:hono", "npm:zod"] });
  });

  it("writes nothing and logs nothing when the list is already that", async () => {
    const { lists, store, logged } = setup();
    await lists.set(OWNER, "work", ["npm:zod", "hono"], "same again");
    expect(store.writes).toBe(0);
    expect(logged()).toEqual([]);
  });

  it("needs a reason, a known project and a list of plain names", async () => {
    const { lists, store } = setup();
    await expect(lists.set(OWNER, "work", ["zod"], "   ")).rejects.toThrow("a reason is required");
    await expect(lists.set(OWNER, "no-such-project", ["zod"], "why")).rejects.toThrow("has no record here");
    await expect(lists.set(OWNER, "work", ["zod@latest"], "why")).rejects.toThrow("not a plain package name");
    expect(store.writes).toBe(0);
  });

  it("is for the owner with a recent two-factor sign-in, and nobody else", async () => {
    for (const principal of [{ kind: "anonymous" }, { kind: "owner", id: "owner:1", twoFactorAt: NOW - 365 * 86_400_000 }] as Principal[]) {
      const { lists, store } = setup();
      await expect(lists.set(principal, "work", ["left-pad"], "why")).rejects.toThrow();
      expect(store.writes).toBe(0);
    }
  });

  it("does not allow a package when the audit log cannot be written", async () => {
    const { lists, store } = setup(OWNER, true);
    await expect(lists.set(OWNER, "work", ["hono", "zod", "left-pad"], "why")).rejects.toThrow("a package is not allowed without a record");
    expect(store.writes).toBe(0);
    expect((await store.get("work"))?.dependencyAllowlist).toEqual(["npm:hono", "npm:zod"]);
  });

  it("still takes a package off when the audit log cannot be written, and says so", async () => {
    const { lists, store } = setup(OWNER, true);
    await expect(lists.set(OWNER, "work", ["zod"], "hono is not wanted")).rejects.toThrow("shortened but the change could not be written");
    expect((await store.get("work"))?.dependencyAllowlist).toEqual(["npm:zod"]);
  });
});

describe("the list over the console's address", () => {
  it("records a typed list and answers with every project's record", async () => {
    const { post, send } = setup();
    const response = await post({ action: "set_dependency_list", project: "acme", names: "zod, @acme/ui", reason: "asked for on 2026-11-29" });
    expect(response.status).toBe(200);
    const expected = [
      { project: "acme", dataClass: "confidential", clientChoice: { aiUse: "on", limit: "internal" }, dependencyAllowlist: ["npm:@acme/ui", "npm:zod"] },
      { project: "work", dataClass: "internal", dependencyAllowlist: ["npm:hono", "npm:zod"] },
    ];
    expect(((await response.json()) as { projects: unknown }).projects).toEqual(expected);
    expect(((await ((await send("/console/projects")) as Response).json()) as { projects: unknown }).projects).toEqual(expected);
  });

  it("clears a list when the names are left empty", async () => {
    const { post, store } = setup();
    expect((await post({ action: "set_dependency_list", project: "work", names: "", reason: "none for now" })).status).toBe(200);
    expect(await store.get("work")).toEqual({ project: "work", dataClass: "internal" });
  });

  it("refuses names that are not package names, a missing reason, and a list that is too long, and changes nothing", async () => {
    const { post, store } = setup();
    const bad = await post({ action: "set_dependency_list", project: "work", names: "zod <script>alert(1)</script>", reason: "why" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain("script");
    expect((await post({ action: "set_dependency_list", project: "work", names: ["zod"], reason: "why" })).status).toBe(400);
    expect((await post({ action: "set_dependency_list", project: "work", names: "zod" })).status).toBe(400);
    expect((await post({ action: "set_dependency_list", project: "work", names: "a ".repeat(1501), reason: "why" })).status).toBe(400);
    expect((await post({ action: "set_dependency_list", project: "no-such", names: "zod", reason: "why" })).status).toBe(409);
    expect(store.writes).toBe(0);
  });

  it("does not put back a name that another request took off while this one was being made (review finding F12 of 2026-11-29)", async () => {
    const { store, lists, logged } = setup();
    // This request read ["hono", "zod"] and means only to take "zod" off. Meanwhile "hono" is taken off elsewhere.
    store.beforeWrite = () => store.replace({ project: "work", dataClass: "internal", dependencyAllowlist: ["npm:zod"] });
    await expect(lists.set(OWNER, "work", ["hono"], "zod is no longer used")).rejects.toThrow("changed by another request");
    // "hono" was not put back, and nothing was logged as changed.
    expect((await store.get("work"))?.dependencyAllowlist).toEqual(["npm:zod"]);
    expect(store.writes).toBe(0);
    expect(logged()).toEqual([]);
  });

  it("refuses anyone but the owner, and says so when lists are not set up", async () => {
    const { post, store } = setup({ kind: "anonymous" });
    expect((await post({ action: "set_dependency_list", project: "work", names: "left-pad", reason: "why" })).status).toBe(403);
    expect(store.writes).toBe(0);
    const owner = setup();
    expect((await owner.post({ action: "set_dependency_list", project: "work", names: "left-pad", reason: "why" }, false)).status).toBe(409);
    expect(owner.store.writes).toBe(0);
  });
});

describe("the list as the code-write gate is handed it", () => {
  it("gives the project's own list, whatever repository a write names", async () => {
    const { store } = setup();
    expect(await projectDependencyAllowlist(store, "work")()).toEqual(["npm:hono", "npm:zod"]);
  });

  it("gives an empty list for a project with none, and for a project with no record", async () => {
    const { store } = setup();
    expect(await projectDependencyAllowlist(store, "acme")()).toEqual([]);
    expect(await projectDependencyAllowlist(store, "no-such-project")()).toEqual([]);
  });

  it("passes a store's failure on, so the gate reports a list it could not read", async () => {
    await expect(projectDependencyAllowlist({ get: async () => Promise.reject(new Error("database down")) }, "work")()).rejects.toThrow("database down");
  });
});
