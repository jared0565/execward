/**
 * Measures the latency the core adds to a run (task 1.9.4), on the deployed
 * test Worker.
 *
 *   npm run measure:latency            40 samples of each case
 *   npm run measure:latency -- 100     100 samples of each case
 *
 * Each case is timed from this machine. The baseline is a request the test
 * Worker refuses at its gate, which costs the network and the Worker's start
 * and nothing else. A case's added latency is its time less the baseline's.
 * The Worker's own figure for the run (`durationMs`) is reported beside it;
 * a Worker's clock only moves when it waits, so that figure leaves out
 * processor time.
 *
 * The address and test secret are read as the deployed tests read them.
 *
 * Every timed run of a script makes a sandbox on Cloudflare, which Cloudflare bills:
 * 11 of the cases below make one for each sample and each warm-up request. At the
 * usual 40 samples that is 462 sandboxes, more than the test Worker will make in a
 * day (task G.16), so the usual size is refused and 25 samples is the most that fits.
 * It does not start without the project owner's approval for the run (task G.17,
 * ./paid-run.ts).
 */
import { SANDBOX_CAP } from "../test/workers/sandbox-cap";
import { paidRunOrExit, testWorkerSetting } from "./paid-run";

const SAMPLES = Number(process.argv[2] ?? 40);
/** Requests sent before the timed ones, so a cold start is not counted. */
const WARM_UPS = 2;

interface Case {
  readonly name: string;
  readonly route: string;
  readonly body: unknown;
  readonly authorised: boolean;
  /** Set on a case that is turned away before a sandbox is made. */
  readonly noSandbox?: true;
}

const calls = (count: number): string => `let last;\nfor (let i = 0; i < ${count}; i++) last = await tools.test_echo({ i });\nreturn last.args.i;`;

/** The same loop over a tool of the invented GitHub, for the routes that have a policy table. */
const reads = (count: number): string =>
  `let last;
for (let i = 0; i < ${count}; i++) last = await tools.github_get_repository({ owner: "northwind-labs", repo: "web-dashboard" });
return last ? last.name : null;`;
const brokered = (name: string, route: string, count: number): Case => ({ name, route, body: { input: { script: count === 0 ? "return 1 + 1;" : reads(count), project: "eval" } }, authorised: true });

/** A project may start 10 runs a minute. The timed runs are spread over this many, so none comes near it. */
const PROJECTS = 60;
let runsSent = 0;
/** The body to send: for a run on the database, under the next project in turn. */
function bodyFor(item: Case): unknown {
  if (item.route !== "/service") return item.body;
  const input = (item.body as { input: Record<string, unknown> }).input;
  return { input: { ...input, project: `eval-${runsSent++ % PROJECTS}` } };
}

const CASES: readonly Case[] = [
  { name: "baseline: refused at the gate", route: "/code-tool", body: {}, authorised: false, noSandbox: true },
  { name: "script with no tool call", route: "/code-tool", body: { script: "return 1 + 1;", project: "work" }, authorised: true },
  { name: "script with 1 tool call", route: "/code-tool", body: { script: calls(1), project: "work" }, authorised: true },
  { name: "script with 10 tool calls", route: "/code-tool", body: { script: calls(10), project: "work" }, authorised: true },
  { name: "script with 50 tool calls", route: "/code-tool", body: { script: calls(50), project: "work" }, authorised: true },
  { name: "refused by the static check", route: "/code-tool", body: { script: `return fetch("https://example.com");`, project: "work" }, authorised: true, noSandbox: true },
  // The broker and its checks, with every store in memory.
  brokered("in memory: no tool call", "/fixture", 0),
  brokered("in memory: 1 tool call", "/fixture", 1),
  brokered("in memory: 10 tool calls", "/fixture", 10),
  // The code tool as production will serve it: policy, project classes, switches, quota counters
  // and the audit log all on the database (src/service.ts).
  brokered("on the database: no tool call", "/service", 0),
  brokered("on the database: 1 tool call", "/service", 1),
  brokered("on the database: 10 tool calls", "/service", 10),
  brokered("on the database: 50 tool calls", "/service", 50),
];

// Before anything is sent: the size, then the approval, then the test Worker's own count.
const SANDBOX_CASES = CASES.filter((item) => !item.noSandbox).length;
const PLANNED = SANDBOX_CASES * (SAMPLES + WARM_UPS);
if (!Number.isInteger(SAMPLES) || SAMPLES < 1) {
  console.error("Not started. Give the number of samples as a whole number of 1 or more.");
  process.exit(1);
}
if (PLANNED > SANDBOX_CAP.perDay) {
  const most = Math.floor(SANDBOX_CAP.perDay / SANDBOX_CASES) - WARM_UPS;
  console.error(
    `Not started. ${SAMPLES} samples of each case would make ${PLANNED} sandboxes, and the test Worker makes at most ${SANDBOX_CAP.perDay} a day. ` +
      `Give ${most} samples or fewer: npm run measure:latency -- ${most}`,
  );
  process.exit(1);
}
const paidRun = await paidRunOrExit({ what: "The latency measurement", planned: PLANNED });

const URL_BASE = testWorkerSetting("EXECWARD_TEST_URL");
const SECRET = testWorkerSetting("EXECWARD_TEST_SECRET");

function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
}

async function sample(item: Case): Promise<{ ms: number; inside?: number }> {
  const started = performance.now();
  const response = await fetch(`${URL_BASE}${item.route}`, {
    method: "POST",
    headers: item.authorised ? { authorization: `Bearer ${SECRET}` } : {},
    body: JSON.stringify(bodyFor(item)),
  });
  const text = await response.text();
  const ms = performance.now() - started;
  if (item.authorised !== response.ok) throw new Error(`"${item.name}" answered ${response.status}`);
  if (!item.authorised) return { ms };
  const status = (JSON.parse(text) as { output?: { status?: string } }).output?.status;
  // A run that was refused or failed would be timed as if it had worked.
  if (status !== "completed" && !item.name.startsWith("refused")) throw new Error(`"${item.name}" ended as ${String(status)}: ${text.slice(0, 300)}`);
  const inside = (JSON.parse(text) as { output?: { report?: { durationMs?: number } } }).output?.report?.durationMs;
  return typeof inside === "number" ? { ms, inside } : { ms };
}

// Empty tables, the policy filled and Code Mode on, once, before anything is timed.
const setup = await fetch(`${URL_BASE}/service`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ setup: true, projects: PROJECTS }) });
if (!setup.ok) throw new Error(`the setup answered ${setup.status}`);

const rows: { name: string; median: number; p95: number; inside: number }[] = [];
for (const item of CASES) {
  // Unmeasured requests first, so a cold start is not counted.
  for (let i = 0; i < WARM_UPS; i++) await sample(item);
  const taken: number[] = [];
  const inside: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const one = await sample(item);
    taken.push(one.ms);
    if (one.inside !== undefined) inside.push(one.inside);
  }
  taken.sort((a, b) => a - b);
  inside.sort((a, b) => a - b);
  rows.push({ name: item.name, median: quantile(taken, 0.5), p95: quantile(taken, 0.95), inside: quantile(inside, 0.5) });
}
await paidRun.finish();

const baseline = rows[0];
if (!baseline) throw new Error("no baseline");
console.log(`${SAMPLES} samples of each case, one at a time, after two warm-up requests.\n`);
console.log("| Case | Median | 95th percentile | Added over baseline (median) | Worker's own figure (median) |");
console.log("|---|---|---|---|---|");
for (const row of rows) {
  const added = row === baseline ? "—" : `${Math.round(row.median - baseline.median)} ms`;
  const inside = Number.isNaN(row.inside) ? "—" : `${Math.round(row.inside)} ms`;
  console.log(`| ${row.name} | ${Math.round(row.median)} ms | ${Math.round(row.p95)} ms | ${added} | ${inside} |`);
}
