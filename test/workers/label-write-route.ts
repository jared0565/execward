/**
 * The first tool that writes, end to end, for the test Worker only (task 3.1.3).
 *
 * One request is one made-up run: a script adds a label to an issue. Everything
 * but GitHub is the product's own code: the tool's pinned definition and policy,
 * the broker's dry run, the door for writes with the project's grant, the code
 * that sends a checked set, and the write ledger kept in this Worker's real
 * database. GitHub is made up: it says which repository a name is, and counts
 * what it is sent. Nothing leaves the Worker.
 */
import { brokerHost } from "../../src/broker/broker";
import { ownerGrant } from "../../src/broker/own-projects";
import { memoryPolicyStore } from "../../src/broker/policy-store";
import { memoryQuotaStore, type QuotaStore } from "../../src/broker/quotas";
import { grantedDoor } from "../../src/broker/write-door";
import { quotaWriteLedger } from "../../src/broker/write-ledger";
import { githubUpstream } from "../../src/connectors/github";
import { githubAllPins, githubToolEffect, githubWritePinsAndPolicy, githubWriteSend, githubWriteTargets } from "../../src/connectors/github-writes";
import { registry } from "../../src/registry/registry";

export interface LabelWriteRequest {
  readonly project?: unknown;
  /** The number the made-up GitHub gives for the repository named in the call. */
  readonly repositoryId?: unknown;
  readonly issue?: unknown;
  readonly label?: unknown;
}

export interface LabelWriteReply {
  /** What became of the call during the run: recorded, or the code it was refused with. */
  readonly recorded: string;
  /** What became of the set once the script had ended. */
  readonly status?: string;
  readonly alreadyMade?: boolean;
  /** The addresses the made-up GitHub was sent a write at. */
  readonly posts: readonly string[];
  /** What the made-up GitHub was sent as the body of each write. */
  readonly bodies: readonly string[];
}

export async function labelWriteRun(body: LabelWriteRequest, ledgerStore: QuotaStore): Promise<LabelWriteReply> {
  const project = typeof body.project === "string" ? body.project : "";
  const posts: string[] = [];
  const bodies: string[] = [];
  const github = {
    token: () => "made-up-token-for-the-test-worker",
    fetch: async (url: string, init: { method: "GET" | "POST"; body?: string }) => {
      if (init.method === "GET") return Response.json({ id: body.repositoryId });
      posts.push(url);
      bodies.push(init.body ?? "");
      return Response.json([{ name: "not handed back" }]);
    },
  };
  const { records } = await githubWritePinsAndPolicy();
  const pins = await githubAllPins();
  const pinned = registry({ pins, current: async (path) => pins.find((pin) => pin.path === path)?.definition });
  const host = brokerHost({
    store: memoryPolicyStore(records),
    upstream: githubUpstream(github),
    effectOf: githubToolEffect,
    definitionFor: (record) => pinned.definitionFor(record),
    writes: "record",
    // The project's own grant, as production reads it: a project that is not named has none.
    writeDoor: grantedDoor(ownerGrant(project), githubWriteSend(github), githubWriteTargets(github)),
    // The ledger is kept in the real database. The day's limit is counted in memory, so a
    // day of test runs does not use it up.
    ledger: quotaWriteLedger(ledgerStore, { project, runId: crypto.randomUUID() }, () => Date.now()),
    quotas: { store: memoryQuotaStore(), project, now: () => Date.now() },
  });
  try {
    await host.callTool("github_add_issue_label", { owner: "someone", repo: "thing", issue_number: body.issue, label: body.label });
  } catch {
    await host.close?.();
    return { recorded: host.securityError()?.code ?? "refused", posts, bodies };
  }
  await host.close?.();
  const outcome = await host.commitWrites();
  const first = outcome.status === "committed" ? outcome.done[0] : undefined;
  return { recorded: "recorded", status: outcome.status, ...(first?.alreadyMade === true ? { alreadyMade: true } : {}), posts, bodies };
}
