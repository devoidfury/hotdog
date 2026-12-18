/// <reference lib="dom" />
// Color-theme preference + custom themes: a per-BROWSER view setting.
// localStorage so it survives a reload; the CLI/server has no idea which
// palette this tab renders. Every storage access is swallowed at this
// boundary, so a blocked or throwing localStorage (private-mode Safari) can
// never break boot -- custom themes are all that is lost.
//
// Two kinds of palette:
//  - BUILT-IN (THEME_REGISTRY): each is EXACTLY one :root[data-theme="<id>"]
//    block in styles.css (recipe documented there) plus one entry here whose
//    `colors` mirror feeds the editor's swatch previews; a sync test pins
//    the mirror against the CSS bytes.
//  - CUSTOM (THEME_CUSTOM_STORAGE_KEY): user-saved {id, label, colors} in
//    localStorage. Applying one = the data-theme tag PLUS the palette
//    written as inline custom properties on <html> (inline always beats the
//    stylesheet, so a custom look overrides without fighting the CSS).
//    The theme-bootstrap.js pre-paint script mirrors this so the FIRST paint already
//    shows a stored custom palette.
//
// A stored id nothing resolves to is garbage and falls back to the default,
// so a deleted custom theme degrades instead of stranding the tab.

import type { DraftStorage } from "../composer/draft.ts";

/** One of the per-theme color slots the editor exposes. `name` is the CSS
 *  custom property; `hint` is the muted aside under the label saying what
 *  the slot paints. A custom theme is a complete map over these (the accent
 *  and status derivatives below are COMPUTED on apply, never stored). */
export interface ThemeTokenDef {
  name: string;
  label: string;
  hint?: string;
  group: string;
}

/** The syntax-layer vocabulary. The :root defaults are resolved literals
 *  (hotdog's), independent of the palette above; a CUSTOM theme overrides
 *  any of them by carrying the key in its stored colors. EVERY key has an
 *  editor swatch (the Syntax sub-groups below) -- the list is DERIVED from
 *  this vocabulary, so the pin that equates it to the CSS --syn-* set
 *  (webui-syntax-tokens.test.ts) also pins the editable set. Inline
 *  application writes and clears them all; a custom theme carrying none
 *  keeps the :root hexes. */
const SYN_TOKENS: readonly string[] = [
  "--syn-command", "--syn-operator", "--syn-key", "--syn-keyword", "--syn-name",
  "--syn-selector", "--syn-property", "--syn-string", "--syn-comment", "--syn-number",
  "--syn-boolean", "--syn-null", "--syn-anchor", "--syn-alias", "--syn-tag",
  "--syn-marker", "--syn-value", "--syn-color", "--syn-variable", "--syn-atrule",
  "--syn-attribute", "--syn-entity", "--syn-doctype", "--syn-type", "--syn-fn",
  "--syn-template", "--syn-regexp", "--syn-decorator", "--syn-heading", "--syn-fence",
  "--syn-code_block", "--syn-code", "--syn-section", "--syn-preproc",
];
export { SYN_TOKENS };

/** 34 swatches in one dialog section is too many, so the syntax group is
 *  split into four sub-sections. A token the map lacks lands in the first
 *  group: a new --syn-* key is always editable, never silently dropped. */
const SYN_GROUPS = ["Syntax: Keys", "Syntax: Literals", "Syntax: Punctuation", "Syntax: Markup"] as const;
const SYN_GROUP_OF: Record<string, string> = {
  "--syn-command": "Syntax: Keys",
  "--syn-key": "Syntax: Keys",
  "--syn-keyword": "Syntax: Keys",
  "--syn-name": "Syntax: Keys",
  "--syn-selector": "Syntax: Keys",
  "--syn-property": "Syntax: Keys",
  "--syn-heading": "Syntax: Keys",
  "--syn-fn": "Syntax: Keys",
  "--syn-type": "Syntax: Keys",
  "--syn-variable": "Syntax: Keys",
  "--syn-string": "Syntax: Literals",
  "--syn-number": "Syntax: Literals",
  "--syn-boolean": "Syntax: Literals",
  "--syn-null": "Syntax: Literals",
  "--syn-color": "Syntax: Literals",
  "--syn-template": "Syntax: Literals",
  "--syn-regexp": "Syntax: Literals",
  "--syn-value": "Syntax: Literals",
  "--syn-code": "Syntax: Literals",
  "--syn-code_block": "Syntax: Literals",
  "--syn-operator": "Syntax: Punctuation",
  "--syn-marker": "Syntax: Punctuation",
  "--syn-comment": "Syntax: Punctuation",
  "--syn-fence": "Syntax: Punctuation",
  "--syn-preproc": "Syntax: Punctuation",
  "--syn-tag": "Syntax: Markup",
  "--syn-attribute": "Syntax: Markup",
  "--syn-entity": "Syntax: Markup",
  "--syn-doctype": "Syntax: Markup",
  "--syn-anchor": "Syntax: Markup",
  "--syn-alias": "Syntax: Markup",
  "--syn-atrule": "Syntax: Markup",
  "--syn-decorator": "Syntax: Markup",
  "--syn-section": "Syntax: Markup",
};

/** "--syn-code_block" -> "Code block": the label IS the token name, so a
 *  new vocabulary entry needs no second hand-written string. */
function synLabel(name: string): string {
  const suffix = name.slice("--syn-".length);
  return suffix.charAt(0).toUpperCase() + suffix.slice(1).replaceAll("_", " ");
}

const SYNTAX_TOKEN_DEFS: readonly ThemeTokenDef[] = SYN_GROUPS.flatMap((group) =>
  SYN_TOKENS.filter((name) => (SYN_GROUP_OF[name] ?? SYN_GROUPS[0]) === group).map((name) => ({
    name,
    label: synLabel(name),
    group,
  })),
);

export const EDITABLE_TOKENS: readonly ThemeTokenDef[] = [
  { name: "--bg-canvas", label: "Canvas", hint: "base background, editor", group: "Backgrounds" },
  { name: "--bg-surface-1", label: "Surface 1", hint: "chat, header, active file tab", group: "Backgrounds" },
  { name: "--bg-surface-2", label: "Surface 2", hint: "sidebars, dialogs", group: "Backgrounds" },
  { name: "--bg-surface-3", label: "Surface 3", hint: "context menus, toggles, inputs", group: "Backgrounds" },
  { name: "--bg-surface-4", label: "Surface 4", hint: "popups, toasts, inline-code chips", group: "Backgrounds" },
  { name: "--bg-hover", label: "Hover fill", hint: "row and menu-item hover/focus", group: "Backgrounds" },
  { name: "--bg-active", label: "Active fill", hint: "pressed / selected items", group: "Backgrounds" },
  { name: "--text-primary", label: "Text", group: "Text" },
  { name: "--text-secondary", label: "Secondary text", group: "Text" },
  { name: "--text-muted", label: "Muted text", group: "Text" },
  { name: "--accent", label: "Accent", group: "Accent & borders" },
  { name: "--accent-ink", label: "Ink on accent", group: "Accent & borders" },
  { name: "--border", label: "Border", group: "Accent & borders" },
  { name: "--border-strong", label: "Strong border", group: "Accent & borders" },
  // The meaning hues: every status cue (Stop button, error chips, recording
  // border). Syntax rides its own --syn-* layer of independent literals;
  // the full vocabulary below exposes a swatch per token.
  { name: "--success", label: "Success", group: "Status & syntax" },
  { name: "--warning", label: "Warning", group: "Status & syntax" },
  { name: "--error", label: "Error", group: "Status & syntax" },
  ...SYNTAX_TOKEN_DEFS,
];

/** Tokens the set grew after the first storage shape shipped: a saved
 *  palette without one decodes to the default palette's value (exactly
 *  what that theme used to render) instead of dying at validation. */
const TOKEN_FALLBACKS: readonly string[] = ["--success", "--warning", "--error", ...SYN_TOKENS];

/** The accent slots every palette carries besides --accent itself: hover/
 *  active scale the base toward black (~0.86 / ~0.72, the CSS recipe's
 *  numbers), soft/glow are the fixed 0.12 / 0.25 alpha washes. Computed
 *  from --accent whenever a palette is written inline; the built-in CSS
 *  blocks spell the same numbers out as literals. */
const ACCENT_DERIVED: readonly string[] = ["--accent-hover", "--accent-active", "--accent-soft", "--accent-glow"];

/** The status washes, same 0.12 alpha idiom, derived from --success/--error
 *  on write (--warning ships without one; nothing styles against it). */
const STATUS_DERIVED: readonly string[] = ["--success-soft", "--error-soft"];

/** Every custom property inline theme application touches (clear + write). */
export const THEME_VARS: readonly string[] = [
  ...EDITABLE_TOKENS.map((t) => t.name),
  ...ACCENT_DERIVED,
  ...STATUS_DERIVED,
];

export type ThemeColors = Record<string, string>;

export interface WebUITheme {
  /** data-theme value on <html>; "" never occurs -- the DEFAULT palette
   *  renders from the bare :root (no attribute), so an unset attribute and
   *  the default id mean the same look. */
  id: string;
  /** Human name shown in the editor's swatches and the switcher title. */
  label: string;
  /** The complete editable-token palette (the swatch source for built-ins;
   *  the applied map for customs). */
  colors: ThemeColors;
  /** Built-in palettes ship in styles.css; customs live in localStorage. */
  builtIn: boolean;
}

/** Built-in palettes. The FIRST entry is the default (the bare-:root look).
 *  `colors` mirrors the CSS blocks verbatim (pinned by the sync test) --
 *  rendering still rides the CSS; the mirror only feeds previews/seeds. */
export const THEME_REGISTRY: WebUITheme[] = [
  {
    id: "hotdog",
    label: "Hotdog",
    builtIn: true,
    colors: {
      "--bg-canvas": "#0f0e0d",
      "--bg-surface-1": "#131110",
      "--bg-surface-2": "#211b17",
      "--bg-surface-3": "#26221e",
      "--bg-surface-4": "#302b26",
      "--bg-hover": "#362f2a",
      "--bg-active": "#3f3832",
      "--text-primary": "#edeae8",
      "--text-secondary": "#d4cec9",
      "--text-muted": "#a9a9a9",
      "--accent-ink": "#161312",
      "--accent": "#e0a32e",
      "--border": "#38302a",
      "--border-strong": "#4a3f36",
      "--success": "#34d399",
      "--warning": "#fbbf24",
      "--error": "#f87171",
      "--syn-key": "#e0a32e",
      "--syn-string": "#6ee7b7",
      "--syn-comment": "#a9a9a9",
      "--syn-number": "#8aa8cf",
      "--syn-tag": "#f87171",
      "--syn-operator": "#a9a9a9",
      "--syn-marker": "#edeae8",
      "--syn-value": "#d4cec9",
      "--syn-command": "#34d399",
      "--syn-keyword": "#e0a32e",
      "--syn-name": "#e0a32e",
      "--syn-selector": "#e0a32e",
      "--syn-property": "#e0a32e",
      "--syn-boolean": "#8aa8cf",
      "--syn-null": "#8aa8cf",
      "--syn-anchor": "#34d399",
      "--syn-alias": "#34d399",
      "--syn-color": "#34d399",
      "--syn-variable": "#34d399",
      "--syn-atrule": "#edeae8",
      "--syn-attribute": "#d4cec9",
      "--syn-entity": "#34d399",
      "--syn-doctype": "#edeae8",
      "--syn-type": "#d4cec9",
      "--syn-fn": "#34d399",
      "--syn-template": "#6ee7b7",
      "--syn-regexp": "#6ee7b7",
      "--syn-decorator": "#34d399",
      "--syn-heading": "#e0a32e",
      "--syn-fence": "#a9a9a9",
      "--syn-code_block": "#d4cec9",
      "--syn-code": "#6ee7b7",
      "--syn-section": "#edeae8",
      "--syn-preproc": "#edeae8",
    },
  },
  {
    id: "purple",
    label: "Purple",
    builtIn: true,
    colors: {
      "--bg-canvas": "#0d0d0f",
      "--bg-surface-1": "#121216",
      "--bg-surface-2": "#18181e",
      "--bg-surface-3": "#1e1e26",
      "--bg-surface-4": "#262630",
      "--bg-hover": "#2a2a36",
      "--bg-active": "#32323f",
      "--text-primary": "#e8e8ed",
      "--text-secondary": "#9a9ab0",
      "--text-muted": "#a9a9a9",
      "--accent-ink": "#ffffff",
      "--accent": "#6b4de0",
      "--border": "#2a2a38",
      "--border-strong": "#36364a",
      "--success": "#34d399",
      "--warning": "#fbbf24",
      "--error": "#f87171",
      "--syn-key": "#7c5cff",
      "--syn-string": "#fbbf24",
      "--syn-comment": "#a9a9a9",
      "--syn-number": "#8aa8cf",
      "--syn-tag": "#f87171",
      "--syn-operator": "#a9a9a9",
      "--syn-marker": "#e8e8ed",
      "--syn-value": "#9a9ab0",
      "--syn-command": "#34d399",
      "--syn-keyword": "#7c5cff",
      "--syn-name": "#7c5cff",
      "--syn-selector": "#7c5cff",
      "--syn-property": "#7c5cff",
      "--syn-boolean": "#8aa8cf",
      "--syn-null": "#8aa8cf",
      "--syn-anchor": "#34d399",
      "--syn-alias": "#34d399",
      "--syn-color": "#34d399",
      "--syn-variable": "#34d399",
      "--syn-atrule": "#e8e8ed",
      "--syn-attribute": "#9a9ab0",
      "--syn-entity": "#34d399",
      "--syn-doctype": "#e8e8ed",
      "--syn-type": "#9a9ab0",
      "--syn-fn": "#34d399",
      "--syn-template": "#fbbf24",
      "--syn-regexp": "#fbbf24",
      "--syn-decorator": "#34d399",
      "--syn-heading": "#7c5cff",
      "--syn-fence": "#a9a9a9",
      "--syn-code_block": "#9a9ab0",
      "--syn-code": "#fbbf24",
      "--syn-section": "#e8e8ed",
      "--syn-preproc": "#e8e8ed",
    },
  },
  {
    id: "solarized-dark",
    label: "Solarized Dark",
    builtIn: true,
    colors: {
      "--bg-canvas": "#002b36",
      "--bg-surface-1": "#05333e",
      "--bg-surface-2": "#0d3944",
      "--bg-surface-3": "#14414b",
      "--bg-surface-4": "#1b4953",
      "--bg-hover": "#23515b",
      "--bg-active": "#2c5963",
      "--text-primary": "#93a1a1",
      "--text-secondary": "#8b9d9e",
      "--text-muted": "#7f9496",
      "--accent-ink": "#002b36",
      "--accent": "#268bd2",
      "--border": "#46585e",
      "--border-strong": "#586e75",
      "--success": "#859900",
      "--warning": "#b58900",
      "--error": "#ea6561",
      "--syn-key": "#268bd2",
      "--syn-string": "#b58900",
      "--syn-comment": "#7b8f91",
      "--syn-number": "#8aa8cf",
      "--syn-tag": "#dc322f",
      "--syn-operator": "#7b8f91",
      "--syn-marker": "#93a1a1",
      "--syn-value": "#8b9d9e",
      "--syn-command": "#859900",
      "--syn-keyword": "#268bd2",
      "--syn-name": "#268bd2",
      "--syn-selector": "#268bd2",
      "--syn-property": "#268bd2",
      "--syn-boolean": "#8aa8cf",
      "--syn-null": "#8aa8cf",
      "--syn-anchor": "#859900",
      "--syn-alias": "#859900",
      "--syn-color": "#859900",
      "--syn-variable": "#859900",
      "--syn-atrule": "#93a1a1",
      "--syn-attribute": "#8b9d9e",
      "--syn-entity": "#859900",
      "--syn-doctype": "#93a1a1",
      "--syn-type": "#8b9d9e",
      "--syn-fn": "#859900",
      "--syn-template": "#b58900",
      "--syn-regexp": "#b58900",
      "--syn-decorator": "#859900",
      "--syn-heading": "#268bd2",
      "--syn-fence": "#7b8f91",
      "--syn-code_block": "#8b9d9e",
      "--syn-code": "#b58900",
      "--syn-section": "#93a1a1",
      "--syn-preproc": "#93a1a1",
    },
  },
  {
    id: "solarized-light",
    label: "Solarized Light",
    builtIn: true,
    colors: {
      "--bg-canvas": "#fdf6e3",
      "--bg-surface-1": "#eee8d5",
      "--bg-surface-2": "#dbd9c9",
      "--bg-surface-3": "#c9cabd",
      "--bg-surface-4": "#b6bab1",
      "--bg-hover": "#a3aba5",
      "--bg-active": "#909c99",
      "--text-primary": "#073642",
      "--text-secondary": "#445a61",
      "--text-muted": "#52666d",
      "--accent-ink": "#ffffff",
      "--accent": "#cb4b16",
      "--border": "#93a1a1",
      "--border-strong": "#586e75",
      "--success": "#26a269",
      "--warning": "#b58900",
      "--error": "#dc322f",
      "--syn-key": "#cb4b16",
      "--syn-string": "#b58900",
      "--syn-comment": "#52666d",
      "--syn-number": "#4a6fa5",
      "--syn-tag": "#dc322f",
      "--syn-operator": "#52666d",
      "--syn-marker": "#073642",
      "--syn-value": "#445a61",
      "--syn-command": "#26a269",
      "--syn-keyword": "#cb4b16",
      "--syn-name": "#cb4b16",
      "--syn-selector": "#cb4b16",
      "--syn-property": "#cb4b16",
      "--syn-boolean": "#4a6fa5",
      "--syn-null": "#4a6fa5",
      "--syn-anchor": "#26a269",
      "--syn-alias": "#26a269",
      "--syn-color": "#26a269",
      "--syn-variable": "#26a269",
      "--syn-atrule": "#073642",
      "--syn-attribute": "#445a61",
      "--syn-entity": "#26a269",
      "--syn-doctype": "#073642",
      "--syn-type": "#445a61",
      "--syn-fn": "#26a269",
      "--syn-template": "#b58900",
      "--syn-regexp": "#b58900",
      "--syn-decorator": "#26a269",
      "--syn-heading": "#cb4b16",
      "--syn-fence": "#52666d",
      "--syn-code_block": "#445a61",
      "--syn-code": "#b58900",
      "--syn-section": "#073642",
      "--syn-preproc": "#073642",
    },
  },
];

export const DEFAULT_THEME_ID = THEME_REGISTRY[0]!.id;

/** The stored value is the theme id ("hotdog", "purple", a custom id);
 *  garbage, unknown ids and missing keys all decode to the default. */
const THEME_STORAGE_KEY = "hotdog-webui-theme";
export { THEME_STORAGE_KEY };

/** JSON array of custom {id, label, colors} entries, validated on read. */
const THEME_CUSTOM_STORAGE_KEY = "hotdog-webui-themes";
export { THEME_CUSTOM_STORAGE_KEY };

/** Custom ids ride a data-theme attribute and a localStorage id, so:
 *  lowercase slug, cannot collide with a built-in id (checked on save/read). */
const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
/** Filled-accent ink choices: dark ink on a bright accent, white on a dark
 *  one (the CSS recipe's rule, decided by relative luminance). */
const DARK_INK = "#161312";
const LIGHT_INK = "#ffffff";
export { DARK_INK, LIGHT_INK };

function resolveStorage(storage?: DraftStorage): DraftStorage | null {
  if (storage) return storage;
  try {
    return window.localStorage ?? null;
  } catch {
    return null; // accessing localStorage itself can throw
  }
}

export function isThemeHex(value: unknown): value is string {
  return typeof value === "string" && HEX_RE.test(value);
}

/** One stored custom-theme entry, or null if it fails validation (a bad
 *  entry drops alone; the rest of the list survives). */
function decodeCustomTheme(raw: unknown, takenIds: Set<string>): WebUITheme | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as { id?: unknown; label?: unknown; colors?: unknown };
  if (typeof e.id !== "string" || !THEME_ID_RE.test(e.id)) return null;
  if (THEME_REGISTRY.some((t) => t.id === e.id) || takenIds.has(e.id)) return null;
  if (typeof e.label !== "string") return null;
  const label = e.label.trim().slice(0, 40);
  if (label === "") return null;
  if (typeof e.colors !== "object" || e.colors === null) return null;
  const colors = e.colors as Record<string, unknown>;
  const decoded: ThemeColors = {};
  for (const token of EDITABLE_TOKENS) {
    const raw = colors[token.name];
    if (raw === undefined) {
      // Tokens the set grew since (the status hues and the whole syntax
      // vocabulary) fall back to the default palette -- what those palettes
      // always rendered. Any other gap stays the incomplete-entry death it
      // always was.
      if (!TOKEN_FALLBACKS.includes(token.name)) return null;
      decoded[token.name] = THEME_REGISTRY[0]!.colors[token.name]!;
      continue;
    }
    if (!isThemeHex(raw)) return null;
    decoded[token.name] = raw.toLowerCase();
  }
  return { id: e.id, label, colors: decoded, builtIn: false };
}

/** The saved custom palettes, storage order, validated entry by entry:
 *  unreadable storage or garbage JSON is the empty list, a bad entry drops
 *  alone, ids colliding with a built-in or an earlier entry drop. */
export function loadCustomThemes(storage?: DraftStorage): WebUITheme[] {
  const s = resolveStorage(storage);
  if (!s) return [];
  try {
    const raw = s.getItem(THEME_CUSTOM_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: WebUITheme[] = [];
    const taken = new Set<string>();
    for (const entry of parsed) {
      const theme = decodeCustomTheme(entry, taken);
      if (theme) {
        out.push(theme);
        taken.add(theme.id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Best-effort persist: a blocked or quota-full store only costs the reload. */
export function saveCustomThemes(themes: WebUITheme[], storage?: DraftStorage): void {
  const s = resolveStorage(storage);
  if (!s) return;
  try {
    s.setItem(THEME_CUSTOM_STORAGE_KEY, JSON.stringify(themes));
  } catch {
    // blocked storage / quota exceeded: the themes are lost on reload only
  }
}

/** The palette a stored/active id resolves to (built-in or custom), or null
 *  for an id nothing ships (a custom theme deleted elsewhere). */
export function resolveTheme(id: string, storage?: DraftStorage): WebUITheme | null {
  const builtin = THEME_REGISTRY.find((t) => t.id === id);
  if (builtin) return builtin;
  return loadCustomThemes(storage).find((t) => t.id === id) ?? null;
}

/** The palette to seed an edit / swatch from: unresolvable ids fall back to
 *  the default, matching what applyThemeId renders. */
export function paletteOf(id: string, storage?: DraftStorage): ThemeColors {
  return (resolveTheme(id, storage) ?? THEME_REGISTRY[0]!).colors;
}

const LIGHT_SCHEME_THEME_ID = "solarized-light";
export { LIGHT_SCHEME_THEME_ID };

/** The light-scheme default for a visitor with NO stored key; dark, no
 *  matchMedia (older hosts, test runs), or a throwing query keep the
 *  default. theme-bootstrap.js's pre-paint script mirrors this rule -- two
 *  sources of truth by necessity (the script cannot import the module), keep
 *  them in sync. */
export function schemeThemeId(): string {
  try {
    return typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: light)").matches
      ? LIGHT_SCHEME_THEME_ID
      : DEFAULT_THEME_ID;
  } catch {
    return DEFAULT_THEME_ID;
  }
}

/** Read the preference. A stored key ALWAYS wins while its entry resolves
 *  (a stored CUSTOM id only while it is still in storage); garbage ids fall
 *  to the default. With NO key (or unreadable storage) the OS scheme decides
 *  via schemeThemeId. */
export function loadThemeId(storage?: DraftStorage): string {
  const s = resolveStorage(storage);
  if (!s) return schemeThemeId();
  try {
    const raw = s.getItem(THEME_STORAGE_KEY);
    if (typeof raw !== "string") return schemeThemeId();
    return resolveTheme(raw, s) !== null ? raw : DEFAULT_THEME_ID;
  } catch {
    return schemeThemeId();
  }
}

/** Best-effort persist: a blocked or quota-full store only costs the reload. */
export function saveThemeId(id: string, storage?: DraftStorage): void {
  const s = resolveStorage(storage);
  if (!s) return;
  try {
    s.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // blocked storage / quota exceeded: the palette flips for this page
  }
}

/** Display name for a stored/active id (the switcher's title and the
 *  editor's highlight). An id nothing resolves to displays the default's
 *  name, matching what actually renders. */
export function labelForTheme(id: string, storage?: DraftStorage): string {
  return (resolveTheme(id, storage) ?? THEME_REGISTRY[0]!).label;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = HEX_RE.exec(hex);
  if (!m) return null;
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** WCAG relative luminance, for the ink-on-accent decision. */
function relativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

/** Readable ink for a filled --accent surface: dark ink on a bright accent,
 *  white on a dark one (unparseable accents are treated as dark -> white). */
export function inkForAccent(accent: string): string {
  return relativeLuminance(accent) > 0.4 ? DARK_INK : LIGHT_INK;
}

function scaleHex(hex: string, factor: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const ch = (c: number) => Math.min(255, Math.max(0, Math.round(c * factor)));
  return `#${((1 << 24) | (ch(rgb[0]) << 16) | (ch(rgb[1]) << 8) | ch(rgb[2])).toString(16).slice(1)}`;
}

/** The four derived accent slots for an accent (see ACCENT_DERIVED). A bad
 *  accent yields its own value repeated -- writePalette is then a no-op
 *  color-wise, never garbage. */
export function accentDerivedTokens(accent: string): ThemeColors {
  const rgb = hexToRgb(accent);
  if (!rgb) {
    return { "--accent-hover": accent, "--accent-active": accent, "--accent-soft": accent, "--accent-glow": accent };
  }
  const [r, g, b] = rgb;
  return {
    "--accent-hover": scaleHex(accent, 0.86),
    "--accent-active": scaleHex(accent, 0.72),
    "--accent-soft": `rgba(${r}, ${g}, ${b}, 0.12)`,
    "--accent-glow": `rgba(${r}, ${g}, ${b}, 0.25)`,
  };
}

/** The two derived status washes (0.12 alpha, the accent idiom) for the
 *  palette's success/error bases. A base that is missing or bad contributes
 *  nothing: the bare :root wash (the default hue's) simply stays. */
export function statusDerivedTokens(colors: ThemeColors): ThemeColors {
  const out: ThemeColors = {};
  const pairs: readonly [string, string][] = [
    ["--success", "--success-soft"],
    ["--error", "--error-soft"],
  ];
  for (const [base, wash] of pairs) {
    const rgb = isThemeHex(colors[base]) ? hexToRgb(colors[base] as string) : null;
    if (rgb) out[wash] = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.12)`;
  }
  return out;
}

/** Slug from a display label ("My Cool Theme!" -> "my-cool-theme"), then
 *  uniquified against the taken ids with -2, -3... suffixes. An all-punctuation
 *  label still yields a usable id. */
export function newThemeId(label: string, taken: Iterable<string>): string {
  let slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  if (slug === "" || !THEME_ID_RE.test(slug)) slug = "theme";
  const used = new Set(taken);
  if (!used.has(slug)) return slug;
  for (let n = 2; ; n++) {
    const candidate = `${slug.slice(0, 29)}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** The documentElement surface theme application needs (structurally
 *  satisfiable by the dom-helper stub in tests). */
export interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
}

/** Lift the inline palette off <html> so the stylesheet renders again. */
export function clearInlineTheme(root: ThemeRoot): void {
  for (const name of THEME_VARS) root.style.removeProperty(name);
}

/** Write a palette as inline custom properties (the accent derivatives
 *  computed from --accent, the status washes from --success/--error).
 *  Unresolvable token values are skipped rather than written garbage. */
export function writeInlineTheme(colors: ThemeColors, root: ThemeRoot): void {
  for (const token of EDITABLE_TOKENS) {
    const value = colors[token.name];
    if (isThemeHex(value)) root.style.setProperty(token.name, value.toLowerCase());
  }
  const accent = colors["--accent"];
  if (isThemeHex(accent)) {
    for (const [name, value] of Object.entries(accentDerivedTokens(accent))) {
      root.style.setProperty(name, value);
    }
  }
  for (const [name, value] of Object.entries(statusDerivedTokens(colors))) {
    root.style.setProperty(name, value);
  }
}

/** Put a theme on the page. Built-ins render from the stylesheet: the
 *  default REMOVES the data-theme attribute (the bare :root carries the
 *  hotdog palette), any other built-in sets it. A CUSTOM theme sets its id
 *  as the attribute AND writes its palette inline (inline overrides beat
 *  every :root block). Unresolvable ids render the default. */
export function applyThemeId(id: string, root: ThemeRoot = document.documentElement): void {
  const theme = resolveTheme(id);
  clearInlineTheme(root);
  if (theme === null || theme.id === DEFAULT_THEME_ID) root.removeAttribute("data-theme");
  else {
    root.setAttribute("data-theme", theme.id);
    if (!theme.builtIn) writeInlineTheme(theme.colors, root);
  }
}

/** The boot line: load the stored preference and put it on documentElement.
 *  theme-bootstrap.js carries a tiny mirror of this, referenced from <head> so
 *  the FIRST paint already shows the stored palette (no hotdog-then-custom flash);
 *  this call is the same value re-applied once the module is up, so the two
 *  never disagree. Returns the applied id for the app's atom. */
export function applyStoredTheme(storage?: DraftStorage, root?: ThemeRoot): string {
  const id = loadThemeId(storage);
  applyThemeId(id, root ?? document.documentElement);
  return id;
}
