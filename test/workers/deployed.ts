/**
 * The test Worker as deployed to Cloudflare ("execward-test"), for the cases
 * that only mean something on the real platform: isolation and limits
 * (tasks 1.2.2, 1.2.8, 1.1.6) and the stores on a real database.
 *
 * It is the local test Worker (./harness.ts) behind one gate: every request
 * must carry the test secret. With no secret set, or a short one, everything
 * is refused. It holds no credential but that one, and its database holds
 * only what the tests write.
 *
 * And behind one cap (task G.16): it makes only so many sandboxes a day and a
 * billing cycle, because Cloudflare bills them. See ./sandbox-cap.ts.
 */
import { CheckRunner, RegistryOnly } from "./check-runner";
import { codeGateRun, type CodeGateRequest } from "./code-gate-route";
import harness from "./harness";
import { labelWriteRun, type LabelWriteRequest } from "./label-write-route";
import { sandboxCap, type CapDatabase } from "./sandbox-cap";
import { d1QuotaStore, type StateDatabase } from "../../src/storage/d1-stores";

// The Durable Object class the container is bound to (wrangler.deployed.jsonc), and the
// entry point its only allowed outbound requests pass through.
export { CheckRunner, RegistryOnly };

type HarnessEnv = Parameters<typeof harness.fetch>[1];

const MIN_SECRET_CHARS = 32;

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request: Request, env: HarnessEnv & { TEST_SECRET?: string; CHECK_RUNNER?: { getByName(name: string): Pick<CheckRunner, "run"> } }): Promise<Response> {
    const secret = env.TEST_SECRET;
    if (typeof secret !== "string" || secret.length < MIN_SECRET_CHARS) return new Response("not configured", { status: 503 });
    const offered = request.headers.get("authorization") ?? "";
    // Compared as digests, so the time taken says nothing about how much of the secret matched.
    if ((await digest(offered)) !== (await digest(`Bearer ${secret}`))) return new Response("refused", { status: 401 });
    // Task 3.2.1: run a made-up project's checks in a real container. Behind the same secret as everything else.
    if (new URL(request.url).pathname === "/checks") {
      if (request.method !== "POST" || !env.CHECK_RUNNER) return new Response("not found", { status: 404 });
      let body: { files?: unknown; stepSeconds?: unknown };
      try {
        body = (await request.json()) as { files?: unknown; stepSeconds?: unknown };
      } catch {
        return new Response("bad request", { status: 400 });
      }
      // A new object, and so a new container, for every run.
      const runner = env.CHECK_RUNNER.getByName(crypto.randomUUID());
      const results = await runner.run(body.files, typeof body.stepSeconds === "number" ? body.stepSeconds : undefined);
      return Response.json({ results });
    }
    // Task 3.2.1: the code-write gate with the real runner behind it, on a made-up repository.
    if (new URL(request.url).pathname === "/code-gate") {
      if (request.method !== "POST" || !env.CHECK_RUNNER) return new Response("not found", { status: 404 });
      let body: CodeGateRequest;
      try {
        body = (await request.json()) as CodeGateRequest;
      } catch {
        return new Response("bad request", { status: 400 });
      }
      return Response.json(await codeGateRun(body, env.CHECK_RUNNER.getByName(crypto.randomUUID())));
    }
    // Task 3.1.3: the first tool that writes, end to end, with GitHub made up and the ledger in the real database.
    if (new URL(request.url).pathname === "/label-write") {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      let body: LabelWriteRequest;
      try {
        body = (await request.json()) as LabelWriteRequest;
      } catch {
        return new Response("bad request", { status: 400 });
      }
      return Response.json(await labelWriteRun(body, d1QuotaStore(env.DB as unknown as StateDatabase)));
    }
    // Task G.16: every sandbox this Worker makes is counted first, and none is made past the cap.
    const cap = sandboxCap(env.DB as unknown as CapDatabase, () => new Date());
    if (new URL(request.url).pathname === "/sandbox-count") {
      if (request.method !== "GET") return new Response("not found", { status: 404 });
      return cap.countResponse();
    }
    // Everything else reaches the loader only through the cap. The routes above use no loader.
    // A request during which a sandbox was refused is answered with that, whatever it would have said.
    return cap.serve(env.LOADER, (capped) => harness.fetch(request, { ...env, LOADER: capped }));
  },
};
