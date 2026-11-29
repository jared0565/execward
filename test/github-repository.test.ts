import { describe, expect, it } from "vitest";
import { fakeToken } from "../src/adversarial/fixtures";
import type { CheckResult } from "../src/broker/code-writes";
import { changeChecker } from "../src/checks/change-checker";
import { MAX_PROJECT_FILES } from "../src/checks/project-checks";
import { GITHUB_API, githubGetJson } from "../src/connectors/github";
import { githubRepositoryReader, MAX_REPOSITORY_READ_BYTES } from "../src/connectors/github-repository";

const TOKEN = fakeToken();
const MAIN = "a".repeat(40);
const FIX = "b".repeat(40);

type Entry = string | Uint8Array | "link" | "submodule";

interface World {
  readonly defaultBranch?: unknown;
  /** Branch name to the commit it points at. */
  readonly branches: Record<string, string>;
  /** Commit to the files it holds. */
  readonly commits: Record<string, Record<string, Entry>>;
  /** Changes one answer before it is sent, to try a reply GitHub should never give. */
  readonly bend?: (path: string, reply: unknown) => unknown;
  /** A status for one address, in place of its answer. */
  readonly status?: (path: string) => number | undefined;
}

const base64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const bytesOf = (entry: Entry): Uint8Array => (typeof entry === "string" ? new TextEncoder().encode(entry) : entry instanceof Uint8Array ? entry : new TextEncoder().encode("target"));

/** A made-up GitHub holding one repository, `octo/demo`. It records every request it is sent. */
function github(world: World, token: () => string | undefined = () => TOKEN) {
  const sent: { url: string; init: { method: string; headers: Record<string, string>; redirect: string } }[] = [];
  // Every file gets a made-up Git name; the same file in two commits gets two, which does no harm here.
  const blobs = new Map<string, Entry>();
  const trees = new Map<string, unknown[]>();
  let count = 0;
  for (const [commit, files] of Object.entries(world.commits)) {
    const tree: unknown[] = [{ path: "src", mode: "040000", type: "tree", sha: "c".repeat(40) }];
    for (const [path, entry] of Object.entries(files)) {
      count += 1;
      const name = count.toString(16).padStart(40, "0");
      if (entry === "submodule") tree.push({ path, mode: "160000", type: "commit", sha: name });
      else {
        blobs.set(name, entry);
        tree.push({ path, mode: entry === "link" ? "120000" : "100644", type: "blob", sha: name, size: bytesOf(entry).length });
      }
    }
    trees.set(commit, tree);
  }

  const answer = (path: string, query: URLSearchParams): unknown => {
    if (path === "/repos/octo/demo") return { full_name: "octo/demo", default_branch: world.defaultBranch ?? "main" };
    const rest = path.startsWith("/repos/octo/demo/") ? path.slice("/repos/octo/demo/".length) : undefined;
    if (rest === undefined) return undefined;
    if (rest.startsWith("git/ref/heads/")) {
      const branch = decodeURIComponent(rest.slice("git/ref/heads/".length));
      const commit = world.branches[branch];
      return commit === undefined ? undefined : { ref: `refs/heads/${branch}`, object: { type: "commit", sha: commit } };
    }
    if (rest.startsWith("git/trees/")) {
      const tree = trees.get(rest.slice("git/trees/".length));
      return tree === undefined || query.get("recursive") !== "1" ? undefined : { sha: "d".repeat(40), tree, truncated: false };
    }
    if (rest.startsWith("git/blobs/")) {
      const entry = blobs.get(rest.slice("git/blobs/".length));
      return entry === undefined ? undefined : { encoding: "base64", content: base64(bytesOf(entry)), size: bytesOf(entry).length };
    }
    if (rest.startsWith("contents/")) {
      const files = world.commits[query.get("ref") ?? ""];
      const target = decodeURIComponent(rest.slice("contents/".length));
      const entry = files?.[target];
      if (files && entry === undefined && Object.keys(files).some((name) => name.startsWith(`${target}/`))) return [{ type: "file", name: "inside" }];
      if (entry === undefined) return undefined;
      if (entry === "link") return { type: "symlink", target: "elsewhere" };
      if (entry === "submodule") return { type: "submodule" };
      return { type: "file", encoding: "base64", content: base64(bytesOf(entry)) };
    }
    return undefined;
  };

  const reader = githubRepositoryReader({
    token,
    fetch: async (url, init) => {
      sent.push({ url, init });
      const { pathname, searchParams } = new URL(url);
      const status = world.status?.(pathname);
      if (status !== undefined) return Response.json({ message: `refused, and your token was ${TOKEN}` }, { status });
      const found = answer(pathname, searchParams);
      if (found === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json(world.bend ? world.bend(pathname, found) : found);
    },
  });
  return { reader, sent, paths: () => sent.map((request) => new URL(request.url).pathname) };
}

const PROJECT = { "package.json": '{"name":"demo"}', "src/a.js": "old", "docs/naïve café.md": "héllo ✓" };
const world = (more: Partial<World> = {}): World => ({ branches: { main: MAIN, "execward/fix": FIX }, commits: { [MAIN]: PROJECT, [FIX]: { ...PROJECT, "src/a.js": "on the branch" } }, ...more });

describe("reading a repository from GitHub (task 3.2.1)", () => {
  it("says which branch is the default", async () => {
    expect(await github(world()).reader.defaultBranch("octo/demo")).toBe("main");
    expect(await github(world({ defaultBranch: "trunk" })).reader.defaultBranch("octo/demo")).toBe("trunk");
  });

  it("only ever sends a GET to GitHub's API, with the credential, following no redirect", async () => {
    const { reader, sent } = github(world());
    await reader.defaultBranch("octo/demo");
    await reader.currentFile("octo/demo", "execward/fix", "package.json");
    await reader.baseFiles("octo/demo", "execward/fix");
    expect(sent.length).toBeGreaterThan(4);
    for (const request of sent) {
      expect(new URL(request.url).origin).toBe(GITHUB_API);
      expect(request.init.method).toBe("GET");
      expect(request.init.redirect).toBe("manual");
      expect(request.init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("reads the whole project from the branch when the branch exists", async () => {
    const files = await github(world()).reader.baseFiles("octo/demo", "execward/fix");
    expect(files).toEqual({ ...PROJECT, "src/a.js": "on the branch" });
  });

  it("reads the default branch when the branch is new, since that is where it will start", async () => {
    const { reader, paths } = github(world({ defaultBranch: "trunk", branches: { trunk: MAIN } }));
    expect(await reader.baseFiles("octo/demo", "execward/new")).toEqual(PROJECT);
    expect(await reader.currentFile("octo/demo", "execward/new", "src/a.js")).toBe("old");
    expect(paths()).toContain("/repos/octo/demo/git/ref/heads/execward/new");
    expect(paths()).toContain("/repos/octo/demo/git/ref/heads/trunk");
  });

  it("leaves out what is not a text file: a picture, a symbolic link, a submodule", async () => {
    const picture = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3]);
    const files = await github(world({ commits: { [MAIN]: { ...PROJECT, "logo.png": picture, shortcut: "link", vendor: "submodule", "empty.txt": "" } } })).reader.baseFiles("octo/demo", "main");
    expect(files).toEqual({ ...PROJECT, "empty.txt": "" });
  });

  it("refuses a list of files that GitHub cut short, and fetches no file", async () => {
    const { reader, paths } = github(world({ bend: (path, reply) => (path.includes("/git/trees/") ? { ...(reply as object), truncated: true } : reply) }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("could not be listed whole");
    expect(paths().some((path) => path.includes("/git/blobs/"))).toBe(false);
  });

  it("refuses a list that does not say whether it was cut short", async () => {
    const { reader } = github(world({ bend: (path, reply) => (path.includes("/git/trees/") ? { tree: (reply as { tree: unknown }).tree } : reply) }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("could not be listed whole");
  });

  it("refuses a repository with more files than can be checked, before fetching any", async () => {
    const many = Object.fromEntries(Array.from({ length: MAX_PROJECT_FILES + 1 }, (_, index) => [`f${index}.txt`, "x"]));
    const { reader, paths } = github(world({ commits: { [MAIN]: many } }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("larger than can be checked");
    expect(paths().some((path) => path.includes("/git/blobs/"))).toBe(false);
  });

  it("refuses a repository whose listed sizes add up to more than is fetched, before fetching any", async () => {
    const bend = (path: string, reply: unknown): unknown =>
      path.includes("/git/trees/") ? { ...(reply as object), tree: (reply as { tree: { type: string }[] }).tree.map((entry) => (entry.type === "blob" ? { ...entry, size: MAX_REPOSITORY_READ_BYTES } : entry)) } : reply;
    const { reader, paths } = github(world({ bend }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("larger than can be checked");
    expect(paths().some((path) => path.includes("/git/blobs/"))).toBe(false);
  });

  it("fails the whole read when one file cannot be read", async () => {
    const { reader } = github(world({ status: (path) => (path.endsWith(`/git/blobs/${(2).toString(16).padStart(40, "0")}`) ? 500 : undefined) }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("GitHub answered 500");
  });

  it("fails the read when a file comes without its content", async () => {
    const { reader } = github(world({ bend: (path, reply) => (path.includes("/git/blobs/") ? { encoding: "none", content: "" } : reply) }));
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("did not send the file's content");
  });

  it("refuses a list of files that is not in the form expected", async () => {
    for (const broken of [{ path: 7 }, { sha: "not-a-name" }, { size: "big" }, { size: -1 }]) {
      const bend = (path: string, reply: unknown): unknown =>
        path.includes("/git/trees/") ? { ...(reply as object), tree: (reply as { tree: { type: string }[] }).tree.map((entry) => (entry.type === "blob" ? { ...entry, ...broken } : entry)) } : reply;
      await expect(github(world({ bend })).reader.baseFiles("octo/demo", "main"), JSON.stringify(broken)).rejects.toThrow("not in the form expected");
    }
  });

  it("reads one file, says when there is none, and refuses a folder, a link or a file that is not text", async () => {
    const commits = { [MAIN]: { ...PROJECT, shortcut: "link" as const, "logo.png": new Uint8Array([0xff, 0xfe, 0xfd]) } };
    const { reader } = github(world({ commits, branches: { main: MAIN } }));
    expect(await reader.currentFile("octo/demo", "main", "package.json")).toBe('{"name":"demo"}');
    expect(await reader.currentFile("octo/demo", "main", "docs/naïve café.md")).toBe("héllo ✓");
    expect(await reader.currentFile("octo/demo", "main", "no/such/file.json")).toBeUndefined();
    await expect(reader.currentFile("octo/demo", "main", "src")).rejects.toThrow("not a file");
    await expect(reader.currentFile("octo/demo", "main", "shortcut")).rejects.toThrow("not a file");
    await expect(reader.currentFile("octo/demo", "main", "logo.png")).rejects.toThrow("not text");
  });

  it("answers about one commit: the branch is looked up once, and a file is asked for by that commit", async () => {
    const { reader, sent, paths } = github(world());
    await reader.currentFile("octo/demo", "execward/fix", "src/a.js");
    await reader.baseFiles("octo/demo", "execward/fix");
    await reader.defaultBranch("octo/demo");
    await reader.defaultBranch("OCTO/demo");
    expect(paths().filter((path) => path === "/repos/octo/demo/git/ref/heads/execward/fix").length).toBe(1);
    expect(paths().filter((path) => path === "/repos/octo/demo").length).toBe(1);
    expect(sent.find((request) => request.url.includes("/contents/"))?.url).toBe(`${GITHUB_API}/repos/octo/demo/contents/src/a.js?ref=${FIX}`);
    expect(paths()).toContain(`/repos/octo/demo/git/trees/${FIX}`);
  });

  it("refuses an answer about a branch that is not the one asked for", async () => {
    for (const bent of [{ ref: "refs/heads/execward/fix-2", object: { type: "commit", sha: FIX } }, { ref: "refs/heads/execward/fix", object: { type: "tag", sha: FIX } }, { ref: "refs/heads/execward/fix", object: { type: "commit", sha: "main" } }, [{ ref: "refs/heads/execward/fix" }]]) {
      const { reader } = github(world({ bend: (path, reply) => (path.includes("/git/ref/") ? bent : reply) }));
      await expect(reader.baseFiles("octo/demo", "execward/fix"), JSON.stringify(bent)).rejects.toThrow("not in the form expected");
    }
  });

  it("fails, and does not fall back, when GitHub refuses the question about a branch", async () => {
    const { reader, paths } = github(world({ status: (path) => (path.includes("/git/ref/") ? 403 : undefined) }));
    await expect(reader.baseFiles("octo/demo", "execward/fix")).rejects.toThrow("GitHub answered 403");
    expect(paths().some((path) => path.includes("/git/trees/"))).toBe(false);
  });

  it("fails for a repository it cannot see, or one with nothing on its default branch", async () => {
    const { reader } = github(world());
    await expect(reader.defaultBranch("octo/other")).rejects.toThrow("GitHub answered 404");
    await expect(reader.baseFiles("octo/other", "execward/fix")).rejects.toThrow("GitHub answered 404");
    await expect(github(world({ branches: {} })).reader.baseFiles("octo/demo", "execward/fix")).rejects.toThrow("default branch could not be read");
    await expect(github(world({ defaultBranch: 7 })).reader.defaultBranch("octo/demo")).rejects.toThrow("did not say which branch");
  });

  it("sends nothing for a name that could change where the request goes", async () => {
    const { reader, sent } = github(world());
    for (const repository of ["octo", "octo/demo/extra", "../demo", "octo/..", "octo/de?mo", "octo/de#mo", "octo/de%2Fmo", "", 7 as unknown as string]) {
      await expect(reader.defaultBranch(repository), String(repository)).rejects.toThrow();
      await expect(reader.baseFiles(repository, "main"), String(repository)).rejects.toThrow();
    }
    for (const branch of ["", "../main", "a/../b", "a//b", "a?b", "a#b", "a%2Fb", "a\\b", "x".repeat(501)]) {
      await expect(reader.baseFiles("octo/demo", branch), branch).rejects.toThrow();
    }
    expect(sent).toEqual([]);
    // The repository and branch are good here, so the branch is looked up; the file is never asked for.
    for (const path of ["", "../package.json", "a/../b", "a//b", "a?ref=main", "/etc/passwd"]) {
      await expect(reader.currentFile("octo/demo", "main", path), path).rejects.toThrow();
    }
    expect(sent.some((request) => request.url.includes("/contents/"))).toBe(false);
  });

  it("never puts the credential in an error", async () => {
    const { reader } = github(world({ status: () => 401 }));
    const error = await reader.defaultBranch("octo/demo").catch((caught: unknown) => caught);
    expect(String(error)).toContain("GitHub answered 401");
    expect(String(error)).not.toContain(TOKEN);
  });

  it("fails with no credential, and sends nothing", async () => {
    const { reader, sent } = github(world(), () => undefined);
    await expect(reader.baseFiles("octo/demo", "main")).rejects.toThrow("no credential");
    expect(sent).toEqual([]);
  });
});

describe("the reader behind the gate's checks", () => {
  const PASS: readonly CheckResult[] = [{ name: "tests", passed: true }];
  const change = { repository: "octo/demo", branch: "execward/new", writes: [], files: { "src/a.js": "new", "src/c.js": "added" } };

  it("does not check a project that holds a path the runner does not take", async () => {
    let ran = false;
    // PROJECT holds a file whose name has accented letters and a space: read correctly, and still refused by the runner's rule.
    const { reader } = github(world());
    const results = await changeChecker({ baseFiles: reader.baseFiles, run: async () => ((ran = true), PASS) })(change);
    expect(results).toEqual([{ name: "setup", passed: false }]);
    expect(ran).toBe(false);
  });

  it("hands the runner the real project with the change laid over it", async () => {
    const ran: Record<string, string>[] = [];
    const plain = { "package.json": '{"name":"demo"}', "src/a.js": "old", "src/b.js": "kept" };
    const { reader } = github(world({ commits: { [MAIN]: plain } }));
    const check = changeChecker({ baseFiles: reader.baseFiles, run: async (files) => (ran.push({ ...files }), PASS) });
    expect(await check(change)).toEqual(PASS);
    expect(ran).toEqual([{ ...plain, "src/a.js": "new", "src/c.js": "added" }]);
  });

  it("reports a repository that cannot be read as a check that did not pass, and runs nothing", async () => {
    let ran = false;
    const { reader } = github(world({ status: (path) => (path.includes("/git/trees/") ? 502 : undefined) }));
    const results = await changeChecker({ baseFiles: reader.baseFiles, run: async () => ((ran = true), PASS) })(change);
    expect(results).toEqual([{ name: "setup", passed: false }]);
    expect(ran).toBe(false);
  });
});

describe("one request to GitHub", () => {
  it("is not sent anywhere but GitHub's API, whatever address it is given", async () => {
    const sent: string[] = [];
    const deps = { token: () => TOKEN, fetch: async (url: string) => (sent.push(url), Response.json({})) };
    for (const url of ["https://api.github.com.evil.example/repos/a/b", "https://evil.example/", "http://api.github.com/repos/a/b", "https://api.github.com:8443/x", "not an address", ""]) {
      await expect(githubGetJson(deps, url), url).rejects.toThrow("not on GitHub's API");
    }
    expect(sent).toEqual([]);
    await githubGetJson(deps, `${GITHUB_API}/repos/a/b`);
    expect(sent).toEqual([`${GITHUB_API}/repos/a/b`]);
  });
});
