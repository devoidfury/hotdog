// Structural read of styles.css (no CSSOM): the deck.html option 2 border
// grammar -- the joined card's squared-off corner, the hung section's bottom
// rule and 6px hanging line, and the live rows' 2px-left deck-card border
// with its status-encoded left edge. The class WIRING (which card/section
// carries joined/hung and when) is pinned in tests/dom-helper/
// sessions.test.tsx; this file pins what the classes paint.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CSS = readFileSync(
  join(import.meta.dir, "../../src/extensions/webui/ui/styles.css"),
  "utf8",
);

/** The body of the rule whose selector is exactly `sel` (first match). */
function ruleBody(sel: string): string {
  const at = CSS.indexOf(`\n${sel} {`);
  if (at < 0) throw new Error(`rule ${sel} missing from styles.css`);
  const start = CSS.indexOf("{", at);
  const end = CSS.indexOf("}", start);
  return CSS.slice(start + 1, end);
}

describe("deck join (deck.html option 2): the joined card and hung section", () => {
  it("the joined card squares off its bottom-left corner and closes the gutter", () => {
    const body = ruleBody(".session-item.joined");
    expect(body).toContain("margin-bottom: 0");
    expect(body).toContain("border-bottom-left-radius: 0");
  });

  it("the hung section drops its top margin and draws the accent-soft bottom rule", () => {
    const body = ruleBody(".subagents-section.hung");
    expect(body).toContain("position: relative");
    expect(body).toContain("margin-top: 0");
    expect(body).toContain("border-bottom: 1px solid var(--accent-soft)");
  });

  it("the hanging line is a 6px absolute accent-soft bar down the left gutter", () => {
    const body = ruleBody(".subagents-section.hung::before");
    expect(body).toContain('content: ""');
    expect(body).toContain("position: absolute");
    expect(body).toContain("left: 0");
    expect(body).toContain("top: 0");
    expect(body).toContain("bottom: 0");
    expect(body).toContain("width: 6px");
    expect(body).toContain("background: var(--accent-soft)");
  });
});

describe("deck-card borders on the live subagent rows", () => {
  // Multi-selector rule: the pair is the contract (the mockup's deck-card
  // applies to every live task), pinned as one source match.
  const BASE_SEL = ".subagent-row.status-running,\n.subagent-row.status-queued";

  it("running and queued rows wear 1px --border against a 2px LEFT edge", () => {
    expect(CSS).toContain(`${BASE_SEL} {`);
    const body = ruleBody(BASE_SEL);
    expect(body).toContain("border-color: var(--border)");
    expect(body).toContain("border-left-width: 2px");
    // The wider left border would shift the label off the settled rows'
    // text edge; the padding shave keeps one alignment line.
    expect(body).toContain("padding-left: 9px");
  });

  it("the left edge carries the status: accent running, muted parked", () => {
    expect(ruleBody(".subagent-row.status-running")).toContain(
      "border-left-color: var(--accent)",
    );
    expect(ruleBody(".subagent-row.status-running.waiting")).toContain(
      "border-left-color: var(--text-muted)",
    );
  });

  it("the deck base rule precedes .subagent-row.active: the selection box still wins the whole border", () => {
    // Source order is the tie-break between the two 2-class rules: the deck
    // base must not stomp the trailing selection rule. (The 3-class parked
    // rule outranks both regardless of order -- the left edge stays the
    // status lane even on a selected row.)
    expect(CSS.indexOf(BASE_SEL)).toBeLessThan(CSS.indexOf(".subagent-row.active {"));
  });

  it("the grammar rides theme variables only -- no hardcoded colors", () => {
    for (const sel of [
      ".session-item.joined",
      ".subagents-section.hung",
      ".subagent-row.status-running",
      ".subagent-row.status-running.waiting",
    ]) {
      expect(ruleBody(sel)).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });
});