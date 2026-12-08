// Structural read of styles.css (no CSSOM): the label's accent means
// "moving or needs attention" -- base rests at --text-primary, the .question
// rule trails the per-status tints, and the glyph pulse is opt-out.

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

describe("subagent row label tints (accent means moving or needs attention)", () => {
  it("the label rests at --text-primary; the old accent-everything tint is gone", () => {
    const body = ruleBody(".subagent-row-label");
    expect(body).toContain("color: var(--text-primary)");
    expect(body).not.toContain("--accent");
  });

  it("each status owns its tint", () => {
    expect(ruleBody(".subagent-row.status-running .subagent-row-label")).toContain("var(--accent)");
    expect(ruleBody(".subagent-row.status-failed .subagent-row-label")).toContain("var(--error)");
    expect(ruleBody(".subagent-row.status-completed .subagent-row-label")).toContain("var(--text-secondary)");
    // The resting trio shares one rule; .waiting must trail status-running.
    expect(CSS).toMatch(
      /\.subagent-row\.status-cancelled \.subagent-row-label,\s*\.subagent-row\.status-interrupted \.subagent-row-label,\s*\.subagent-row\.waiting \.subagent-row-label \{[^}]*--text-muted/,
    );
  });

  it("a question wins the accent over every resting tint (last label rule)", () => {
    expect(ruleBody(".subagent-row.question .subagent-row-label")).toContain("var(--accent)");
    // Source order is the tie-break against the muted .waiting rule.
    expect(CSS.indexOf(".subagent-row.question .subagent-row-label {")).toBeGreaterThan(
      CSS.indexOf(".subagent-row.waiting .subagent-row-label {"),
    );
  });

  it("the question pill wears the awaiting_question badge grammar at row scale", () => {
    const body = ruleBody(".subagent-row-question");
    expect(body).toContain("color: var(--accent)");
    expect(body).toContain("background: var(--accent-soft)");
  });
});

describe("subagent status glyph pulse", () => {
  it("a live (non-parked) running glyph pulses; parked keeps the frozen ring", () => {
    expect(CSS).toMatch(
      /\.subagent-row\.status-running:not\(\.waiting\) \.subagent-glyph \{[^}]*animation: subagent-glyph-pulse/,
    );
    expect(CSS).toMatch(/@keyframes subagent-glyph-pulse \{[^}]*opacity/);
  });

  it("prefers-reduced-motion disables it", () => {
    expect(CSS).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.subagent-row\.status-running:not\(\.waiting\) \.subagent-glyph \{\s*animation: none;/,
    );
  });
});

describe("label truncation (the ellipsis must be live)", () => {
  it("the label rule declares white-space: nowrap -- text-overflow without it is inert", () => {
    // Owner ruling 2026-12-08: a long agent-supplied taskId truncates with
    // an ellipsis. text-overflow: ellipsis does nothing on its own; the
    // nowrap is the declaration that makes it live (the rule already carries
    // overflow: hidden and min-width: 0 for the flex constraint).
    const body = ruleBody(".subagent-row-label");
    expect(body).toContain("white-space: nowrap");
    expect(body).toContain("text-overflow: ellipsis");
    expect(body).toContain("overflow: hidden");
  });
});
