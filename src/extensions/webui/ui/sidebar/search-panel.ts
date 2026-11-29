/// <reference lib="dom" />
// Sidebar full-text search (sessions.tsx SearchPanel + the searchLogs
// round-trip). One atom; handlers replace the object wholesale; `open` swaps
// the two lists for the panel. The input is UNCONTROLLED: its node is stable
// across renders, so keystrokes never rebuild it; query mirrors into the
// atom for the highlight/results only.
import { reactiveState } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import { scrollHitIntoView, type SearchState } from "./sessions.tsx";
import type { SearchHitWire } from "@extensions/websocket/protocol.ts";

export const searchAtom = reactiveState<SearchState>({ open: false, query: "", pending: false, results: null });

/** Atoms the app's render effect must subscribe to. */
export const searchAtoms = [searchAtom];

// searchReqId bumps on every query edit AND on send, so a late server reply
// carrying an older id is dropped in onSearchResults.
const SEARCH_DEBOUNCE_MS = 250;
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
let searchReqId = 0;

function cancelSearchDebounce(): void {
  if (searchDebounce !== null) {
    clearTimeout(searchDebounce);
    searchDebounce = null;
  }
}

export function openSearch(): void {
  if (searchAtom().open) return;
  searchAtom({ ...searchAtom(), open: true });
  // The atom's render microtask is queued ahead of this one: the input
  // exists by the time we run.
  queueMicrotask(() => searchInputEl?.focus());
}

export function closeSearch(): void {
  cancelSearchDebounce();
  searchReqId++; // drop any in-flight reply for the abandoned query
  searchAtom({ open: false, query: "", pending: false, results: null });
}

/** The panel unmounts its input (and the hit rows), so every close must hand
 *  focus on purpose -- <body> is not an option. The header chip is the
 *  dialog's opener; it lives in the Sidebar tree, out of this module's ref
 *  reach, hence getElementById. */
function refocusSearchChip(): void {
  document.getElementById("search-btn")?.focus();
}

/** A user close (the ✕ or the chip toggle) lands focus back on the chip.
 *  Escape and hit-activation have their own paths; the auth teardown
 *  deliberately stays on bare closeSearch. */
export function closeSearchFromUi(): void {
  closeSearch();
  refocusSearchChip();
}

function sendSearch(query: string): void {
  const q = query.trim();
  if (q === "") return;
  searchReqId++;
  searchAtom({ ...searchAtom(), pending: true });
  getChat()?.searchLogs(q, searchReqId);
}

export function onSearchQuery(text: string): void {
  cancelSearchDebounce();
  searchReqId++; // any in-flight reply is now stale
  const q = text.trim();
  if (q === "") {
    searchAtom({ ...searchAtom(), query: text, pending: false, results: null });
    return;
  }
  searchAtom({ ...searchAtom(), query: text, pending: true });
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    sendSearch(text);
  }, SEARCH_DEBOUNCE_MS);
}

export function onSearchKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    closeSearch();
    refocusSearchChip(); // Escape leaves the dialog the way it entered
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    cancelSearchDebounce();
    sendSearch(searchAtom().query);
  }
}

/** logsSection is the Recent Logs pane: a cold hit's row needs it expanded
 *  to have a scroll box to reveal in. The seam object rides in from the app
 *  (layout-chrome.ts owns the seam; importing it here would pull files.ts
 *  and its load-time listeners into this module's DOM-less tests). */
export function onActivateHit(
  hit: SearchHitWire,
  logsSection: { collapsed(): boolean; toggle(): void },
): void {
  // NO hit ever attaches. LIVE: a read-only PEEK at the durable log (the
  // socket keeps its session). COLD: the same read as OBSERVING. The query
  // rides as the seek needle (chat.ts pages, reveals, or says the history
  // ran out -- never a quiet head).
  const query = searchAtom().query;
  if (hit.live) {
    getChat()?.peekSession(hit.logId, query);
    closeSearch();
    // The chip stands in while the panel unmounts; the peek's arrival
    // upgrades the handoff to the Take over claim (see onLogViewed).
    queueMicrotask(() => refocusSearchChip());
    return;
  }
  // A collapsed section has no scroll box: expand first (the height the
  // user left is already stored).
  if (logsSection.collapsed()) logsSection.toggle();
  getChat()?.viewLog(hit.logId, query);
  closeSearch();
  // Closing re-mounts the lists and the clicked row unmounted with the
  // panel; closeSearch's render is queued ahead of this microtask, so the
  // rows exist. Missing row (deleted mid-click) falls back to the chip.
  queueMicrotask(() => {
    const row = scrollHitIntoView(document, false, hit.logId);
    if (row) row.focus();
    else refocusSearchChip();
  });
}

export function onSearchResults(
  requestId: number | undefined,
  query: string,
  results: SearchHitWire[],
): void {
  if (requestId !== searchReqId) return; // stale: a newer query superseded it
  cancelSearchDebounce();
  searchAtom({ ...searchAtom(), pending: false, query, results });
}

// Uncontrolled input: the value lives in the DOM node, the atom only
// mirrors it. Stable ref identity so the node is never re-mounted (focus
// survives renders).
let searchInputEl: HTMLInputElement | null = null;
export const searchInputRef = domRef<HTMLInputElement>((el) => {
  searchInputEl = el;
});
