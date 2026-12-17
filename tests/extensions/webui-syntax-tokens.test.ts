// Shape pin for the syntax layer: every .tk-/.tok- colour rule reads a
// --syn-* variable (never a palette token), and every theme block defines
// the full --syn-* set. Same read-the-CSS-text idiom as the other webui
// pins -- the dom-helper has no CSSOM.

import { describe, expect, it } from "bun:test";
import { readWebuiStyles } from "./webui-styles.ts";
import { SYN_TOKENS, EDITABLE_TOKENS } from "@extensions/webui/ui/settings/theme-pref.ts";

const CSS = readWebuiStyles();

/** Every --syn-* name declared in the bare :root -- the vocabulary. */
const SYN_VARS: string[] = [
  ...new Set([...CSS.matchAll(/^\s{4}(--syn-[a-z_]+):/gm)].map((m) => m[1]!)),
];

/** Every rule in the sheet whose selector lists token classes. */
const tokenRules = (): { selector: string; body: string }[] => {
  const out: { selector: string; body: string }[] = [];
  const re = /(^|\n)([^\n{}]*\b(?:tk|tok)-[a-z_]+\b[^\n{}]*)\{([^}]*)\}/g;
  for (let m = re.exec(CSS); m; m = re.exec(CSS)) {
    out.push({ selector: m[2]!.trim(), body: m[3]! });
  }
  return out;
};

describe("syntax layer", () => {
  it("declares a non-trivial vocabulary", () => {
    expect(SYN_VARS.length).toBeGreaterThan(30);
    expect(new Set(SYN_VARS).size).toBe(SYN_VARS.length);
  });

  it("every token rule's colour comes from a --syn-* variable", () => {
    // The one exempt rule is the file viewer's hard-coded shell green: a
    // sink delta that predates the layer and stays theme-invariant.
    const bad = tokenRules()
      .filter((r) => /(^|[;{\s])color:/.test(r.body))
      .filter((r) => r.selector !== ".tk-command")
      .filter((r) => !/color: var\(--syn-[a-z_]+\)/.test(r.body))
      .map((r) => r.selector);
    expect(bad).toEqual([]);
  });

  it("the viewer's shell green stays a literal", () => {
    expect(CSS).toContain(".tk-command {\n    color: #8bd5a0;\n}");
  });

  it("every theme block defines the full --syn-* set", () => {
    const blocks = [...CSS.matchAll(/:root\[data-theme="([a-z-]+)"\] \{([\s\S]*?)\n\}/g)];
    expect(blocks.length).toBeGreaterThan(0);
    for (const [, id, body = ""] of blocks) {
      const missing = SYN_VARS.filter((v) => !body.includes(`${v}:`));
      expect(missing, `theme ${id}`).toEqual([]);
    }
  });

  it("the bare :root's --syn-* defaults are resolved literals, full set", () => {
    // The two sets are independent: the defaults are hotdog's effective
    // hexes, never var() refs to the palette, so retuning --accent/--warning/
    // ... moves the status cues and never a highlighted string.
    const root = /(^|\n):root \{([\s\S]*?)\n\}/.exec(CSS);
    expect(root).not.toBeNull();
    const body = root![2]!;
    expect([...body.matchAll(/--syn-[a-z_]+: var\(/g)].map((m) => m[0])).toEqual([]);
    expect(SYN_VARS.filter((v) => !body.includes(`${v}:`))).toEqual([]);
  });

  it("theme-pref's SYN_TOKENS is exactly the CSS vocabulary", () => {
    expect([...SYN_TOKENS].sort()).toEqual([...SYN_VARS].sort());
  });

  it("every CSS syntax token is an editable swatch", () => {
    // The editable syntax set is DERIVED from SYN_TOKENS, so this pin makes
    // the two drift-proof in the direction that matters: a new --syn-* key
    // without a swatch fails here.
    const editable = new Set(EDITABLE_TOKENS.map((t) => t.name));
    expect(SYN_VARS.filter((v) => !editable.has(v))).toEqual([]);
  });

  it("no theme block spells a syntax colour as a palette token", () => {
    const blocks = [...CSS.matchAll(/:root\[data-theme="([a-z-]+)"\] \{([\s\S]*?)\n\}/g)];
    for (const [, id, body = ""] of blocks) {
      const leaked = [...body.matchAll(/--syn-[a-z_]+: var\(--/g)].map((m) => m[0]);
      expect(leaked, `theme ${id}`).toEqual([]);
    }
  });
});
