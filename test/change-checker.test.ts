import { describe, expect, it } from "vitest";
import type { CheckResult, CodeChange } from "../src/broker/code-writes";
import { changeChecker } from "../src/checks/change-checker";

const change = (files: Record<string, string>): CodeChange => ({ repository: "acme/site", branch: "execward/fix", writes: [], files });
const PASS: readonly CheckResult[] = [{ name: "tests", passed: true }];

describe("joining the gate to a check runner (task 3.2.1)", () => {
  it("lays the change over the project as it stands and runs the checks on the result", async () => {
    const asked: [string, string][] = [];
    const ran: Record<string, string>[] = [];
    const check = changeChecker({
      baseFiles: async (repository, branch) => {
        asked.push([repository, branch]);
        return { "package.json": "{}", "src/a.js": "old", "src/b.js": "kept" };
      },
      run: async (files) => {
        ran.push({ ...files });
        return PASS;
      },
    });
    expect(await check(change({ "src/a.js": "new", "src/c.js": "added" }))).toEqual(PASS);
    expect(asked).toEqual([["acme/site", "execward/fix"]]);
    expect(ran).toEqual([{ "package.json": "{}", "src/a.js": "new", "src/b.js": "kept", "src/c.js": "added" }]);
  });

  it("checks a change that is the project's first files", async () => {
    const check = changeChecker({ baseFiles: async () => ({}), run: async () => PASS });
    expect(await check(change({ "package.json": "{}" }))).toEqual(PASS);
  });

  it("reports a project it cannot read as a check that did not pass, and runs nothing", async () => {
    for (const baseFiles of [async () => Promise.reject(new Error("GitHub is down: secret detail")), async () => undefined, async () => [], async () => ({ "../escape": "x" }), async () => ({ "a.js": 7 })] as (() => Promise<Record<string, string>>)[]) {
      let ran = false;
      const results = await changeChecker({ baseFiles, run: async () => ((ran = true), PASS) })(change({ "a.js": "x" }));
      expect(results).toEqual([{ name: "setup", passed: false }]);
      expect(JSON.stringify(results)).not.toContain("secret detail");
      expect(ran).toBe(false);
    }
  });

  it("reports a runner that fails, or says nothing, as a check that did not pass", async () => {
    for (const run of [async () => Promise.reject(new Error("the container went away")), async () => [], async () => undefined] as (() => Promise<readonly CheckResult[]>)[]) {
      expect(await changeChecker({ baseFiles: async () => ({ "package.json": "{}" }), run })(change({ "a.js": "x" }))).toEqual([{ name: "setup", passed: false }]);
    }
  });

  it("passes the runner's own answer on unchanged, pass or fail", async () => {
    const failing: readonly CheckResult[] = [
      { name: "lint", passed: true },
      { name: "tests", passed: false },
    ];
    expect(await changeChecker({ baseFiles: async () => ({ "package.json": "{}" }), run: async () => failing })(change({ "a.js": "x" }))).toEqual(failing);
  });
});
