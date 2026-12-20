// Owner ruling 2026-11-14: the read-only file viewer has NO head chrome.
// The tab already names the file, so the name row (and its air) is gone and
// the code sheet starts straight at the tab strip's hairline -- which means
// .file-view-rows must carry NO border-top (the tab strip's own
// border-bottom is that seam; another line would draw it twice). The
// viewer's whole chrome -- status, pager, reload -- rides a sticky-bottom
// foot bar instead of costing a line at the head.
//
// Same read-the-CSS doctrine as webui-composer-glyph-blend.test.ts: the
// dom-helper has no CSSOM, so these are structural pins on styles.css.

import { describe, it, expect } from "bun:test";
import { readWebuiStyles, webuiDeclarations } from "./webui-styles.ts";

const CSS = readWebuiStyles();
const declarations = (sel: string): string => webuiDeclarations(CSS, sel);

describe("file viewer: head is pure sheet, chrome rides the foot (styles.css)", () => {
  it("the head rules stay dead: no .file-view-header, no .file-view-name", () => {
    expect(CSS).not.toMatch(/\.file-view-header\s*\{/);
    expect(CSS).not.toMatch(/\.file-view-name\s*\{/);
  });

  it("the sheet keeps no frame: no border-top, the tab strip's hairline is the seam", () => {
    expect(declarations(".file-view-rows")).not.toContain("border-top");
  });

  it("the foot bar is sticky-bottom and opaque (files scroll under it)", () => {
    const body = declarations(".file-view-bar");
    expect(body).toContain("position: sticky");
    expect(body).toContain("bottom: 0");
    expect(body).toContain("background: var(--bg-surface-2)");
    expect(body).toContain("border-top: 1px solid var(--border)");
  });

  it("the foot bar is ANCHORED at the foot in every state, sheet or no sheet", () => {
    // The loading / error / no-view renders emit no flex-growing rows
    // above the bar; without the auto margin it piles up under the note
    // at the head (the screenshot tell).
    expect(declarations(".file-view-bar")).toContain("margin-top: auto");
  });

  it("the image sheet takes the rows' flex seat (foot bar still rides the bottom)", () => {
    const body = declarations(".file-view-image-wrap");
    expect(body).toContain("flex: 1 1 auto");
    expect(body).toContain("min-height: 0");
    expect(declarations(".file-view-image")).toContain("object-fit: contain");
  });

  it("the syntax chooser ghosts at rest and flags overrides with the accent", () => {
    expect(declarations(".file-view-lang")).toContain("background: transparent");
    // The trigger's own ID rule in chat.css (#file-view-lang-select)
    // outranks a class-descendant accent rule, so the override must ride
    // the ID too (round-9 F8: the descendant rule was dead on arrival).
    expect(
      declarations(".file-view-lang.is-overridden #file-view-lang-select"),
    ).toContain("color: var(--accent)");
  });
});
