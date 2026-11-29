/**
 * Reads a repository as it stands on GitHub (task 3.2.1, FR-37).
 *
 * The code-write gate must know three things before a change may reach a
 * branch: which branch is the default, what a file holds now, and what the
 * whole project holds, so the project's tests can be run with the change laid
 * over it (../checks/change-checker.ts). This file answers all three.
 *
 * It only reads. Every request is a GET to api.github.com, sent through the
 * same function as the connector's own (./github.ts), so the host, the method
 * and the handling of the credential are the same.
 *
 * A reader remembers which branch is the default and which commit a branch
 * points at, so that every answer it gives about one change is about the same
 * commit. Make a new reader for every change set: the gate asks for the
 * default branch "now".
 *
 * Where the change will land: on the branch if it exists, otherwise on the
 * default branch, which is what a new branch is taken to start from.
 */
import { UpstreamToolError } from "../broker/broker";
import { MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from "../checks/project-checks";
import { decodeBase64, GITHUB_API, githubGetJson, segment, type GithubConnectorDeps } from "./github";

export interface RepositoryReader {
  /** The repository's default branch. */
  defaultBranch(repository: string): Promise<string>;
  /** One file's text where the change will land, or `undefined` when there is no such file. */
  currentFile(repository: string, branch: string, path: string): Promise<string | undefined>;
  /** Every text file where the change will land, path to text. */
  baseFiles(repository: string, branch: string): Promise<Readonly<Record<string, string>>>;
}

/**
 * The most that is fetched for one project, by the sizes GitHub lists: text
 * and everything else together. Files that are not text are fetched and then
 * left out, so this is what bounds the work, not the size of what is handed on.
 */
export const MAX_REPOSITORY_READ_BYTES = 4 * MAX_PROJECT_BYTES;
/** How many files are fetched at the same time. A Worker may hold six connections open. */
const READS_AT_ONCE = 5;
/** A commit, tree or file name as Git writes it: 40 hex characters, or 64 in a SHA-256 repository. */
const OBJECT_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** A symbolic link, as Git marks it in a tree. */
const LINK_MODE = "120000";

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** `/repos/owner/name`, from `owner/name`. */
function repositoryPath(repository: unknown): string {
  const parts = typeof repository === "string" ? repository.split("/") : [];
  if (parts.length !== 2) throw new UpstreamToolError("a repository is named as owner/name");
  return `/repos/${segment(parts[0], "owner")}/${segment(parts[1], "repo")}`;
}

/** A branch name or file path: every part between its slashes checked and encoded on its own. */
function slashed(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "" || value.length > 500) throw new UpstreamToolError(`the ${name} is not usable in a GitHub address`);
  return value
    .split("/")
    .map((part) => segment(part, name))
    .join("/");
}

function notFound(error: unknown): boolean {
  return error instanceof UpstreamToolError && error.status === 404;
}

/** The text of a file GitHub sent, or `undefined` when the file is not text. */
function textOf(reply: unknown): string | undefined {
  const content = field(reply, "content");
  // A file too large for this kind of answer comes with no content and another encoding.
  if (field(reply, "encoding") !== "base64" || typeof content !== "string") throw new UpstreamToolError("GitHub did not send the file's content");
  return decodeBase64(content);
}

function once<T>(kept: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  let found = kept.get(key);
  if (!found) {
    found = make();
    kept.set(key, found);
  }
  return found;
}

export function githubRepositoryReader(deps: GithubConnectorDeps): RepositoryReader {
  const get = (path: string): Promise<unknown> => githubGetJson(deps, `${GITHUB_API}${path}`);
  const defaults = new Map<string, Promise<string>>();
  const heads = new Map<string, Promise<string>>();

  const defaultBranch = (repository: string): Promise<string> =>
    once(defaults, String(repository).toLowerCase(), async () => {
      const name = field(await get(repositoryPath(repository)), "default_branch");
      if (typeof name !== "string" || name === "" || name.length > 250) throw new UpstreamToolError("GitHub did not say which branch is the default");
      return name;
    });

  /** The commit a branch points at, or `undefined` when there is no such branch. */
  const branchHead = async (repository: string, branch: string): Promise<string | undefined> => {
    let reply: unknown;
    try {
      reply = await get(`${repositoryPath(repository)}/git/ref/heads/${slashed(branch, "branch")}`);
    } catch (error) {
      if (notFound(error)) return undefined;
      throw error;
    }
    const commit = field(field(reply, "object"), "sha");
    // The answer must be about this branch and no other: not a branch whose name only starts the same way.
    if (field(reply, "ref") !== `refs/heads/${branch}` || field(field(reply, "object"), "type") !== "commit" || typeof commit !== "string" || !OBJECT_NAME.test(commit)) {
      throw new UpstreamToolError("GitHub's answer about a branch is not in the form expected");
    }
    return commit;
  };

  /** The commit the change will be laid over: the branch's, or the default branch's when the branch is new. */
  const landing = (repository: string, branch: string): Promise<string> =>
    once(heads, `${String(repository).toLowerCase()} ${branch}`, async () => {
      const own = await branchHead(repository, branch);
      if (own !== undefined) return own;
      const start = await branchHead(repository, await defaultBranch(repository));
      if (start === undefined) throw new UpstreamToolError("the repository's default branch could not be read");
      return start;
    });

  return {
    defaultBranch,

    async currentFile(repository, branch, path) {
      const commit = await landing(repository, branch);
      let reply: unknown;
      try {
        // Asked by commit, not by branch name, so this is the same state `baseFiles` reads.
        reply = await get(`${repositoryPath(repository)}/contents/${slashed(path, "path")}?ref=${commit}`);
      } catch (error) {
        if (notFound(error)) return undefined;
        throw error;
      }
      // A folder is answered as a list, and a link or a submodule says so in `type`.
      if (field(reply, "type") !== "file") throw new UpstreamToolError("that path is not a file");
      const text = textOf(reply);
      if (text === undefined) throw new UpstreamToolError("that file is not text");
      return text;
    },

    async baseFiles(repository, branch) {
      const commit = await landing(repository, branch);
      const where = repositoryPath(repository);
      const listing = await get(`${where}/git/trees/${commit}?recursive=1`);
      const entries = field(listing, "tree");
      // GitHub cuts a very long list short and says so. Half a project is not checked as if it were whole.
      if (field(listing, "truncated") !== false || !Array.isArray(entries)) throw new UpstreamToolError("the repository's files could not be listed whole");

      const wanted: { readonly path: string; readonly name: string }[] = [];
      let listedBytes = 0;
      for (const entry of entries) {
        const type = field(entry, "type");
        if (type === "tree") continue;
        // A submodule or a symbolic link is left out: neither is a file with text of its own.
        if (type !== "blob" || field(entry, "mode") === LINK_MODE) continue;
        const path = field(entry, "path");
        const name = field(entry, "sha");
        const size = field(entry, "size");
        if (typeof path !== "string" || typeof name !== "string" || !OBJECT_NAME.test(name) || typeof size !== "number" || !Number.isFinite(size) || size < 0) {
          throw new UpstreamToolError("GitHub's list of files is not in the form expected");
        }
        listedBytes += size;
        wanted.push({ path, name });
      }
      // Decided from the list alone, before any file is fetched.
      if (wanted.length > MAX_PROJECT_FILES || listedBytes > MAX_REPOSITORY_READ_BYTES) throw new UpstreamToolError("the repository is larger than can be checked");

      const texts: (string | undefined)[] = new Array<string | undefined>(wanted.length).fill(undefined);
      let next = 0;
      let stopped = false;
      const fetchSome = async (): Promise<void> => {
        while (!stopped && next < wanted.length) {
          const index = next;
          next += 1;
          try {
            // A file that is not text (an image, an archive) is left out: the checks are handed text.
            texts[index] = textOf(await get(`${where}/git/blobs/${wanted[index]!.name}`));
          } catch (error) {
            // One file that cannot be read fails the whole read; the others stop asking.
            stopped = true;
            throw error;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, wanted.length) }, fetchSome));
      const files: [path: string, text: string][] = [];
      wanted.forEach((file, index) => {
        const text = texts[index];
        if (text !== undefined) files.push([file.path, text]);
      });
      return Object.fromEntries(files);
    },
  };
}
