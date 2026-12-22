/**
 * Files the issue that each critical advisory gets (FR-23), apart from reaching GitHub,
 * so that it can be tested without filing one (task G.26). Used by ./advisory-check.ts.
 */
import { issueBody, issueTitle, type Advisory } from "../src/supply-chain/advisories";

/** Runs GitHub's own command, `gh`, and gives back what it printed. */
export type Gh = (args: readonly string[]) => string;

/** One issue for each critical advisory. One that has an issue is left alone, open or closed, so its deadline does not move. */
export function fileIssues(advisories: readonly Advisory[], now: Date, gh: Gh, say: (line: string) => void): void {
  for (const advisory of advisories) {
    if (advisory.severity !== "critical") continue;
    const title = issueTitle(advisory);
    const existing = JSON.parse(gh(["issue", "list", "--state", "all", "--search", `"${title}" in:title`, "--json", "title"])) as { title: string }[];
    if (existing.some((issue) => issue.title === title)) {
      say(`Issue already filed: ${title}`);
      continue;
    }
    say(gh(["issue", "create", "--title", title, "--body", issueBody(advisory, now)]).trim());
  }
}
