import { describe, expect, it } from "vitest";
import { consolePage } from "../src/console/page";

const page = consolePage("n");
const body = page.slice(page.indexOf("<body>"), page.indexOf("<script"));
const at = (text: string): number => {
  const found = body.indexOf(text);
  expect(found, text).toBeGreaterThan(-1);
  return found;
};

describe("the console page's layout (the design pass of 2026-11-25)", () => {
  it("puts what is waiting first, then stopping, before any figures", () => {
    const order = ["Waiting for you", "Kill switch", "Code Mode", "Paused projects", "Client choices", "Packages a project may add", "Review level", "Blocked tools", "Net saving after verification", "Stats", "Onboarding", "Email", "GitHub"].map((heading) => at(`<h2>${heading}</h2>`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("says the state of the kill switch and Code Mode in one line at the top", () => {
    expect(at('id="summary"')).toBeLessThan(at("<section>"));
    expect(page).toContain('$("summary").textContent');
  });

  it("keeps the result of an action in view: the status line stays at the top of the window", () => {
    expect(page).toMatch(/#message \{[^}]*position: sticky; top: 0;/);
    expect(body).toContain('<p id="message" role="status" aria-live="polite"></p>');
  });

  it("styles with classes only, because the content policy refuses a style written on an element", () => {
    expect(body).not.toMatch(/\sstyle=/);
    expect(page).not.toMatch(/\.style\b/);
    expect(page).not.toContain("cssText");
  });

  it("labels every field", () => {
    const fields = [...body.matchAll(/<(?:input|select) id="([^"]+)"/g)].map((match) => match[1]);
    expect(fields.sort()).toEqual(["choiceLimit", "choiceProject", "choiceReason", "choiceUse", "depNames", "depProject", "depReason", "killReason", "levelLevel", "levelProject", "levelReason", "profile", "project", "projectReason", "tool", "toolReason", "writeRepo"]);
    for (const id of fields) expect(body, id).toMatch(new RegExp(`<label>[^<]*<(?:input|select) id="${id}"`));
  });

  it("has one stop button, and red is used for nothing but stopping and failure", () => {
    expect(body.match(/class="stop"/g)).toHaveLength(1);
    const style = page.slice(page.indexOf("<style"), page.indexOf("</style>"));
    const usesOfRed = [...style.matchAll(/([^{}]+)\{[^}]*var\(--(?:stop|stop-hover|bad)\)[^}]*\}/g)].map((match) => match[1]?.trim());
    expect(usesOfRed.sort()).toEqual(["#message.bad", "button.stop", "button.stop:hover, button.stop:active"]);
  });

  it("does not let a request be sent twice: buttons are off while one is on its way", () => {
    expect(page).toContain("busy(true)");
    // Three places send an action: the switches, the GitHub write check, and the choice on a change set.
    expect(page.match(/finally \{ busy\(false\); \}/g)).toHaveLength(3);
  });

  // aramid review finding on src/console/page.ts, 2026-11-26: every button was switched off while any
  // request was on its way, and a request had no time limit, so one that hung took the kill switch away.
  it("never switches the stop button off, and gives every action a time limit", () => {
    const script = page.slice(page.indexOf("<script"));
    // The one line that switches buttons off passes over the stop button, and it is the button with that id.
    expect(script).toContain('const busy = (on) => { for (const button of document.querySelectorAll("button")) if (button.id !== "kill") button.disabled = on; };');
    expect(body).toContain('<button class="stop" id="kill">');
    // Nothing else on the page switches a button off.
    expect(script.match(/\.disabled\s*=/g)).toHaveLength(1);
    // Every place that sends an action gives up after a set time, so the other buttons come back too.
    const sends = script.match(/fetch\("\/console\/action", \{[^\n]*/g) ?? [];
    expect(sends).toHaveLength(3);
    for (const send of sends) expect(send).toContain("signal: AbortSignal.timeout(ACTION_TIMEOUT_MS)");
    expect(script).toMatch(/const ACTION_TIMEOUT_MS = \d+;/);
  });

  it("lets the owner record a client's choice, and shows each project's choice as text in a table", () => {
    expect(body).toContain('<table id="projects"');
    expect(body).toContain('<button id="choice">');
    expect(page).toContain('act({ action: "set_client_choice", project: val("choiceProject"), aiUse: $("choiceUse").value, limit: $("choiceLimit").value, reason: val("choiceReason") }');
    expect(page).toContain('fetch("/console/projects")');
    // The limits offered stop below client personal data, which no project may hold while the gate is closed.
    expect([...body.matchAll(/<select id="choiceLimit">(.*?)<\/select>/gs)][0]?.[1]?.match(/value="([^"]*)"/g)).toEqual(['value=""', 'value="public"', 'value="internal"', 'value="confidential"']);
  });

  it("lets the owner replace a project's list of packages, and shows each project's list as text in a table (task 3.2.2)", () => {
    expect(body).toContain('<table id="dependencies"');
    expect(body).toContain('<button id="depSave">Replace the project\'s list</button>');
    // Sent through the same sender as the other switches, so it has the same time limit and cannot be sent twice.
    expect(page).toContain('act({ action: "set_dependency_list", project: val("depProject"), names: val("depNames"), reason: val("depReason") }');
    // The page says plainly that the button replaces the list, and that nothing uses it yet.
    expect(body).toContain("This replaces the list");
    expect(body).toContain("No code-writing tool is switched on yet");
    // A name reaches the page as text in a table cell, never as markup.
    expect(page).not.toMatch(/innerHTML/);
  });

  it("shows figures in tables, with numbers to the right, and a remark under the name it belongs to", () => {
    for (const id of ["saving", "stats-project", "stats-client", "stats-model", "stats-session"]) expect(body).toContain(`<table id="${id}"`);
    expect(page).toContain("font-variant-numeric: tabular-nums");
    expect(page).toContain('tr.firstChild.append(el("div", row.note, "note"))');
  });

  it("lets a table's headings wrap, so a table fits a desk-width screen (seen cut off on production, 2026-11-25)", () => {
    expect(page).toContain("th.num { white-space: normal; }");
    expect(page).not.toMatch(/th\.num \{[^}]*min-width/);
  });

  it("shows the recorded governance profile in the dropdown, not always the first one", () => {
    expect(page).toContain('if (state.onboarding) $("profile").value = state.onboarding.profile;');
  });

  it("keeps secondary text at full strength instead of making it see-through", () => {
    expect(page).toContain(".muted { color: var(--muted); }");
    expect(page).not.toMatch(/\.muted \{[^}]*opacity/);
  });
});
