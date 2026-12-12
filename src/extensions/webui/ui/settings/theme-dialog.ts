/// <reference lib="dom" />
// Theme editor dialog: the state + handlers. The header button opens it, the
// App JSX mounts ThemeEditor from theme-view.tsx, and init seeds themeIdAtom
// from the stored pref (after the theme-bootstrap.js mirror painted it). The
// atoms and handlers below are the dialog's whole surface; theme-view.tsx
// holds the pure editor state and the view, theme-pref.ts the storage/paint
// layer. Zero wire throughout: themes are per-browser view state.

import { reactiveState } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import {
  THEME_REGISTRY,
  applyThemeId,
  loadCustomThemes,
  newThemeId,
  saveCustomThemes,
  saveThemeId,
  writeInlineTheme,
  type WebUITheme,
} from "./theme-pref.ts";
import {
  adoptThemeDraft,
  closeThemeEditor,
  initialThemeEditorState,
  openThemeEditor,
  openThemeNameEntry,
  setThemeDraftColor,
  themeDraftDirty,
  type ThemeEditorState,
} from "./theme-view.tsx";

export const themeIdAtom = reactiveState<string>("");
export const themeEditorAtom = reactiveState<ThemeEditorState>(initialThemeEditorState);

// Imperative handle on the dialog root (focus-in on open, the settings
// dialog's idiom).
let themeRootEl: HTMLElement | null = null;
export const themeRootRef = domRef<HTMLElement>((el) => {
  themeRootEl = el;
});

export function openThemeDialog(): void {
  themeEditorAtom(openThemeEditor(themeIdAtom()));
  queueMicrotask(() => themeRootEl?.focus());
}

/** ✕/Escape leave the dialog the way they entered: focus back on the palette
 *  button. Unsaved draft edits are discarded with it, and discarding means
 *  re-applying the base palette -- a live preview must never outlive its
 *  dialog. */
export function closeThemeDialog(): void {
  const st = themeEditorAtom();
  if (themeDraftDirty(st)) applyThemeId(st.baseId);
  themeEditorAtom(closeThemeEditor());
  document.getElementById("theme-btn")?.focus();
}

/** Swatch click: the theme lands on the page and in storage; the draft
 *  re-seeds onto it (unsaved preview edits are gone with the switch). */
export function applyThemeChoice(id: string): void {
  saveThemeId(id);
  applyThemeId(id);
  themeIdAtom(id);
  themeEditorAtom(adoptThemeDraft(themeEditorAtom(), id));
}

/** A color input moved: draft update + live preview (writeInlineTheme
 *  re-writes the whole palette, the accent derivatives included, so
 *  hover/active/soft/glow track every accent pick). Garbage hex already
 *  failed validation in the pure fn -- no atom, no DOM touch. */
export function onThemeColor(token: string, hex: string): void {
  const prev = themeEditorAtom();
  const next = setThemeDraftColor(prev, token, hex);
  if (next === prev) return;
  themeEditorAtom(next);
  writeInlineTheme(next.draft, document.documentElement);
}

/** Revert button / Escape's middle step: the base palette back on screen,
 *  draft re-seeded. The dialog stays open. */
export function revertThemeDraft(): void {
  const st = themeEditorAtom();
  applyThemeId(st.baseId);
  themeEditorAtom(adoptThemeDraft(st, st.baseId));
}

/** The "Save New" click: opens the name field + Save and
 *  moves focus in (the openSettings focus idiom, scoped to the dialog). */
export function onStartSaveAsNew(): void {
  themeEditorAtom(openThemeNameEntry(themeEditorAtom()));
  queueMicrotask(() => {
    const box = themeRootEl?.querySelector(".theme-name") as unknown as { focus?: () => void } | null;
    box?.focus?.();
  });
}

/** Save the draft as a NEW custom theme and switch onto it. Built-in
 *  palettes are never written: they live in styles.css; storage holds only
 *  user palettes. The label slug becomes the data-theme id, uniquified. */
export function onSaveThemeDraft(): void {
  const st = themeEditorAtom();
  const label = st.name.trim().slice(0, 40);
  if (label === "") return; // the button is disabled for this; belt anyway
  const customs = loadCustomThemes();
  const theme: WebUITheme = {
    id: newThemeId(label, [...THEME_REGISTRY.map((t) => t.id), ...customs.map((t) => t.id)]),
    label,
    colors: { ...st.draft },
    builtIn: false,
  };
  saveCustomThemes([...customs, theme]);
  saveThemeId(theme.id);
  applyThemeId(theme.id);
  themeIdAtom(theme.id);
  // adoptThemeDraft collapses the name entry with the (now clean) draft;
  // the typed text is gone with the field.
  themeEditorAtom(adoptThemeDraft({ ...st, name: "" }, theme.id));
}

/** Write the draft onto the CUSTOM theme it was opened on (the Update
 *  button; hidden unless the base is one of the user's themes and the draft
 *  is dirty). Same id, no new entry, no rename: updating is a storage write
 *  and a clean-draft re-seed. A base deleted elsewhere vanishes the button
 *  next render; a built-in base never reaches this. */
export function onUpdateThemeDraft(): void {
  const st = themeEditorAtom();
  const customs = loadCustomThemes();
  const idx = customs.findIndex((t) => t.id === st.baseId);
  if (idx < 0) return;
  customs[idx] = { ...customs[idx]!, colors: { ...st.draft } };
  saveCustomThemes(customs);
  themeEditorAtom(adoptThemeDraft(st, st.baseId));
}

/** Two-step delete confirmed: the entry leaves storage; deleting the theme
 *  on screen falls back to the default palette (its draft with it). The
 *  registry head IS the default (no DEFAULT_* import; house lint). */
export function onConfirmThemeDelete(id: string): void {
  saveCustomThemes(loadCustomThemes().filter((t) => t.id !== id));
  const defaultId = THEME_REGISTRY[0]!.id;
  const st = themeEditorAtom();
  if (st.baseId === id) {
    saveThemeId(defaultId);
    applyThemeId(defaultId);
    themeIdAtom(defaultId);
    themeEditorAtom(adoptThemeDraft({ ...st, confirmDeleteId: null }, defaultId));
  } else {
    themeEditorAtom({ ...st, confirmDeleteId: null });
  }
}
