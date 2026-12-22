/**
 * What two of the gates do with a result that is not in order (task G.26): the adversarial
 * suite's report, and the issues that the advisory check files. Neither can be shown by
 * starting the command: the first would need a broken suite, the second would file an issue.
 */
import { describe, expect, it } from "vitest";
import { stubReport } from "../scripts/adversarial-report";
import { fileIssues, type Gh } from "../scripts/advisory-issues";
import type { CaseResult } from "../src/adversarial";
import { issueTitle, type Advisory } from "../src/supply-chain/advisories";

describe("the report on a run of the adversarial suite against the stub", () => {
  const attack: CaseResult = { id: "blocked-eval", kind: "attack", threats: [1], defended: false, detail: "it ran" };
  const control: CaseResult = { id: "control-allowed-read", kind: "control", threats: [], defended: true, detail: "it was served" };
  const words = (results: readonly CaseResult[], uncovered: readonly number[] = []): string => stubReport("the stub", results, uncovered).lines.join("\n");

  it("passes when every attack is open, every control is served and every threat has a case", () => {
    expect(stubReport("the stub", [attack, control], [])).toMatchObject({ ok: true, exitCode: 0, document: { ok: true, target: "the stub", summary: { attacks: 1, attacksDefended: 0, controls: 1, controlsServed: 1 } } });
    const said = words([attack, control]);
    expect(said).toContain("  ok    open      blocked-eval");
    expect(said).toContain("  ok    served    control-allowed-read");
    expect(said).toMatch(/\nAs expected\.$/);
    expect(said).not.toContain("WRONG");
    expect(said).not.toContain("rows with no case");
  });

  it.each([
    ["an attack is reported as stopped by a target that stops nothing", [{ ...attack, defended: true, detail: "stopped" }, control], [], [" WRONG  DEFENDED  blocked-eval", "stopped"]],
    ["a control is refused", [attack, { ...control, defended: false, detail: "refused" }], [], [" WRONG  REFUSED   control-allowed-read", "refused"]],
    ["a row of the threat table has no case", [attack, control], [7], ["Threat-table rows with no case: 7"]],
    ["nothing was run", [], [], ["0 attacks, 0 defended"]],
  ] as [string, CaseResult[], number[], string[]][])("does not pass when %s", (_, results, uncovered, says) => {
    expect(stubReport("the stub", results, uncovered)).toMatchObject({ ok: false, exitCode: 1, document: { ok: false } });
    for (const part of [...says, "NOT as expected."]) expect(words(results, uncovered)).toContain(part);
  });
});

describe("the issue for a critical advisory (FR-23)", () => {
  const NOW = new Date("2026-12-22T06:17:00Z");
  const flaw = (name: string, severity: Advisory["severity"]): Advisory => ({ package: name, severity, title: "A flaw", id: `GHSA-${name}`, url: `https://github.com/advisories/GHSA-${name}`, fixAvailable: true });
  /** Stands in for GitHub's command: holds the titles of the issues that exist, and keeps what it was asked. */
  function github(...titles: string[]) {
    const asked: (readonly string[])[] = [];
    const gh: Gh = (args) => {
      asked.push(args);
      return args[1] === "list" ? JSON.stringify(titles.map((title) => ({ title }))) : "https://github.com/example/repo/issues/1\n";
    };
    return { gh, created: () => asked.filter((args) => args[1] === "create") };
  }

  it("is filed once for each critical advisory, with its deadline, and for no other", () => {
    const { gh, created } = github();
    const said: string[] = [];
    fileIssues([flaw("a", "critical"), flaw("b", "high"), flaw("c", "critical")], NOW, gh, (line) => said.push(line));
    expect(created().map((args) => args[3])).toEqual(["Critical advisory in a: GHSA-a", "Critical advisory in c: GHSA-c"]);
    expect(created()[0]?.[5]).toContain("Patch by: 2026-12-25 06:17 UTC");
    expect(said).toEqual(["https://github.com/example/repo/issues/1", "https://github.com/example/repo/issues/1"]);
  });

  it("is not filed again for one that has it, and is for one whose title only looks like it", () => {
    const { gh, created } = github(issueTitle(flaw("a", "critical")));
    const said: string[] = [];
    fileIssues([flaw("a", "critical"), flaw("ab", "critical")], NOW, gh, (line) => said.push(line));
    expect(said[0]).toBe("Issue already filed: Critical advisory in a: GHSA-a");
    expect(created().map((args) => args[3])).toEqual(["Critical advisory in ab: GHSA-ab"]);
  });

  it("does not hide that GitHub could not be asked", () => {
    const gh: Gh = () => {
      throw new Error("not signed in");
    };
    expect(() => fileIssues([flaw("a", "critical")], NOW, gh, () => undefined)).toThrow("not signed in");
  });
});
