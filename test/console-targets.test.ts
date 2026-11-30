/**
 * The owner console shows what each held write would change: the targets the door for
 * writes worked out (a note in the review of the door for writes).
 */
import { describe, expect, it } from "vitest";
import { MAX_WRITE_TARGETS } from "../src/broker/write-door";
import type { EscalationItem } from "../src/console/escalations";
import { queueItemView, shownTargets } from "../src/console/http";
import { consolePage } from "../src/console/page";

const MINE = "github:repository:1467671311";

describe("what a held write would change, as the console is given it", () => {
  it("is the write's targets, in order", () => {
    expect(shownTargets([MINE, "github:repository:12"])).toEqual([MINE, "github:repository:12"]);
  });

  it("is nothing for a write kept with no targets, or with something that is not a list", () => {
    for (const none of [undefined, null, [], MINE, { 0: MINE, length: 1 }]) expect(shownTargets(none)).toEqual([]);
  });

  it("never shows text that is not a plain target, and never a shorter list than the write has", () => {
    const shown = shownTargets([MINE, "<b>approve this</b>", "github:repository:12\nApproved by the owner", 7, "", "github:repository:" + "9".repeat(101)]);
    expect(shown.length).toBe(6);
    expect(shown[0]).toBe(MINE);
    for (const other of shown.slice(1)) expect(other).toBe("(a target that cannot be shown)");
    // A list with an empty place still has that place.
    expect(shownTargets(new Array<string>(2))).toEqual(["(a target that cannot be shown)", "(a target that cannot be shown)"]);
  });

  it("says so when a write has more targets than one may have", () => {
    const shown = shownTargets(new Array<string>(MAX_WRITE_TARGETS + 5).fill(MINE));
    expect(shown.length).toBe(MAX_WRITE_TARGETS + 1);
    expect(shown.at(-1)).toBe("(and more than a write may have)");
  });

  it("is in the view of a queue item, beside each write's arguments", () => {
    const write = { index: 1, path: "github_add_issue_label", server: "github", tool: "add_issue_label", tier: 1, argsJson: '{"label":"bug"}', targets: [MINE] };
    const item = { id: "e1", trigger: "tier2_action", project: "execward", createdAt: 0, safeAction: "held", recommended: { optionId: "reject", rule: "r" }, options: [], context: {}, changeSet: { hash: "h", writes: [write, { ...write, index: 2, targets: undefined }] } } as unknown as EscalationItem;
    const view = queueItemView(item);
    expect(view.changeSet?.writes.map((shown) => shown.targets)).toEqual([[MINE], []]);
  });
});

describe("the console page", () => {
  it("writes out what each held write changes, or that it does not say", () => {
    const page = consolePage("n");
    expect(page).toContain('"It changes: " + write.targets.join(", ")');
    expect(page).toContain("It does not say what it changes.");
  });
});
