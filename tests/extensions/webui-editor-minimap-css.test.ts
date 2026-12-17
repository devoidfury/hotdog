// Structural pins for the editor minimap scrollbar rail (styles sheet, text
// search -- the dom-helper has no CSSOM). The rail is a flex sibling of the
// viewport, its hit target is wide, the visible track is narrow, the native
// vertical scrollbar is hidden, and diff mark colors equal the gutter colors.

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { readWebuiStyles, webuiBodies, webuiDeclarations } from "./webui-styles.ts";

const CSS = readWebuiStyles();
const declarations = (sel: string): string => webuiDeclarations(CSS, sel);
const numberIn = (body: string, prop: string): number => {
  const m = new RegExp(`(?:^|\\s)${prop}:\\s*([0-9.]+)px`).exec(body);
  if (!m) throw new Error(`missing ${prop} px in: ${body}`);
  return Number(m[1]);
};

describe("editor minimap rail geometry (styles.css)", () => {
  it("the stage is a flex row inside the editor column", () => {
    const stage = declarations(".editor-stage");
    expect(stage).toContain("display: flex");
    expect(stage).toContain("flex-direction: row");
    expect(stage).toContain("flex: 1");
    expect(stage).toContain("min-height: 0");
  });

  it("the viewport still flexes/scrolls/paints the canvas", () => {
    const vp = declarations(".editor-viewport");
    expect(vp).toContain("flex: 1");
    expect(vp).toContain("min-height: 0");
    expect(vp).toContain("overflow: auto");
    expect(vp).toContain("background: var(--bg-canvas)");
  });

  it("the rail hit target is ~26px wide and disables text selection/touch gestures", () => {
    const rail = declarations(".editor-minimap");
    expect(numberIn(rail, "width")).toBe(26);
    expect(rail).toContain("flex: 0 0 26px");
    expect(rail).toContain("cursor: pointer");
    expect(rail).toContain("user-select: none");
    expect(rail).toContain("touch-action: none");
  });

  it("the visible track rail is narrower than the hit area and inset at the right edge", () => {
    const track = declarations(".editor-minimap-track");
    expect(track).toContain("position: absolute");
    expect(numberIn(track, "width")).toBe(10);
    expect(track).toContain("right:");
    expect(track).toContain("background: var(--bg-surface-2)");
    expect(track).toContain("pointer-events: none");
    expect(numberIn(track, "width")).toBeLessThan(numberIn(declarations(".editor-minimap"), "width"));
  });

  it("marks and cursors ride absolute full-track group wrappers with no pointer events", () => {
    for (const sel of [".editor-minimap-marks", ".editor-minimap-cursors"]) {
      const group = declarations(sel);
      expect(group).toContain("position: absolute");
      expect(group).toContain("inset: 0");
      expect(group).toContain("pointer-events: none");
    }
  });
});

describe("native vertical scrollbar hidden, horizontal kept (styles.css)", () => {
  it("per-axis webkit rules hide the vertical bar and keep the horizontal bar", () => {
    expect(declarations("::-webkit-scrollbar")).toContain("width: 6px");
    expect(declarations(".editor-viewport::-webkit-scrollbar:vertical")).toContain("width: 0");
    expect(declarations(".editor-viewport::-webkit-scrollbar:vertical")).toContain("display: none");
    expect(declarations(".editor-viewport::-webkit-scrollbar:horizontal")).toContain("height: 6px");
  });

  it("documents the no-webkit fallback (both hidden; horizontal stays reachable)", () => {
    expect(CSS).toMatch(/@supports not selector\(::-webkit-scrollbar\)[\s\S]*?\.editor-viewport\s*\{[\s\S]*?scrollbar-width:\s*none/);
  });
});

describe("rail visuals use theme tokens and gutter mark colors", () => {
  it("diff mark colors equal the gutter's", () => {
    const color = (sel: string): string | undefined => {
      for (const body of webuiBodies(CSS, sel)) {
        const m = /(?:background|border-bottom):[^;]*?(#[0-9a-fA-F]{6})/.exec(body);
        if (m) return m[1];
      }
      return undefined;
    };
    expect(color(".editor-minimap-added")).toBe(color(".ws-mark-added"));
    expect(color(".editor-minimap-modified")).toBe(color(".ws-mark-modified"));
    expect(color(".editor-minimap-deleted")).toBe(color(".ws-mark-deleted"));
    expect(color(".editor-minimap-added")).toBe("#81b88b");
    expect(color(".editor-minimap-modified")).toBe("#e2c08d");
    expect(color(".editor-minimap-deleted")).toBe("#c74e39");
  });

  it("viewport thumb and cursor ticks use accent/muted tokens (primary stronger)", () => {
    const thumb = declarations(".editor-minimap-thumb");
    expect(thumb).toContain("background: var(--accent-soft)");
    expect(thumb).toContain("var(--border-strong)");
    expect(thumb).toContain("pointer-events: none");
    expect(declarations(".editor-minimap-cursor")).toContain("background: var(--text-muted)");
    expect(declarations(".editor-minimap-cursor.is-primary")).toContain("background: var(--accent)");
    expect(declarations(".editor-minimap-mark")).toContain("pointer-events: none");
  });

  it("hover/active states are subtle; transitions respect prefers-reduced-motion", () => {
    expect(declarations(".editor-minimap:hover .editor-minimap-track")).toContain("background:");
    expect(declarations(".editor-minimap:active .editor-minimap-track")).toContain("background:");
    expect(declarations(".editor-minimap-thumb")).toContain("transition:");
    const raw = readFileSync("src/extensions/webui/ui/styles/editor.css", "utf8");
    expect(raw).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.editor-minimap-thumb \{\s*transition: none;/);
  });
});
