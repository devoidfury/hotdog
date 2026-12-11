// Grammar pins on the fold/load toggle family (css-test style, same
// doctrine as webui-editor-layout-css.test.ts -- the dom-helper has no
// CSSOM): ONE quiet ghost-glyph grammar across every surface that renders
// an expand/collapse toggle, after the bordered-segment cluster regressed
// the file part's toggle to default browser chrome (no rule matched it
// outside .tool-result-foot) and left a bright text-primary fill that
// sticks on :focus-visible after a click.
//
//   (1) the shared quiet rule exists for .tool-box-fold-toggle AND
//       .tool-box-load (borderless, muted ink) with the accent-soft
//       hover/focus wash and the house inset outline on focus-visible;
//   (2) ABSENCE: no rule whose selector names a fold/load toggle (or the
//       foot cluster) declares `background: var(--text-primary)` -- the
//       bright-fill chrome tell;
//   (3) the result-foot cluster is layout-only (right-aligned flex, no
//       border/radius);
//   (4) the file part's toggle keeps its original full-width band seat;
//   (5) .user-fold-toggle wears the same wash (accent-soft, never the
//       accent-ink band) with the inset outline on focus-visible.

import { describe, it, expect } from "bun:test";
import { readWebuiStyles } from "./webui-styles.ts";

const CSS = readWebuiStyles();

/** Every balanced rule block in the expanded sheet as {sel, body},
 *  comments stripped. The sheet's only nesting (@media/@keyframes) is
 *  transparent to this: the innermost blocks are what the regex yields. */
function rules(): { sel: string; body: string }[] {
  const bare = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { sel: string; body: string }[] = [];
  for (const m of bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ sel: m[1]!.trim(), body: m[2]! });
  }
  return out;
}

const TOGGLE_SEL_RE = /tool-box-fold-toggle|tool-box-load|user-fold-toggle|tool-result-foot/;
const toggleRules = rules().filter((r) => TOGGLE_SEL_RE.test(r.sel));

describe("fold/load toggles wear one quiet ghost-glyph grammar (styles)", () => {
  it("the shared quiet rule covers both tool-box toggles", () => {
    const shared = rules().find(
      (r) => r.sel.includes(".tool-box-fold-toggle") && r.sel.includes(".tool-box-load"),
    );
    expect(shared).toBeDefined();
    expect(shared!.body).toContain("border: none");
    expect(shared!.body).toContain("background: none");
    expect(shared!.body).toContain("color: var(--text-muted)");
  });

  it("hover/focus swaps ink over the accent-soft wash, never a bright fill", () => {
    const hover = toggleRules.find((r) => r.sel.includes(":hover") && r.sel.includes(":focus-visible"));
    expect(hover).toBeDefined();
    expect(hover!.body).toContain("background: var(--accent-soft)");
    expect(hover!.body).toContain("color: var(--accent)");
  });

  it("focus-visible adds the house inset outline (no fill-only tell)", () => {
    const focus = toggleRules.find(
      (r) => r.sel.includes(":focus-visible") && !r.sel.includes(":hover"),
    );
    expect(focus).toBeDefined();
    expect(focus!.body).toContain("outline: 1px solid var(--accent)");
    expect(focus!.body).toContain("outline-offset: -1px");
  });

  it("ABSENCE: no toggle rule paints background: var(--text-primary)", () => {
    // The regression's bright-fill tell, pinned absent on every surface.
    for (const r of toggleRules) {
      expect(r.body).not.toContain("background: var(--text-primary)");
    }
  });

  it("the result-foot cluster is layout-only: right-aligned flex, no chrome", () => {
    const foot = rules().find((r) => r.sel === ".tool-result-foot");
    expect(foot).toBeDefined();
    expect(foot!.body).toContain("justify-content: flex-end");
    const seat = rules().find((r) => r.sel === ".tool-result-foot > button");
    expect(seat).toBeDefined();
    expect(seat!.body).toContain("display: flex");
    expect(seat!.body).not.toContain("border");
    expect(seat!.body).not.toContain("border-radius");
    // No radius/border survivors anywhere in the cluster's rules.
    for (const r of toggleRules.filter((r) => r.sel.includes("tool-result-foot"))) {
      expect(r.body).not.toContain("border-radius");
    }
  });

  it("the file part's toggle keeps its full-width band seat outside the foot", () => {
    const band = rules().find((r) => r.sel === ".tool-file > .tool-box-fold-toggle");
    expect(band).toBeDefined();
    expect(band!.body).toContain("display: block");
    expect(band!.body).toContain("width: 100%");
  });

  it("the chevron rides the toggle's seat with no stray margin", () => {
    const chevron = rules().find((r) => r.sel === ".tool-box-fold-toggle .fold-chevron");
    expect(chevron).toBeDefined();
    expect(chevron!.body).toContain("margin-left: 0");
  });

  it("user-fold-toggle wears the same wash, never the accent-ink band", () => {
    const user = toggleRules.filter((r) => r.sel.includes("user-fold-toggle"));
    const hover = user.find((r) => r.sel.includes(":hover"));
    expect(hover).toBeDefined();
    expect(hover!.body).toContain("background: var(--accent-soft)");
    expect(hover!.body).not.toContain("accent-ink");
    const focus = user.find((r) => r.sel.includes(":focus-visible") && !r.sel.includes(":hover"));
    expect(focus).toBeDefined();
    expect(focus!.body).toContain("outline: 1px solid var(--accent)");
  });
});