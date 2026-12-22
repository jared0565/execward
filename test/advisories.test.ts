import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CRITICAL_PATCH_WINDOW_HOURS,
  issueBody,
  issueTitle,
  parseNpmAudit,
  patchDeadline,
  renderAdvisoryReport,
} from "../src/supply-chain/advisories";

const FOUND = new Date("2026-11-23T06:17:00Z");

/** The shape `npm audit --json` writes, cut down. */
function audit(): Record<string, unknown> {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      "left-pad": {
        name: "left-pad",
        severity: "critical",
        via: [
          {
            source: 1,
            name: "left-pad",
            title: "Remote code execution in left-pad",
            url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
            severity: "critical",
          },
        ],
        fixAvailable: true,
      },
      "uses-left-pad": {
        name: "uses-left-pad",
        severity: "critical",
        // Arrives through another package: a string, not an advisory of its own.
        via: ["left-pad"],
        fixAvailable: true,
      },
      slowlib: {
        name: "slowlib",
        severity: "moderate",
        via: [
          {
            source: 2,
            name: "slowlib",
            title: "Slow regular expression",
            url: "https://github.com/advisories/GHSA-dddd-eeee-ffff",
            severity: "moderate",
          },
        ],
        fixAvailable: false,
      },
    },
    metadata: { vulnerabilities: { critical: 2, moderate: 1, total: 3 } },
  };
}

const CLEAN = { auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } };

describe("parseNpmAudit", () => {
  it("lists each advisory once, worst first", () => {
    const advisories = parseNpmAudit(audit());
    expect(advisories.map((item) => `${item.severity} ${item.package} ${item.id}`)).toEqual([
      "critical left-pad GHSA-aaaa-bbbb-cccc",
      "moderate slowlib GHSA-dddd-eeee-ffff",
    ]);
    expect(advisories[1]?.fixAvailable).toBe(false);
  });

  it("returns nothing for a clean report", () => {
    expect(parseNpmAudit(CLEAN)).toEqual([]);
  });

  it("throws on a failed audit, so it is never read as clean", () => {
    expect(() => parseNpmAudit({ error: { code: "ENOTFOUND", summary: "request failed" } })).toThrow("npm audit failed");
    expect(() => parseNpmAudit({})).toThrow("no vulnerabilities or metadata");
    expect(() => parseNpmAudit(null)).toThrow("not a JSON object");
    expect(() => parseNpmAudit("")).toThrow("not a JSON object");
  });

  it("throws when npm counts a flaw that the list does not show, so a changed format is not read as clean (task G.26)", () => {
    const counted = (vulnerabilities: unknown, counts: unknown) => () => parseNpmAudit({ auditReportVersion: 3, vulnerabilities, metadata: { vulnerabilities: counts } });
    // Entries of a shape this does not know: no `via`, and one with no address.
    expect(counted({ "left-pad": { severity: "critical", advisories: ["GHSA-aaaa"] } }, { critical: 1, total: 1 })).toThrow("npm counts 1");
    expect(counted({ "left-pad": { severity: "low", via: [{ title: "A flaw", severity: "low" }] } }, { critical: 0, total: 1 })).toThrow("npm counts 1");
    // One that can be read must not hide a critical one that cannot.
    const readable = { name: "slowlib", via: [{ name: "slowlib", title: "Slow", url: "https://github.com/advisories/GHSA-dddd", severity: "low" }] };
    expect(counted({ slowlib: readable, "left-pad": { severity: "critical" } }, { critical: 1, low: 1, total: 2 })).toThrow("1 of them critical");
    expect(counted({}, undefined)).toThrow("does not say how many");
  });

  it("treats an unknown severity as critical", () => {
    const report = audit();
    const entry = (report.vulnerabilities as Record<string, { via: Record<string, unknown>[] }>).slowlib;
    if (entry?.via[0]) entry.via[0].severity = "catastrophic";
    expect(parseNpmAudit(report).map((item) => item.severity)).toEqual(["critical", "critical"]);
  });
});

describe("the 72-hour window", () => {
  it("is 72 hours", () => {
    expect(CRITICAL_PATCH_WINDOW_HOURS).toBe(72);
    expect(patchDeadline(FOUND).toISOString()).toBe("2026-11-26T06:17:00.000Z");
  });

  it("puts the deadline on a critical advisory and not on the others", () => {
    const report = renderAdvisoryReport(parseNpmAudit(audit()), FOUND);
    expect(report).toContain("2 known: 1 critical, 1 moderate.");
    expect(report).toMatch(/\| critical \| left-pad \|.*\| yes \| 2026-11-26 06:17 UTC \|/);
    expect(report).toMatch(/\| moderate \| slowlib \|.*\| no \| Next daily check \|/);
  });

  it("says so plainly when there is nothing", () => {
    expect(renderAdvisoryReport([], FOUND)).toContain("No known advisories in the pinned dependencies.");
  });

  it("writes an issue with a stable title and the deadline", () => {
    const [critical] = parseNpmAudit(audit());
    if (!critical) throw new Error("expected a critical advisory");
    expect(issueTitle(critical)).toBe("Critical advisory in left-pad: GHSA-aaaa-bbbb-cccc");
    const body = issueBody(critical, FOUND);
    expect(body).toContain("Found by the daily check: 2026-11-23 06:17 UTC");
    expect(body).toContain("Patch by: 2026-11-26 06:17 UTC");
  });
});

describe("the workflow (task 1.1.4)", () => {
  const workflow = readFileSync(".github/workflows/advisories.yml", "utf8");

  it("runs every day and on demand", () => {
    // Every day of the month, every month, every day of the week: the project owner's choice of 2026-12-20.
    expect(workflow).toMatch(/schedule:\s*\n\s*- cron: "\d+ \d+ \* \* \*"/);
    expect(workflow).toContain("workflow_dispatch:");
  });

  it("checks the installed, pinned tree and lets the script judge the result", () => {
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain("npm audit --json > audit.json || true");
    expect(workflow).toContain("npx tsx scripts/advisory-check.ts audit.json");
  });

  it("runs on a pull request that changes any file the check loads (task G.26)", () => {
    const loads = (file: string): string[] => {
      const next = [...readFileSync(file, "utf8").matchAll(/from "(\.[^"]+)"/g)].map((match) => `${join(dirname(file), match[1] as string).replaceAll("\\", "/")}.ts`);
      return [file, ...next.flatMap(loads)];
    };
    const files = loads("scripts/advisory-check.ts");
    expect(files.length).toBeGreaterThan(2);
    for (const file of files) expect(workflow, file).toContain(`- "${file}"`);
  });

  it("can open issues and nothing more", () => {
    expect(workflow).toContain("issues: write");
    expect(workflow).not.toMatch(/contents: write|pull-requests: write|actions: write/);
  });
});
