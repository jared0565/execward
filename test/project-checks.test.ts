import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { INSTALL_SECONDS, MAX_PROJECT_FILES, projectFilesOk, projectNeedsInstall, registryRequest, runProjectChecks, WORKSPACE, WRITE_FILES_SCRIPT, type CheckContainer } from "../src/checks/project-checks";

const manifest = (more: Record<string, unknown> = {}) => JSON.stringify({ name: "fixture", scripts: { test: "node --test" }, ...more });

/** A made-up container: records what it is asked to run and answers from a table. */
function fake(exits: { readonly write?: number; readonly install?: number; readonly lint?: number; readonly test?: number; readonly throwOn?: string } = {}) {
  const ran: { argv: readonly string[]; cwd?: string; stdin?: string; env?: Readonly<Record<string, string>> }[] = [];
  const container: CheckContainer = {
    async exec(argv, options = {}) {
      ran.push({ argv, ...(options.cwd === undefined ? {} : { cwd: options.cwd }), ...(options.stdin === undefined ? {} : { stdin: options.stdin }), ...(options.env === undefined ? {} : { env: options.env }) });
      const script = argv[0] === "node" ? "write" : argv.includes("install") ? "install" : (argv[argv.length - 1] ?? "");
      if (exits.throwOn === script) throw new Error("the container went away: secret detail");
      return { exitCode: (script === "write" ? exits.write : script === "install" ? exits.install : script === "lint" ? exits.lint : exits.test) ?? 0 };
    },
  };
  return { container, ran };
}

describe("running a project's checks (FR-37, task 3.2.1)", () => {
  it("writes the project, then runs its tests under a time limit, and reports a pass", async () => {
    const { container, ran } = fake();
    const files = { "package.json": manifest(), "test/a.test.js": "// a test" };
    expect(await runProjectChecks(container, files)).toEqual([{ name: "tests", passed: true }]);
    expect(ran.map((call) => call.argv[0])).toEqual(["node", "timeout"]);
    expect(ran[0]).toMatchObject({ argv: ["node", "-e", WRITE_FILES_SCRIPT, WORKSPACE], stdin: JSON.stringify(files) });
    expect(ran[1]).toMatchObject({ argv: ["timeout", "--kill-after=5", "120", "npm", "run", "--silent", "test"], cwd: WORKSPACE });
  });

  it("reports a failing test as not passed", async () => {
    const { container } = fake({ test: 1 });
    expect(await runProjectChecks(container, { "package.json": manifest() })).toEqual([{ name: "tests", passed: false }]);
  });

  it("counts a check that ran out of time as not passed", async () => {
    // `timeout` exits with 124 when it had to stop the command.
    const { container, ran } = fake({ test: 124 });
    expect(await runProjectChecks(container, { "package.json": manifest() }, { stepSeconds: 7 })).toEqual([{ name: "tests", passed: false }]);
    expect(ran[1]?.argv[2]).toBe("7");
  });

  it("keeps the time limit within bounds whatever it is asked for", async () => {
    for (const [asked, used] of [
      [0, "1"],
      [-5, "1"],
      [99999, "600"],
      [2.9, "2"],
    ] as const) {
      const { container, ran } = fake();
      await runProjectChecks(container, { "package.json": manifest() }, { stepSeconds: asked });
      expect(ran[1]?.argv[2]).toBe(used);
    }
  });

  it("runs the linter first when the project has one, and stops at the first check that fails", async () => {
    const files = { "package.json": manifest({ scripts: { test: "node --test", lint: "node lint.js" } }) };
    const passing = fake();
    expect(await runProjectChecks(passing.container, files)).toEqual([
      { name: "lint", passed: true },
      { name: "tests", passed: true },
    ]);
    const failing = fake({ lint: 2 });
    expect(await runProjectChecks(failing.container, files)).toEqual([{ name: "lint", passed: false }]);
    // The tests were not run after the linter failed.
    expect(failing.ran.length).toBe(2);
  });

  it("reports a project with no test script as not passed, without running anything", async () => {
    for (const scripts of [{}, { test: "" }, { test: "  " }, { test: 7 }, { lint: "eslint ." }]) {
      const { container, ran } = fake();
      expect(await runProjectChecks(container, { "package.json": JSON.stringify({ scripts }) })).toEqual([{ name: "tests", passed: false }]);
      expect(ran).toEqual([]);
    }
  });

  it("reports a project that needs anything installed as not passed: nothing can be installed here", async () => {
    for (const more of [{ dependencies: { zod: "^3.0.0" } }, { devDependencies: { vitest: "^2.0.0" } }, { optionalDependencies: { x: "1.0.0" } }, { peerDependencies: { y: "1.0.0" } }, { bundleDependencies: ["z"] }, { dependencies: "zod" }]) {
      const { container, ran } = fake();
      expect(await runProjectChecks(container, { "package.json": manifest(more) }), JSON.stringify(more)).toEqual([{ name: "install", passed: false }]);
      expect(ran).toEqual([]);
    }
    // Empty tables are not dependencies.
    const { container } = fake();
    expect(await runProjectChecks(container, { "package.json": manifest({ dependencies: {}, devDependencies: {} }) })).toEqual([{ name: "tests", passed: true }]);
  });

  it("reports a project it cannot read or write as not passed", async () => {
    for (const files of [undefined, null, [], {}, { "src/a.js": "x" }, { "package.json": "not json" }, { "package.json": "[]" }, { "package.json": manifest(), "../escape.js": "x" }, { "package.json": manifest(), "/abs.js": "x" }, { "package.json": manifest(), "a.js": 7 }]) {
      const { container, ran } = fake();
      expect(await runProjectChecks(container, files), JSON.stringify(files)).toEqual([{ name: "setup", passed: false }]);
      expect(ran).toEqual([]);
    }
    const unwritable = fake({ write: 3 });
    expect(await runProjectChecks(unwritable.container, { "package.json": manifest() })).toEqual([{ name: "setup", passed: false }]);
    expect(unwritable.ran.length).toBe(1);
  });

  it("treats a container that fails as a check that did not pass, and passes none of its words on", async () => {
    for (const throwOn of ["write", "test"]) {
      const { container } = fake({ throwOn });
      const results = await runProjectChecks(container, { "package.json": manifest() });
      expect(results.every((result) => result.passed === false) && results.length === 1).toBe(true);
      expect(JSON.stringify(results)).not.toContain("secret detail");
    }
  });

  it("refuses too many files, too much text and paths that are not plain", () => {
    expect(projectFilesOk({ "a.js": "x" })).toBe(true);
    expect(projectFilesOk(Object.fromEntries(Array.from({ length: MAX_PROJECT_FILES + 1 }, (_, index) => [`f${index}.js`, ""])))).toBe(false);
    expect(projectFilesOk({ "a.js": "x".repeat(5 * 1024 * 1024 + 1) })).toBe(false);
    for (const path of ["", "a\\b.js", "a//b.js", "./a.js", "a/../b.js", "a\nb.js", " a.js", "a.js "]) expect(projectFilesOk({ [path]: "x" }), JSON.stringify(path)).toBe(false);
  });

  it("takes the brackets web projects use in file names, and nothing else new (the owner's choice, 2026-11-29)", () => {
    for (const path of ["app/[id]/page.js", "app/[...slug]/page.js", "app/[[...slug]]/page.js", "app/(shop)/cart/page.js", "app/@modal/(.)photo/[id]/page.js", "pages/[lang]/[id].test.js", "notes (old).md"]) {
      expect(projectFilesOk({ [path]: "x" }), path).toBe(true);
    }
    // Brackets do not make a way out of the project folder, and no other sign came in with them.
    for (const path of ["[id]/../a.js", "(..)/a.js/../../b","[id]/../../etc/passwd", "/[id]/a.js", "[id]//a.js", "[id]\\a.js", "a/[id] /b.js", "a/ [id]/b.js", "a${b}.js", "$(id).js", "a{b}.js", "a*b.js", "a?b.js", "a;b.js", "a|b.js", "a&b.js", "a<b.js", "a>b.js", "a`b`.js", "a'b.js", 'a"b.js', "~a.js", "a#b.js", "a%b.js", "a!b.js", "a=b.js", "a,b.js", "a:b.js", "a\tb.js", "a\u0000b.js"]) {
      expect(projectFilesOk({ [path]: "x" }), JSON.stringify(path)).toBe(false);
    }
  });
});

describe("installing a project's dependencies, where the container can read the registry (task 3.2.1)", () => {
  const files = { "package.json": manifest({ dependencies: { ms: "2.1.3" } }) };

  it("installs with every install script off, from the stock registry, before any check", async () => {
    const { container, ran } = fake();
    expect(await runProjectChecks(container, files, { install: true, env: { NODE_EXTRA_CA_CERTS: "/ca.crt" } })).toEqual([
      { name: "install", passed: true },
      { name: "tests", passed: true },
    ]);
    expect(ran.map((call) => call.argv[0])).toEqual(["node", "timeout", "timeout"]);
    expect(ran[1]).toMatchObject({ argv: ["timeout", "--kill-after=5", String(INSTALL_SECONDS), "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "--registry", "https://registry.npmjs.org/"], cwd: WORKSPACE });
    // The caller's settings reach every command, and npm is not told to stay offline.
    for (const call of ran) expect(call.env).toMatchObject({ NODE_EXTRA_CA_CERTS: "/ca.crt", CI: "true" });
    expect(ran[1]?.env?.npm_config_offline).toBeUndefined();
  });

  it("stops when the install fails, and runs no check", async () => {
    const { container, ran } = fake({ install: 1 });
    expect(await runProjectChecks(container, files, { install: true })).toEqual([{ name: "install", passed: false }]);
    expect(ran.length).toBe(2);
  });

  it("installs nothing, and stays offline, for a project with nothing to install", async () => {
    const { container, ran } = fake();
    expect(await runProjectChecks(container, { "package.json": manifest() }, { install: true })).toEqual([{ name: "tests", passed: true }]);
    expect(ran.some((call) => call.argv.includes("install"))).toBe(false);
    expect(ran[1]?.env?.npm_config_offline).toBe("true");
  });

  it("cannot have its own settings overridden by the caller's", async () => {
    const { container, ran } = fake();
    await runProjectChecks(container, { "package.json": manifest() }, { env: { CI: "false", npm_config_offline: "false", HOME: "/root" } });
    expect(ran[1]?.env).toMatchObject({ CI: "true", npm_config_offline: "true", HOME: "/tmp" });
  });

  it("tells whether a project needs anything installed", () => {
    expect(projectNeedsInstall(files)).toBe(true);
    expect(projectNeedsInstall({ "package.json": manifest() })).toBe(false);
    for (const unclear of [undefined, {}, { "a.js": "x" }, { "package.json": "not json" }, { "package.json": "[]" }]) expect(projectNeedsInstall(unclear)).toBeUndefined();
  });

  it("lets out only a read of the stock registry over HTTPS", () => {
    expect(registryRequest("GET", "https://registry.npmjs.org/ms")).toBe("https://registry.npmjs.org/ms");
    expect(registryRequest("HEAD", "https://registry.npmjs.org/@scope%2fname?write=true")).toBe("https://registry.npmjs.org/@scope%2fname?write=true");
    expect(registryRequest("GET", "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz")).toBe("https://registry.npmjs.org/ms/-/ms-2.1.3.tgz");
    for (const [method, address] of [
      ["POST", "https://registry.npmjs.org/ms"],
      ["PUT", "https://registry.npmjs.org/ms"],
      ["DELETE", "https://registry.npmjs.org/ms"],
      ["get", "https://registry.npmjs.org/ms"],
      ["GET", "http://registry.npmjs.org/ms"],
      ["GET", "https://registry.npmjs.org:8443/ms"],
      ["GET", "https://user:pass@registry.npmjs.org/ms"],
      ["GET", "https://registry.npmjs.org.evil.example/ms"],
      ["GET", "https://evil.example/registry.npmjs.org"],
      ["GET", "https://registry.yarnpkg.com/ms"],
      ["GET", "not an address"],
      ["GET", ""],
    ] as const) {
      expect(registryRequest(method, address), `${method} ${address}`).toBeUndefined();
    }
  });
});

describe("the script that writes the files inside the container", () => {
  const run = (root: string, files: unknown) => spawnSync(process.execPath, ["-e", WRITE_FILES_SCRIPT, root], { input: JSON.stringify(files), encoding: "utf8" });

  it("writes each file under the folder it is given, making folders as needed", () => {
    const root = mkdtempSync(join(tmpdir(), "execward-checks-"));
    try {
      expect(run(root, { "package.json": "{}", "src/deep/a.js": "export {};" }).status).toBe(0);
      expect(readFileSync(join(root, "src", "deep", "a.js"), "utf8")).toBe("export {};");
      expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{}");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops, writing nothing outside, when a path leaves the folder", () => {
    const root = mkdtempSync(join(tmpdir(), "execward-checks-"));
    try {
      const inner = join(root, "inner");
      expect(run(inner, { "../escaped.js": "x" }).status).toBe(3);
      expect(run(inner, { "ok.js": 7 }).status).toBe(3);
      expect(() => readFileSync(join(root, "escaped.js"))).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
