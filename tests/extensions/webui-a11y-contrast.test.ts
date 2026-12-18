// Contrast pin for the a11y audit's four failing pairs (2026-12-17): the
// ratios are RECOMPUTED from the shipped theme literals in styles/themes.css
// (WCAG 2.x relative luminance), so a palette edit that drops one back under
// the bar fails here instead of in a reviewer's eye.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CSS = readFileSync(
  join(import.meta.dir, "../../src/extensions/webui/ui/styles/themes.css"),
  "utf8",
);

/** The token map of one :root[data-theme="X"] block, verbatim. */
function themeTokens(id: string): Record<string, string> {
  const start = CSS.indexOf(`:root[data-theme="${id}"] {`);
  if (start < 0) throw new Error(`missing theme block: ${id}`);
  const end = CSS.indexOf("\n}", start);
  const block = CSS.slice(start, end < 0 ? CSS.length : end);
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z-]+): (#[0-9a-f]{6});/g)) out[m[1]!] = m[2]!;
  return out;
}

const lum = (hex: string): number => {
  const n = parseInt(hex.slice(1), 16);
  const lin = [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff].map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
};

const cr = (a: string, b: string): number => {
  const la = lum(a);
  const lb = lum(b);
  return la > lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05);
};

describe("webui theme contrast (a11y audit 2026-12-17)", () => {
  it("solarized-light's number family clears 4.5 on its canvas (was 2.27)", () => {
    const t = themeTokens("solarized-light");
    for (const token of ["--syn-number", "--syn-boolean", "--syn-null"]) {
      expect(cr(t[token]!, t["--bg-canvas"]!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("purple's filled-button ink clears 4.5 on its accent (was 4.35)", () => {
    const t = themeTokens("purple");
    expect(cr(t["--accent-ink"]!, t["--accent"]!)).toBeGreaterThanOrEqual(4.5);
  });

  it("solarized-dark's error and muted text clear 4.5 on its canvas (were 3.25 / 4.42)", () => {
    const t = themeTokens("solarized-dark");
    expect(cr(t["--error"]!, t["--bg-canvas"]!)).toBeGreaterThanOrEqual(4.5);
    expect(cr(t["--text-muted"]!, t["--bg-canvas"]!)).toBeGreaterThanOrEqual(4.5);
  });
});