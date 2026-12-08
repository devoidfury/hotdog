// Structural read of styles.css (no CSSOM): the deck.html column-2 grammar
// -- the joined card's squared-off corner, the hung section's bottom rule
// and 6px hanging line, the live cards' 2px-left deck-card border with its
// status-encoded left edge, and the deck's structure (the cards' well, the
// meta lines, the settled group label, the badge field and its status
// tints). The class WIRING (which card/section carries joined/hung and
// when, what the deck renders) is pinned in tests/dom-helper/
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
describe("deck structure (deck.html column 2): the cards' well, the meta, the settled field", () => {
  it("the hanging line runs up the joined card while a worker is the pane's subject", () => {
    // Owner ask 2026-12-07: the worker-selected join carries the strip up
    // the manager card -- one continuous wash from the card's top corner to
    // the section's bottom rule. Scoped :not(.active): the active card's own
    // wash IS the strip's color, and the run exists for the state where the
    // card carries no wash.
    expect(ruleBody(".session-item.joined")).toContain("position: relative");
    const strip = ruleBody(".session-item.joined:not(.active)::before");
    expect(strip).toContain('content: ""');
    expect(strip).toContain("position: absolute");
    expect(strip).toContain("left: 0");
    expect(strip).toContain("top: 0");
    expect(strip).toContain("bottom: 0");
    expect(strip).toContain("width: 6px");
    expect(strip).toContain("background: var(--accent-soft)");
    expect(strip).toContain("border-top-left-radius: var(--radius)");
  });

  it("the cards' well insets clear the hanging line with the section's gutter", () => {
    expect(ruleBody(".subagent-deck")).toContain("padding: 6px 10px 2px");
  });

  it("the card is a bordered chip: 1px --border, 6px radius, surface-3, 7px/9px padding", () => {
    const body = ruleBody(".subagent-row");
    expect(body).toContain("border: 1px solid var(--border)");
    expect(body).toContain("border-radius: 6px");
    expect(body).toContain("background: var(--bg-surface-3)");
    expect(body).toContain("padding: 7px 9px");
    expect(body).toContain("margin-bottom: 6px");
  });

  it("the top line is the flex row; the meta line is one truncated mono line", () => {
    const top = ruleBody(".subagent-row-top");
    expect(top).toContain("display: flex");
    expect(top).toContain("gap: 6px");
    const meta = ruleBody(".subagent-row-meta");
    expect(meta).toContain("font-family: var(--font-mono)");
    expect(meta).toContain("font-size: 10.5px");
    expect(meta).toContain("color: var(--text-muted)");
    expect(meta).toContain("text-overflow: ellipsis");
  });

  it("the header meta rides mono accent at 11px, pushed right of the label", () => {
    const body = ruleBody(".subagents-meta");
    expect(body).toContain("margin-left: auto");
    expect(body).toContain("font-family: var(--font-mono)");
    expect(body).toContain("font-size: 11px");
    expect(body).toContain("color: var(--accent)");
  });

  it("the settled group label is a quiet uppercase overline", () => {
    const body = ruleBody(".subagents-settled-label");
    expect(body).toContain("text-transform: uppercase");
    expect(body).toContain("color: var(--text-muted)");
    expect(body).toContain("padding: 6px 10px 3px");
  });

  it("the badge field wraps small chips; the badge is a 25px chip at the resting trio", () => {
    const field = ruleBody(".subagent-badge-field");
    expect(field).toContain("flex-wrap: wrap");
    expect(field).toContain("gap: 4px");
    const badge = ruleBody(".subagent-badge");
    expect(badge).toContain("width: 25px");
    expect(badge).toContain("height: 25px");
    expect(badge).toContain("border-radius: 6px");
    expect(badge).toContain("background: var(--bg-surface-4)");
    expect(badge).toContain("color: var(--text-muted)");
    expect(badge).toContain("border: 1px solid var(--border-strong)");
  });

  it("the status variants tint wash, ink, and border from the theme vars", () => {
    const done = ruleBody(".subagent-badge.status-completed");
    expect(done).toContain("background: var(--success-soft)");
    expect(done).toContain("color: var(--success)");
    const failed = ruleBody(".subagent-badge.status-failed");
    expect(failed).toContain("background: var(--error-soft)");
    expect(failed).toContain("color: var(--error)");
    const running = ruleBody(".subagent-badge.status-running");
    expect(running).toContain("background: var(--accent-soft)");
    expect(running).toContain("color: var(--accent)");
    // The border alphas mix over the theme's OWN status vars: the mockup's
    // hardcoded rgba values are purple-only, and the themes recipe forbids
    // restating per-theme colors.
    expect(done).toContain("color-mix(in srgb, var(--success) 28%, transparent)");
    expect(failed).toContain("color-mix(in srgb, var(--error) 28%, transparent)");
    expect(running).toContain("color-mix(in srgb, var(--accent) 28%, transparent)");
  });

  it("the selection rides accent and trails the status variants; hover/focus share one outline", () => {
    expect(ruleBody(".subagent-badge.active")).toContain("border-color: var(--accent)");
    // Source order is the tie-break between the two 2-class rules.
    expect(CSS.indexOf(".subagent-badge.active {")).toBeGreaterThan(
      CSS.indexOf(".subagent-badge.status-running {"),
    );
    expect(CSS).toMatch(
      /\.subagent-badge:hover,\n\.subagent-badge:focus-visible \{[^}]*outline: 1px solid var\(--accent\);[^}]*outline-offset: 1px;/,
    );
  });

  it("the deck grammar rides theme variables only -- no hardcoded colors", () => {
    for (const sel of [
      ".subagent-row",
      ".subagent-row-meta",
      ".subagents-meta",
      ".subagents-settled-label",
      ".subagent-badge",
      ".subagent-badge.status-completed",
      ".subagent-badge.status-failed",
      ".subagent-badge.status-running",
    ]) {
      expect(ruleBody(sel)).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });
});

// Owner ruling 2026-12-08: a SELECTED Recent Logs row that carries a deck
// joins it the way the active manager card joins its hung section, in the
// row's OWN green -- the selection tint, not the deck's amber accent.
describe("the selected Recent Logs row joins its deck in its own green", () => {
  it("the row's full selection border gives way to the wash and its corner squares off", () => {
    const body = ruleBody(".log-item.active.joined");
    // The reservation border stays (transparent): the box never moves.
    expect(body).toContain("border-color: transparent");
    expect(body).toContain("margin-bottom: 0");
    expect(body).toContain("border-bottom-left-radius: 0");
  });

  it("the green deck hangs the row's OWN tint down the gutter and closes it", () => {
    // Same alpha as the row's active fill: the strip and the row are one
    // unbroken line, and the 1px rule below is that line's delimiter.
    const row = ruleBody(".log-item.active");
    expect(row).toContain("background: rgba(52, 211, 153, 0.1)");
    expect(ruleBody(".subagents-section.hung.hung-green")).toContain(
      "border-bottom-color: rgba(52, 211, 153, 0.1)",
    );
    expect(ruleBody(".subagents-section.hung.hung-green::before")).toContain(
      "background: rgba(52, 211, 153, 0.1)",
    );
  });
});
