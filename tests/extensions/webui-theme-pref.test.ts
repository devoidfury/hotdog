// Theme preference + built-in registry + custom themes (ui/theme-pref.ts)
// against fake Storage and a fake documentElement -- no mock.module. Plus
// the CSS-shape pins: every built-in palette must live where the token split
// says it lives (default = bare :root, every other id one data-theme block),
// the registry's swatch mirror must match the CSS bytes verbatim, the
// solarized ladders and contrast pairs must hold, and no accent rgba may
// leak outside a theme rule.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readWebuiStyles } from "./webui-styles.ts";
import {
  DEFAULT_THEME_ID,
  EDITABLE_TOKENS,
  LIGHT_SCHEME_THEME_ID,
  THEME_CUSTOM_STORAGE_KEY,
  THEME_REGISTRY,
  THEME_STORAGE_KEY,
  THEME_VARS,
  accentDerivedTokens,
  applyStoredTheme,
  applyThemeId,
  clearInlineTheme,
  inkForAccent,
  labelForTheme,
  loadCustomThemes,
  loadThemeId,
  newThemeId,
  paletteOf,
  resolveTheme,
  saveCustomThemes,
  saveThemeId,
  schemeThemeId,
  writeInlineTheme,
  type ThemeColors,
  type ThemeRoot,
  type WebUITheme,
} from "@extensions/webui/ui/settings/theme-pref.ts";
import type { DraftStorage } from "@extensions/webui/ui/composer/draft.ts";

class FakeStorage implements DraftStorage {
  readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class ThrowingStorage implements DraftStorage {
  getItem(): string | null {
    throw new Error("SecurityError: storage access denied");
  }
  setItem(): void {
    throw new Error("SecurityError: storage access denied");
  }
  removeItem(): void {
    throw new Error("SecurityError: storage access denied");
  }
}

class FakeRoot implements ThemeRoot {
  readonly attrs = new Map<string, string>();
  readonly props = new Map<string, string>();
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  style = {
    setProperty: (name: string, value: string) => {
      this.props.set(name, value);
    },
    removeProperty: (name: string) => {
      this.props.delete(name);
    },
  };
}

/** A complete custom palette with one obvious variation per token group. */
function customColors(over: ThemeColors = {}): ThemeColors {
  const colors: ThemeColors = {};
  for (const t of EDITABLE_TOKENS) colors[t.name] = "#202020";
  colors["--accent"] = "#00ff00";
  return { ...colors, ...over };
}

const CUSTOM_KEY = THEME_CUSTOM_STORAGE_KEY;

/** Stub matchMedia on the global AND the dom-helper window shim (in a real
 *  browser window.matchMedia IS the global binding), run the body, restore. */
function withMatchMedia(impl: ((q: string) => { matches: boolean }) | undefined, fn: () => void): void {
  const g = globalThis as Record<string, unknown>;
  const win = window as unknown as Record<string, unknown>;
  const prev = { g: g.matchMedia, w: win.matchMedia };
  try {
    g.matchMedia = impl;
    win.matchMedia = impl;
    fn();
  } finally {
    g.matchMedia = prev.g;
    win.matchMedia = prev.w;
  }
}

describe("loadThemeId", () => {
  it("no stored key + no matchMedia means the default palette", () => {
    // The test host ships no matchMedia: pin the degrade (never a throw).
    expect(loadThemeId(new FakeStorage())).toBe(DEFAULT_THEME_ID);
  });

  it("no stored key + prefers-color-scheme: light gets the light palette", () => {
    withMatchMedia((q) => ({ matches: q === "(prefers-color-scheme: light)" }), () => {
      expect(schemeThemeId()).toBe(LIGHT_SCHEME_THEME_ID);
      expect(loadThemeId(new FakeStorage())).toBe(LIGHT_SCHEME_THEME_ID);
    });
  });

  it("no stored key + dark scheme (or a throwing matchMedia) stays the default", () => {
    withMatchMedia(() => ({ matches: false }), () => {
      expect(loadThemeId(new FakeStorage())).toBe(DEFAULT_THEME_ID);
    });
    withMatchMedia(() => {
      throw new Error("nope");
    }, () => {
      expect(loadThemeId(new FakeStorage())).toBe(DEFAULT_THEME_ID);
    });
  });

  it("a stored key ALWAYS wins over the scheme; garbage stays the default", () => {
    withMatchMedia(() => ({ matches: true }), () => {
      const s = new FakeStorage();
      saveThemeId("purple", s);
      expect(loadThemeId(s)).toBe("purple");
      // Garbage resolves to the DEFAULT, not to the scheme: the scheme only
      // speaks when there is no key at all.
      s.map.set(THEME_STORAGE_KEY, "beige");
      expect(loadThemeId(s)).toBe(DEFAULT_THEME_ID);
    });
  });

  it("round-trips the stored id under the house key", () => {
    // "purple" is the NON-default id: a round-trip of the default would
    // barely differ from the no-key case.
    const s = new FakeStorage();
    saveThemeId("purple", s);
    expect(s.map.get(THEME_STORAGE_KEY)).toBe("purple");
    expect(loadThemeId(s)).toBe("purple");
  });

  it("garbage and unknown ids fall back to the default", () => {
    const s = new FakeStorage();
    for (const junk of ["beige", "1", "", "   ", "PURPLE", "HOTDOG", JSON.stringify({ id: "hotdog" })]) {
      s.map.set(THEME_STORAGE_KEY, junk);
      expect(loadThemeId(s)).toBe(DEFAULT_THEME_ID);
    }
  });

  it("a stored CUSTOM id is valid only while its entry is still in storage", () => {
    const s = new FakeStorage();
    saveCustomThemes([{ id: "forest", label: "Forest", colors: customColors(), builtIn: false }], s);
    saveThemeId("forest", s);
    expect(loadThemeId(s)).toBe("forest");
    saveCustomThemes([], s); // deleted elsewhere: the id degrades, not strands
    expect(loadThemeId(s)).toBe(DEFAULT_THEME_ID);
  });

  it("a throwing storage degrades to the default and never propagates", () => {
    expect(loadThemeId(new ThrowingStorage())).toBe(DEFAULT_THEME_ID);
    // Unreadable storage counts as no key: the scheme speaks for it too.
    withMatchMedia(() => ({ matches: true }), () => {
      expect(loadThemeId(new ThrowingStorage())).toBe(LIGHT_SCHEME_THEME_ID);
    });
    expect(() => saveThemeId("hotdog", new ThrowingStorage())).not.toThrow();
    expect(loadCustomThemes(new ThrowingStorage())).toEqual([]);
    expect(() => saveCustomThemes([], new ThrowingStorage())).not.toThrow();
  });

  it("even ACCESSING window.localStorage may throw without breaking the read", () => {
    const win = window as unknown as { localStorage?: unknown };
    const prev = win.localStorage;
    try {
      Object.defineProperty(win, "localStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError: access denied");
        },
      });
      expect(loadThemeId()).toBe(DEFAULT_THEME_ID);
      expect(() => saveThemeId("hotdog")).not.toThrow();
      expect(() => applyStoredTheme()).not.toThrow();
    } finally {
      Object.defineProperty(win, "localStorage", { configurable: true, writable: true, value: prev });
    }
  });
});

describe("registry", () => {
  it("the first entry is the default and ids are unique", () => {
    expect(THEME_REGISTRY[0]!.id).toBe(DEFAULT_THEME_ID);
    expect(new Set(THEME_REGISTRY.map((t) => t.id)).size).toBe(THEME_REGISTRY.length);
  });

  it("every built-in palette is complete over the editable tokens", () => {
    for (const theme of THEME_REGISTRY) {
      expect(theme.builtIn).toBe(true);
      for (const token of EDITABLE_TOKENS) {
        expect(theme.colors[token.name]).toMatch(/^#[0-9a-f]{6}$/);
      }
      expect(Object.keys(theme.colors).length).toBe(EDITABLE_TOKENS.length);
    }
  });

  it("every registry entry renders once a block ships for it (data-driven check)", () => {
    // The recipe promises one CSS block per id; drive that off the registry
    // itself so a new entry without a block fails here, not on a blank tab.
    const css = readWebuiStyles();
    for (const theme of THEME_REGISTRY) {
      if (theme.id === DEFAULT_THEME_ID) continue; // bare :root, no attribute
      expect(css).toContain(`:root[data-theme="${theme.id}"]`);
    }
  });

  it("THEME_VARS is the 17 editable tokens plus the accent and status derivatives", () => {
    expect(THEME_VARS).toEqual([
      ...EDITABLE_TOKENS.map((t) => t.name),
      "--accent-hover",
      "--accent-active",
      "--accent-soft",
      "--accent-glow",
      "--success-soft",
      "--error-soft",
    ]);
  });

  it("labels come from the registry, unknown ids show the default's label", () => {
    expect(labelForTheme("hotdog")).toBe("Hotdog");
    expect(labelForTheme("ghost")).toBe(labelForTheme(DEFAULT_THEME_ID));
  });

  it("labels resolve customs from storage", () => {
    const s = new FakeStorage();
    saveCustomThemes([{ id: "forest", label: "Forest", colors: customColors(), builtIn: false }], s);
    expect(labelForTheme("forest", s)).toBe("Forest");
  });
});

describe("custom theme storage", () => {
  it("round-trips a saved palette through the house key", () => {
    const s = new FakeStorage();
    const theme: WebUITheme = { id: "forest", label: "Forest", colors: customColors(), builtIn: false };
    saveCustomThemes([theme], s);
    const back = loadCustomThemes(s);
    expect(back.length).toBe(1);
    expect(back[0]!.id).toBe("forest");
    expect(back[0]!.builtIn).toBe(false);
    expect(back[0]!.colors).toEqual(theme.colors);
  });

  it("a palette missing the status slots falls back to the default's values", () => {
    // The status hues joined the set after the storage shape shipped; an
    // older (or hand-written) palette without them loads whole.
    const partial = customColors();
    delete partial["--success"];
    delete partial["--warning"];
    delete partial["--error"];
    const s = new FakeStorage();
    s.map.set(CUSTOM_KEY, JSON.stringify([{ id: "forest", label: "Forest", colors: partial }]));
    const back = loadCustomThemes(s);
    expect(back.length).toBe(1);
    expect(back[0]!.colors["--success"]).toBe(THEME_REGISTRY[0]!.colors["--success"]);
    expect(back[0]!.colors["--warning"]).toBe(THEME_REGISTRY[0]!.colors["--warning"]);
    expect(back[0]!.colors["--error"]).toBe(THEME_REGISTRY[0]!.colors["--error"]);
  });

  it("unreadable JSON is the empty list, never a throw", () => {
    const s = new FakeStorage();
    for (const junk of ["{", "null", '"forest"', "[", "{}", "42"]) {
      s.map.set(CUSTOM_KEY, junk);
      expect(loadCustomThemes(s)).toEqual([]);
    }
  });

  it("a bad entry drops alone; its good neighbors survive", () => {
    const s = new FakeStorage();
    const good = { id: "forest", label: "Forest", colors: customColors() };
    s.map.set(
      CUSTOM_KEY,
      JSON.stringify([
        good,
        { id: "BrOken", label: "uppercase id", colors: customColors() },
        { id: "purple", label: "shadowing a built-in", colors: customColors() },
        { id: "forest", label: "duplicate id", colors: customColors() },
        { id: "no-colors", label: "no palette" },
        { id: "bad-hex", label: "one bad token", colors: { ...customColors(), "--accent": "red" } },
        { id: "missing-token", label: "incomplete", colors: { "--bg-canvas": "#010203" } },
        { id: "", label: "empty id", colors: customColors() },
        { id: "ok2", label: "  Padded  ", colors: { ...customColors(), "--text-muted": "#A9A9A9" } },
      ]),
    );
    const themes = loadCustomThemes(s);
    expect(themes.map((t) => t.id)).toEqual(["forest", "ok2"]);
    expect(themes[1]!.label).toBe("Padded");
    expect(themes[1]!.colors["--text-muted"]).toBe("#a9a9a9"); // normalized lowercase
  });

  it("ids follow the slug rule: dots, spaces and quotes never reach storage-read ids", () => {
    expect(newThemeId("My Cool Theme!", [])).toBe("my-cool-theme");
    expect(newThemeId("  --Weird/../Id--  ", [])).toBe("weird-id");
    expect(newThemeId("!!!", [])).toBe("theme"); // all-punctuation still slugs
    expect(newThemeId("forest", ["forest", "theme"])).toBe("forest-2");
    expect(newThemeId("forest", ["forest", "forest-2"])).toBe("forest-3");
    expect(newThemeId("a".repeat(50), [])).toBe("a".repeat(32));
  });

  it("labels resolve, palettes resolve, unresolvable ids get the default palette", () => {
    const s = new FakeStorage();
    const colors = customColors();
    saveCustomThemes([{ id: "forest", label: "Forest", colors, builtIn: false }], s);
    expect(resolveTheme("forest", s)!.colors).toEqual(colors);
    expect(paletteOf("forest", s)).toEqual(colors);
    expect(paletteOf("purple", s)).toEqual(THEME_REGISTRY[1]!.colors);
    expect(paletteOf("ghost", s)).toEqual(THEME_REGISTRY[0]!.colors);
  });
});

describe("accent derivation", () => {
  it("the ink rule reproduces the committed built-in choices", () => {
    // hotdog's mustard is bright -> dark ink; purple is dark -> white.
    expect(inkForAccent("#e0a32e")).toBe("#161312");
    expect(inkForAccent("#7c5cff")).toBe("#ffffff");
    // solarized-dark deliberately deviates: the rule says white on the blue,
    // but base03 ink reaches 4.08:1 where white only manages 3.68.
    expect(inkForAccent("#268bd2")).toBe("#ffffff");
  });

  it("an accent pick yields the four derived slots", () => {
    const d = accentDerivedTokens("#00ff00");
    expect(Object.keys(d).sort()).toEqual([
      "--accent-active",
      "--accent-glow",
      "--accent-hover",
      "--accent-soft",
    ]);
    expect(d["--accent-hover"]).toBe("#00db00"); // 255*0.86 rounded
    expect(d["--accent-active"]).toBe("#00b800"); // 255*0.72 rounded
    expect(d["--accent-soft"]).toBe("rgba(0, 255, 0, 0.12)");
    expect(d["--accent-glow"]).toBe("rgba(0, 255, 0, 0.25)");
  });
});

describe("applyThemeId / applyStoredTheme", () => {
  it("the default REMOVES the attribute (the committed bare-:root look)", () => {
    const root = new FakeRoot();
    root.attrs.set("data-theme", "purple");
    applyThemeId(DEFAULT_THEME_ID, root);
    expect(root.attrs.has("data-theme")).toBe(false);
  });

  it("a non-default BUILT-IN id sets data-theme and leaves the sheet in charge", () => {
    const root = new FakeRoot();
    applyThemeId("purple", root);
    expect(root.attrs.get("data-theme")).toBe("purple");
    expect(root.props.size).toBe(0); // no inline vars: the CSS block renders
  });

  it("a custom theme sets its id AND writes its palette inline (derivatives included)", () => {
    const s = new FakeStorage();
    saveCustomThemes([{ id: "forest", label: "Forest", colors: customColors(), builtIn: false }], s);
    const root = new FakeRoot();
    // Fake storage is not window.localStorage; resolve inline via storage read:
    // applyThemeId reads the DEFAULT storage, so seed the browser store for this one.
    const win = window as unknown as { localStorage: DraftStorage };
    const prev = win.localStorage;
    try {
      win.localStorage = s;
      applyThemeId("forest", root);
    } finally {
      win.localStorage = prev;
    }
    expect(root.attrs.get("data-theme")).toBe("forest");
    expect(root.props.get("--bg-canvas")).toBe("#202020");
    expect(root.props.get("--accent")).toBe("#00ff00");
    expect(root.props.get("--accent-hover")).toBe("#00db00");
    expect(root.props.get("--accent-soft")).toBe("rgba(0, 255, 0, 0.12)");
    expect(root.props.size).toBe(THEME_VARS.length);
  });

  it("switching to a built-in lifts the custom inline palette off the root", () => {
    const root = new FakeRoot();
    writeInlineTheme(customColors(), root);
    expect(root.props.size).toBeGreaterThan(0);
    applyThemeId("purple", root);
    expect(root.props.size).toBe(0);
    applyThemeId(DEFAULT_THEME_ID, root);
    expect(root.props.size).toBe(0);
    expect(root.attrs.has("data-theme")).toBe(false);
  });

  it("a custom theme may carry --syn-* overrides, decoded and cleared like the rest", () => {
    const root = new FakeRoot();
    const colors = { ...customColors(), "--syn-key": "#ff00ff" };
    writeInlineTheme(colors, root);
    expect(root.props.get("--syn-key")).toBe("#ff00ff");
    // The syntax swatches are EDITABLE_TOKENS now, so they are inside
    // THEME_VARS -- no extra props beyond the palette itself.
    expect(root.props.size).toBe(THEME_VARS.length);
    clearInlineTheme(root);
    expect(root.props.size).toBe(0);
    const s = new FakeStorage();
    saveCustomThemes([{ id: "synny", label: "Synny", colors, builtIn: false }], s);
    expect(loadCustomThemes(s).find((t) => t.id === "synny")?.colors["--syn-key"]).toBe("#ff00ff");
  });

  it("a Syntax swatch edit round-trips through storage and lands in the inline props", () => {
    // One token per sub-group (Keys, Literals, Punctuation, Markup): the
    // derivation feeds every syntax token through the same storage path.
    const picks: ThemeColors = {
      "--syn-key": "#ff00ff",
      "--syn-string": "#01cd4a",
      "--syn-operator": "#00ffcc",
      "--syn-tag": "#123456",
    };
    const colors = { ...customColors(), ...picks };
    const s = new FakeStorage();
    saveCustomThemes([{ id: "syned", label: "Syned", colors, builtIn: false }], s);
    const back = loadCustomThemes(s).find((t) => t.id === "syned")!;
    for (const [name, value] of Object.entries(picks)) {
      expect(back.colors[name]).toBe(value);
      const root = new FakeRoot();
      writeInlineTheme(back.colors, root);
      expect(root.props.get(name)).toBe(value);
      clearInlineTheme(root);
      expect(root.props.has(name)).toBe(false);
    }
  });

  it("every built-in palette carries the full syntax vocabulary, so the groups render for all", () => {
    const syn = EDITABLE_TOKENS.filter((t) => t.group.startsWith("Syntax")).map((t) => t.name);
    expect(syn).toHaveLength(34);
    for (const theme of THEME_REGISTRY) {
      for (const name of syn) expect(theme.colors[name], theme.id).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it("writeInlineTheme skips garbage tokens instead of writing them", () => {
    const root = new FakeRoot();
    writeInlineTheme({ "--bg-canvas": "red", "--accent": "#0000ff" } as ThemeColors, root);
    expect(root.props.has("--bg-canvas")).toBe(false);
    expect(root.props.get("--accent")).toBe("#0000ff");
    clearInlineTheme(root);
    expect(root.props.size).toBe(0);
  });

  it("writeInlineTheme derives the status washes from the palette's hues", () => {
    const root = new FakeRoot();
    writeInlineTheme(customColors({ "--success": "#00ff00", "--error": "#ff0000" }), root);
    expect(root.props.get("--success-soft")).toBe("rgba(0, 255, 0, 0.12)");
    expect(root.props.get("--error-soft")).toBe("rgba(255, 0, 0, 0.12)");
    clearInlineTheme(root);
  });

  it("an id nothing resolves to renders the default (a custom deleted elsewhere)", () => {
    const root = new FakeRoot();
    root.attrs.set("data-theme", "forest");
    applyThemeId("forest", root); // storage ships no such theme
    expect(root.attrs.has("data-theme")).toBe(false);
    expect(root.props.size).toBe(0);
  });

  it("a boot with the pref stored applies it; no pref clears the attribute", () => {
    const s = new FakeStorage();
    const root = new FakeRoot();
    s.map.set(THEME_STORAGE_KEY, "purple");
    expect(applyStoredTheme(s, root)).toBe("purple");
    expect(root.attrs.get("data-theme")).toBe("purple");

    s.map.set(THEME_STORAGE_KEY, "beige"); // garbage: hotdog-default path
    expect(applyStoredTheme(s, root)).toBe(DEFAULT_THEME_ID);
    expect(root.attrs.has("data-theme")).toBe(false);

    s.map.clear();
    root.attrs.set("data-theme", "purple");
    expect(applyStoredTheme(s, root)).toBe(DEFAULT_THEME_ID);
    expect(root.attrs.has("data-theme")).toBe(false);
  });

  it("a boot with no pref under a light scheme lands the light palette", () => {
    withMatchMedia(() => ({ matches: true }), () => {
      const root = new FakeRoot();
      expect(applyStoredTheme(new FakeStorage(), root)).toBe(LIGHT_SCHEME_THEME_ID);
      expect(root.attrs.get("data-theme")).toBe("solarized-light");
    });
  });
});

describe("pre-paint theme bootstrap (zero-flash)", () => {
  const html = readFileSync(
    join(import.meta.dir, "../../src/extensions/webui/ui/index.html"),
    "utf8",
  );
  // The pre-paint copy moved out of index.html into its own file so the page
  // can run under a strict `script-src 'self'` CSP with zero inline scripts.
  // It is served as a hashed static asset and
  // referenced from <head>, so it still runs before the deferred module.
  const bootstrap = readFileSync(
    join(import.meta.dir, "../../src/extensions/webui/ui/theme-bootstrap.js"),
    "utf8",
  );

  it("the bootstrap mirrors the module: keys, default id, data-theme call", () => {
    // The pre-paint copy lives outside the module, so these strings are the
    // ONLY link between the two halves. Drift in either direction -- the
    // module renames a key, the copy stops matching the default -- reads red
    // here (both sides ride the module's exported constants).
    expect(bootstrap).toContain(`"${THEME_STORAGE_KEY}"`);
    expect(bootstrap).toContain(`"${CUSTOM_KEY}"`);
    expect(bootstrap).toContain(`"${DEFAULT_THEME_ID}"`);
    expect(bootstrap).toContain('setAttribute("data-theme"');
    // Custom palettes land inline before first paint, names/values re-checked.
    expect(bootstrap).toContain("setProperty");
    expect(bootstrap).toContain("--accent-hover");
    // The no-key scheme fallback mirrors schemeThemeId: same query, same id.
    expect(bootstrap).toContain("prefers-color-scheme: light");
    expect(bootstrap).toContain(`"${LIGHT_SCHEME_THEME_ID}"`);
  });

  it("the bootstrap script tag sits in the head, before any body content", () => {
    // The whole point is ZERO FLASH: the stored palette must land on <html>
    // before the browser has anything to paint. The bootstrap is external
    // now, so the pin is the TAG's placement: the <script src> reference in
    // <head>, above <body> -- a relocation below <body> must fail these.
    const headEnd = html.indexOf("</head>");
    const bodyStart = html.indexOf("<body");
    expect(headEnd).toBeGreaterThan(-1);
    expect(bodyStart).toBeGreaterThan(headEnd);
    const tag = html.indexOf('src="theme-bootstrap.js"');
    expect(tag).toBeGreaterThan(-1);
    expect(tag).toBeLessThan(headEnd);
    // And the page carries no inline script at all (the CSP contract).
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
});

describe("styles.css token split", () => {
  const css = readWebuiStyles();
  const ruleRange = (open: string): [number, number] => {
    const start = css.indexOf(open);
    if (start < 0) throw new Error(`missing rule: ${open}`);
    const end = css.indexOf("\n}", start);
    return [start, end < 0 ? css.length : end];
  };
  const [rootStart, rootEnd] = ruleRange(":root {");
  const [purpleStart, purpleEnd] = ruleRange(':root[data-theme="purple"] {');

  it("the registry swatch mirror matches the CSS blocks verbatim", () => {
    // THEME_REGISTRY.colors feeds the editor's swatches; the page renders
    // from these blocks. If the two drift, a swatch LIES -- so every
    // editable token of every built-in is pinned against its block bytes.
    const blocks: Record<string, string> = { hotdog: css.slice(rootStart, rootEnd) };
    for (const theme of THEME_REGISTRY) {
      if (theme.id === DEFAULT_THEME_ID) continue; // bare :root, no attribute
      blocks[theme.id] = css.slice(...ruleRange(`:root[data-theme="${theme.id}"] {`));
    }
    for (const theme of THEME_REGISTRY) {
      const block = blocks[theme.id];
      expect(block).toBeDefined();
      for (const token of EDITABLE_TOKENS) {
        expect(block).toContain(`${token.name}: ${theme.colors[token.name]}`);
      }
    }
  });

  it("the purple values do NOT sit in the bare :root", () => {
    const root = css.slice(rootStart, rootEnd);
    expect(root).not.toContain("124, 92, 255");
    expect(root).not.toContain("#7c5cff");
  });

  it("no literal accent rgba survives outside a theme rule", () => {
    // The .compacting and .system-message tints now ride color-mix over
    // var(--accent).
    const leaked: string[] = [];
    const re = /rgba\((?:124, 92, 255|224, 163, 46)/g;
    for (let m = re.exec(css); m; m = re.exec(css)) {
      const i = m.index;
      const inRoot = i >= rootStart && i <= rootEnd;
      const inPurple = i >= purpleStart && i <= purpleEnd;
      if (!inRoot && !inPurple) leaked.push(css.slice(i, css.indexOf(";", i)));
    }
    expect(leaked).toEqual([]);
    expect(css).toContain("color-mix(in srgb, var(--accent) 15%, transparent)");
    expect(css).toContain("color-mix(in srgb, var(--accent) 40%, transparent)");
  });
});

describe("editor selection wash", () => {
  // .editor-sel is the one accent wash that paints UNDER code text, so its
  // alpha is a two-sided budget: enough L* lift to read as a selection (the
  // shipped references are Darcula +11.5, Sublime +14.6, VS Code dark+
  // +21.3), and not so much that the code on top drops out of AA. The 0.12
  // --accent-soft wash measured +5.1 (purple) to +8.7 (hotdog) -- below all
  // three, which is the report this pins.

  const css = readWebuiStyles();
  const rgb = (h: string): number[] => {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  };
  /** Accent washed at `alpha` over `base`: what the rect composites to. */
  const wash = (accent: string, alpha: number, base: string): string => {
    const [f, b] = [rgb(accent), rgb(base)];
    return (
      "#" +
      [0, 1, 2]
        .map((i) => Math.round(alpha * f[i]! + (1 - alpha) * b[i]!).toString(16).padStart(2, "0"))
        .join("")
    );
  };
  const lum = (h: string): number => {
    const lin = rgb(h).map((v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
  };
  const cr = (a: string, b: string): number => {
    const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  /** CIE L*, the axis the eye reads a highlight on (a ratio alone understates
   *  a lift on a near-black canvas: 0.12 purple is only 1.10:1 yet invisible). */
  const lstar = (h: string): number => {
    const y = lum(h);
    return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27;
  };

  it("the rect mixes its own accent wash instead of borrowing --accent-soft", () => {
    const bg = css.match(/\.editor-sel \{[^}]*?\bbackground: ([^;]+);/)?.[1];
    expect(bg).toMatch(/^color-mix\(in srgb, var\(--accent\) (\d+)%, transparent\)$/);
  });

  it("every built-in lifts its canvas far enough to read as a selection", () => {
    const alpha = Number(css.match(/\.editor-sel \{[^}]*?var\(--accent\) (\d+)%/)?.[1]) / 100;
    for (const theme of THEME_REGISTRY) {
      const canvas = theme.colors["--bg-canvas"]!;
      const sel = wash(theme.colors["--accent"]!, alpha, canvas);
      expect(Math.abs(lstar(sel) - lstar(canvas))).toBeGreaterThanOrEqual(9);
    }
  });

  it("the code ink over the wash stays readable", () => {
    const alpha = Number(css.match(/\.editor-sel \{[^}]*?var\(--accent\) (\d+)%/)?.[1]) / 100;
    for (const theme of THEME_REGISTRY) {
      const canvas = theme.colors["--bg-canvas"]!;
      const ink = theme.colors["--text-primary"]!;
      const onCanvas = cr(ink, canvas);
      const onSel = cr(ink, wash(theme.colors["--accent"]!, alpha, canvas));
      // A theme whose ink already sits close to the canvas has no AA budget
      // left to spend (solarized-dark: base01 ink is 5.61:1 on base03); it is
      // held to the non-text floor instead of a floor it cannot meet.
      expect(onSel).toBeGreaterThanOrEqual(onCanvas >= 6 ? 4.5 : 3.5);
    }
  });

  it("a saved custom palette rides the same wash off its own accent", () => {
    // The wash is computed in CSS, so a palette stored under the old shape
    // needs no migration and no new token: it gets its own hue for free.
    const s = new FakeStorage();
    const colors = customColors({
      "--bg-canvas": "#14121f",
      "--text-primary": "#eceaf5",
      "--accent": "#ff8a3d",
    });
    saveCustomThemes([{ id: "ember", label: "Ember", colors, builtIn: false }], s);
    const root = new FakeRoot();
    const win = window as unknown as { localStorage: DraftStorage };
    const prev = win.localStorage;
    try {
      win.localStorage = s;
      applyThemeId("ember", root);
    } finally {
      win.localStorage = prev;
    }
    expect(root.attrs.get("data-theme")).toBe("ember");
    expect([...root.props.keys()].some((k) => k.includes("selection"))).toBe(false);
    const alpha = Number(css.match(/\.editor-sel \{[^}]*?var\(--accent\) (\d+)%/)?.[1]) / 100;
    const sel = wash(colors["--accent"]!, alpha, colors["--bg-canvas"]!);
    expect(Math.abs(lstar(sel) - lstar(colors["--bg-canvas"]!))).toBeGreaterThanOrEqual(9);
    expect(cr(colors["--text-primary"]!, sel)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("solarized built-ins", () => {
  // The numbers the two blocks document, pinned against the registry mirror
  // (which the verbatim-CSS test pins to the styles.css bytes).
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
  const colors = (id: string): ThemeColors => THEME_REGISTRY.find((t) => t.id === id)!.colors;
  const LADDER = [
    "--bg-canvas",
    "--bg-surface-1",
    "--bg-surface-2",
    "--bg-surface-3",
    "--bg-surface-4",
    "--bg-hover",
    "--bg-active",
  ] as const;

  it("the surface ladders run monotonic and stop clear of the text inks", () => {
    const dark = LADDER.map((t) => lum(colors("solarized-dark")[t]!));
    expect(dark.every((v, i) => i === 0 || v > dark[i - 1]!)).toBe(true);
    expect(dark[dark.length - 1]!).toBeLessThan(lum(colors("solarized-dark")["--text-muted"]!));
    const light = LADDER.map((t) => lum(colors("solarized-light")[t]!));
    expect(light.every((v, i) => i === 0 || v < light[i - 1]!)).toBe(true);
    expect(light[light.length - 1]!).toBeGreaterThan(lum(colors("solarized-light")["--text-muted"]!));
  });

  it("the accent ink and accent-vs-surface pairs sit where documented", () => {
    const d = colors("solarized-dark");
    expect(cr(d["--accent-ink"]!, d["--accent"]!)).toBeCloseTo(4.08, 1);
    expect(cr(d["--accent"]!, d["--bg-surface-1"]!)).toBeCloseTo(3.68, 1);
    // Light went orange precisely because these AA floors must hold.
    const l = colors("solarized-light");
    expect(cr(l["--accent-ink"]!, l["--accent"]!)).toBeGreaterThanOrEqual(4.5);
    expect(cr(l["--accent"]!, l["--bg-surface-1"]!)).toBeGreaterThanOrEqual(3);
    expect(cr(l["--accent-ink"]!, l["--accent"]!)).toBeCloseTo(4.61, 1);
    expect(cr(l["--accent"]!, l["--bg-surface-1"]!)).toBeCloseTo(3.76, 1);
    // Primary text is comfortable prose on both canvases.
    expect(cr(d["--text-primary"]!, d["--bg-canvas"]!)).toBeGreaterThanOrEqual(4.5);
    expect(cr(l["--text-primary"]!, l["--bg-canvas"]!)).toBeGreaterThanOrEqual(4.5);
  });
});
