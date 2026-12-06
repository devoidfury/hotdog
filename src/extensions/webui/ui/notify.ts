/// <reference lib="dom" />
// Hidden-tab signaling for the attached session's turn ends: a title badge,
// a favicon mark, and one Web Notification per off-edge. The single source
// is liveAnnounceAtom in app.tsx: this module consumes those strings and
// never re-derives run boundaries. Only the fixed edge strings below reach
// the title, favicon, or notification, so a stopped or failed turn cannot
// claim completion.
//
// Sinks fire only while document.hidden; handleVisibilityChange clears them
// on return. Nothing prompts at load: the requestPermission() ask rides the
// first hidden off-edge, at most once ever (the asked flag persists), and a
// decline only silences the notification -- badge and favicon need none.
// Browser prompt policy can burn that single ask with no visible prompt at
// all (Chrome suppresses gesture-less prompts, Firefox
// requireUserInteraction denies them): the flag is spent all the same and
// badge + favicon keep working.
//
// Painting is unconditional: the asked flag is the only persisted state
// (per-browser, the thinking-pref.ts storage idiom).

import type { DraftStorage } from "./composer/draft.ts";

/** "1" = the permission ask has been spent (this browser, forever). */
export const NOTIFY_ASKED_STORAGE_KEY = "hotdog-webui-notify-asked";

export type NotifyTier = "done" | "failed" | "stopped" | "waiting";

// Edge strings are exported so app.tsx spells them through these constants:
// a rename cannot silently desync the announcer from the tier map.
export const WORKING_EDGE = "Working";

// Not an announce string; questionHeld supplies it.
export const QUESTION_EDGE = "Question awaiting";

export const REPLY_COMPLETE_EDGE = "Reply complete";
export const RUN_FAILED_EDGE = "Run failed";
export const CONNECTION_LOST_EDGE = "Connection lost";
export const WORK_STOPPED_EDGE = "Work stopped";

interface EdgeSpec {
  tier: NotifyTier;
  /** Title-badge glyph. */
  mark: string;
  /** Favicon dot color (fixed, not themed -- it is a signal, not chrome). */
  color: string;
}

// Exact match by design: anything unmapped (the on-edge, or a future
// announce string) can produce no signal at all.
export const OFF_EDGES: Record<string, EdgeSpec> = {
  [REPLY_COMPLETE_EDGE]: { tier: "done", mark: "\u2713", color: "#2aa198" },
  [RUN_FAILED_EDGE]: { tier: "failed", mark: "\u2715", color: "#dc322f" },
  [CONNECTION_LOST_EDGE]: { tier: "failed", mark: "\u2715", color: "#dc322f" },
  [WORK_STOPPED_EDGE]: { tier: "stopped", mark: "\u25a0", color: "#b58900" },
  [QUESTION_EDGE]: { tier: "waiting", mark: "?", color: "#268bd2" },
};

function storage(): DraftStorage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null; // accessing localStorage itself can throw
  }
}

function readFlag(key: string): string | null {
  const s = storage();
  try {
    return s ? s.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeFlag(key: string, value: string): void {
  const s = storage();
  try {
    s?.setItem(key, value);
  } catch {
    // blocked / quota-full: the signal still lands this page-load
  }
}

function isHidden(): boolean {
  try {
    return document.hidden === true;
  } catch {
    return false;
  }
}

// ── Sink state ──────────────────────────────────────────────────────────────

let signalText: string | null = null;
// Re-fire guard: one Notification per off-edge even if a caller re-delivers
// the identical string. Reset on every clear and every on-edge, so a LATER
// turn's same-worded off-edge still notifies.
let lastNotified = "";
let baseTitle: string | null = null;
// undefined = no icon link touched yet; null = a link existed with no href.
let baseIconHref: string | null | undefined;
let injectedLink: HTMLElement | null = null;

function faviconHref(color: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="7" fill="${color}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// rel~= semantics by hand (token match): the dom-helper selector grammar has
// [attr="val"] but no ~=.
function iconLink(): HTMLElement | null {
  for (const el of Array.from(document.querySelectorAll("link"))) {
    const rel = el.getAttribute("rel");
    if (rel && rel.toLowerCase().split(/\s+/).includes("icon")) return el;
  }
  return null;
}

function paintFavicon(href: string): void {
  // Own injection first: iconLink() would find the link WE created and latch
  // its marked href as the "original" to restore.
  if (injectedLink) {
    injectedLink.setAttribute("href", href);
    return;
  }
  const link = iconLink();
  if (link) {
    if (baseIconHref === undefined) baseIconHref = link.getAttribute("href");
    link.setAttribute("href", href);
    return;
  }
  const created = document.createElement("link");
  created.setAttribute("rel", "icon");
  created.setAttribute("type", "image/svg+xml");
  created.setAttribute("href", href);
  (document.head ?? document.documentElement).appendChild(created);
  injectedLink = created;
}

function restoreFavicon(): void {
  if (injectedLink) {
    injectedLink.remove();
    injectedLink = null;
    return;
  }
  if (baseIconHref !== undefined) {
    const link = iconLink();
    if (link) {
      if (baseIconHref === null) link.removeAttribute("href");
      else link.setAttribute("href", baseIconHref);
    }
    baseIconHref = undefined;
  }
}

// Title-only: no body option, so reply text has no path to the notification.
function fireNotification(text: string): void {
  let Ctor: typeof Notification | undefined;
  try {
    Ctor = typeof Notification === "undefined" ? undefined : Notification;
  } catch {
    return;
  }
  if (!Ctor) return;
  let permission: NotificationPermission;
  try {
    permission = Ctor.permission;
  } catch {
    return;
  }
  if (permission === "denied") return;
  if (permission === "granted") {
    try {
      new Ctor(text);
    } catch {
      // a blocked/throwing constructor must not break the sinks
    }
    return;
  }
  // "default": ask at most once, ever. The flag is written BEFORE the ask,
  // so a reload mid-prompt cannot spend a second one.
  if (readFlag(NOTIFY_ASKED_STORAGE_KEY) === "1") return;
  writeFlag(NOTIFY_ASKED_STORAGE_KEY, "1");
  try {
    const asked = Ctor.requestPermission();
    if (asked && typeof asked.then === "function") {
      asked.then(
        (p) => {
          // The prompt can outlive the hide: if the user returned before it
          // resolved, the badge moment already passed (the sinks are
          // cleared) -- notify only a tab that is STILL hidden.
          if (p === "granted" && isHidden()) {
            try {
              new Ctor(text);
            } catch {
              // as above
            }
          }
        },
        () => undefined, // rejection: the asked flag already stands
      );
    }
  } catch {
    // old API threw synchronously; the asked flag already stands
  }
}

function applySignal(text: string, spec: EdgeSpec): void {
  if (!isHidden()) return;
  if (text !== lastNotified) {
    lastNotified = text;
    fireNotification(text);
  }
  signalText = text;
  try {
    if (baseTitle === null) baseTitle = document.title;
    document.title = `${spec.mark} ${text} \u00b7 ${baseTitle}`;
  } catch {
    // a frozen title still leaves favicon + notification
  }
  paintFavicon(faviconHref(spec.color));
}

function clearSinks(): void {
  lastNotified = "";
  if (signalText === null) return;
  signalText = null;
  if (baseTitle !== null) {
    try {
      document.title = baseTitle;
    } catch {
      // as above
    }
    baseTitle = null;
  }
  restoreFavicon();
}

// ── Public seam ─────────────────────────────────────────────────────────────

/** Every liveAnnounceAtom value flows through here. The on-edge ("Working")
 *  supersedes any stale signal (a new run started somewhere while this tab
 *  stayed hidden); off-edge strings signal by the tier map. */
export function announceBoundary(value: string): void {
  if (value === WORKING_EDGE) {
    clearSinks();
    return;
  }
  const spec = OFF_EDGES[value];
  if (!spec) return;
  applySignal(value, spec);
}

export function questionHeld(): void {
  applySignal(QUESTION_EDGE, OFF_EDGES[QUESTION_EDGE]!);
}

/** Clears ONLY the waiting tier: a question dismissed by a Stop or a failure
 *  must not wipe the stopped/failed badge the off-edge just painted (and the
 *  answer itself is not a completion claim). */
export function questionAnswered(): void {
  if (signalText === QUESTION_EDGE) clearSinks();
}

/** visibilitychange sink (registered by app.tsx): returning to the tab
 *  clears the badge + favicon; hiding never re-fires an old signal. */
export function handleVisibilityChange(): void {
  if (!isHidden()) clearSinks();
}
