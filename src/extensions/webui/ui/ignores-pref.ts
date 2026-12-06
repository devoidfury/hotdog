/// <reference lib="dom" />
// Per-browser ignore-layer preference shared by the palette's Alt+I toggle,
// the composer @-popup's Alt+I toggle, and the @ completion requests: one
// key, so a flip on one surface changes what the other sends on the next
// keystroke. Storage doctrine per thinking-pref.ts (every access swallowed
// at this boundary; a blocked store costs the preference, not the app).

import type { DraftStorage } from "./composer/draft.ts";

export const IGNORES_STORAGE_KEY = "hotdog.paletteIgnores";

function resolveStorage(storage?: DraftStorage): DraftStorage | null {
  if (storage) return storage;
  try {
    return window.localStorage ?? null;
  } catch {
    return null; // accessing localStorage itself can throw
  }
}

/** Read the preference: anything but the literal "off" -- absent included
 *  -- means ignores ON. */
export function loadRespectIgnores(storage?: DraftStorage): boolean {
  const s = resolveStorage(storage);
  if (!s) return true;
  try {
    return s.getItem(IGNORES_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

/** The Alt+I chord: Alt alone with i/I -- mac Option+I emits the dead-key
 *  spelling "ˆ", accepted alongside. One home; both surfaces match through it. */
export function isIgnoresChord(e: KeyboardEvent): boolean {
  return e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "i" || e.key === "I" || e.key === "ˆ");
}

/** Best-effort persist of the ignore pref. */
export function storeRespectIgnores(on: boolean, storage?: DraftStorage): void {
  const s = resolveStorage(storage);
  if (!s) return;
  try {
    s.setItem(IGNORES_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // blocked / quota-full: the flip still applies this session, only the
    // reload forgets it.
  }
}
