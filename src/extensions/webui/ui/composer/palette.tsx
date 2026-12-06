/// <reference lib="dom" />
// Ctrl+K command palette: a slash-command launcher over the SAME server
// completion source the composer's Tab popup reads (C2S complete on "/":
// names plus each command's description, no new wire), plus a FILES mode
// ("@" prefix) for quick-opening workspace files (C2S searchFiles,
// requestId-correlated; stale ids drop client-side). The overlay borrows
// the settings dialog's aria-modal idiom and the completion menu's
// .completion-item/.active arrow grammar; Enter runs sendSlashCommand in
// commands mode and opens the selected file through the injected workbench
// seam in files mode. The palette traps focus: Tab cycles inside the
// overlay, stray focus is steered back, and closing restores the pre-chord
// focus. Alt+I flips the shared ignore pref (ui/ignores-pref.ts) anywhere
// under the overlay. With focus on the palette's own input, keystrokes
// cannot leak into the composer; the Ctrl+K chord lives in the app's
// document keydown handler (one chord, one handler -- typing in the
// textarea bubbles there too).

import { reactiveState } from "../utils.ts";
import { isIgnoresChord, loadRespectIgnores, storeRespectIgnores } from "../ignores-pref.ts";
import { domRef, chatInputEl } from "../dom-refs.ts";
import { getChat } from "../session.ts";
import type { CompletionItem } from "../chat/chat-messages.ts";
import type { SearchFileMatchWire, SearchFilesResultWire } from "@extensions/websocket/protocol.ts";
import type { JsxChild } from "@utils/jsx";

/** A query starting with this is FILES mode; everything else is commands
 *  mode (slash names always start with "/", so the two never collide). */
export const FILES_PREFIX = "@";
/** Keystroke quiet-period before a files search rides the wire: one request
 *  per pause, not per character (a walk over real roots is not free). */
export const SEARCH_DEBOUNCE_MS = 150;
/** An old daemon has no searchFiles handler: nothing answers the request,
 *  so after this much quiet the pane says so instead of spinning. */
export const SEARCH_TIMEOUT_MS = 3000;

export interface FilesPane {
  /** Client-ranked (rankFiles); walk order until a reply lands. */
  matches: SearchFileMatchWire[];
  truncated: boolean;
  /** The server skipped at least one ignore-matching subtree for this
   *  query (a lifted one never sets it). */
  ignored: boolean;
  loading: boolean;
  error: string | null;
}

export interface PaletteState {
  /** Full command list ("/name" values + descriptions), cached per connection. */
  options: CompletionItem[];
  /** Type-ahead text (case-insensitive substring of the name). */
  query: string;
  index: number;
  /** Files-mode state; null until the first search of the mode (a bare "@"
   *  renders its hint instead). Absent = commands mode. */
  files?: FilesPane | null;
  /** false = the walk includes the ignore-matching dirs (the Alt+I toggle);
   *  mirrors the wire field: rides requests only when false. */
  respectIgnores?: boolean;
}

export const paletteAtom = reactiveState<PaletteState | null>(null);

/** Re-export: the ignore pref key lives in ui/ignores-pref.ts (one key for
 *  the palette toggle and the composer's @ completion requests). */
export { IGNORES_STORAGE_KEY as PALETTE_IGNORES_STORAGE_KEY } from "../ignores-pref.ts";

export function paletteMode(query: string): "commands" | "files" {
  return query.startsWith(FILES_PREFIX) ? "files" : "commands";
}

let paletteInputEl: HTMLInputElement | null = null;
export const paletteInputRef = domRef<HTMLInputElement>((el) => {
  paletteInputEl = el;
});

let paletteRootEl: HTMLElement | null = null;
export const paletteRootRef = domRef<HTMLElement>((el) => {
  paletteRootEl = el;
});

// Focus restoration: what held focus before the chord opened the overlay
// (normally the composer; body/nothing falls back to it on close).
let restoreFocusEl: HTMLElement | null = null;

/** The stray-focus half of the trap (registered on document while the
 *  palette is open): a click on the backdrop or anywhere off-overlay gets
 *  its focus steered back to the palette input. */
function steerStrayFocus(e: Event): void {
  if (!paletteAtom() || !paletteInputEl || !paletteRootEl) return;
  const t = e.target as Node | null;
  if (t !== null && paletteRootEl.contains(t)) return;
  paletteInputEl.focus();
}

/** Tab/Shift+Tab cycle focus through the overlay's own focusable controls
 *  (today just the input; item rows join the cycle if they become focusable). */
function cyclePaletteFocus(backwards: boolean): void {
  const focusables = paletteRootEl
    ? Array.from(
        paletteRootEl.querySelectorAll<HTMLElement>(
          'input, button, select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
        ),
      )
    : [];
  const at = focusables.indexOf(document.activeElement as HTMLElement);
  const next =
    focusables.length === 0
      ? paletteInputEl
      : focusables[(at + (backwards ? -1 : 1) + focusables.length) % focusables.length] ?? paletteInputEl;
  next?.focus();
}

// Names cache keyed on the chat controller: a logout/re-login swaps the
// socket, so a new owner refetches.
let nameCache: CompletionItem[] | null = null;
let nameCacheOwner: object | null = null;

function fetchCommandNames(onNames: (options: CompletionItem[], owner: object) => void): void {
  // The owner is captured at REQUEST time: a reply landing after a
  // logout/re-login swap must not credit the NEW controller with the old
  // connection's names.
  const owner = getChat();
  if (!owner) return;
  owner.requestCompletions("/", 1, (options) => onNames(options, owner));
}

function storeNames(options: CompletionItem[], owner: object): void {
  nameCache = options;
  nameCacheOwner = owner;
}

// ── Files mode ──────────────────────────────────────────────────────────────

// The open seam is INJECTED rather than imported: the tree's truncated-hint
// imports this module, so importing files/files.ts (the workbench owner)
// back would tie a cycle. The app registers the same funnel the tree rows
// and file:// links ride.
let fileOpener: ((path: string) => void) | null = null;
export function setQuickFileOpener(fn: (path: string) => void): void {
  fileOpener = fn;
}

// One request in flight, named by a sequence local to the palette (the
// listDir/configSnapshot precedent: a reply whose id is not the newest one
// drops). The owner capture extends the command-names discipline: a reply
// from a dead socket's controller drops too.
let searchSeq = 0;
let searchOwner: object | null = null;
let searchTerm = "";
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

function cancelSearch(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (timeoutTimer !== null) {
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }
  // Bump the id every keystroke/close: in-flight replies fail the
  // newest-id gate and die at the callback.
  searchSeq++;
  searchOwner = null;
  searchTerm = "";
}

function patchFiles(patch: Partial<FilesPane>): void {
  const st = paletteAtom();
  if (!st || st.files == null) return;
  paletteAtom({ ...st, files: { ...st.files, ...patch } });
}

function runFilesSearch(term: string): void {
  const owner = getChat();
  if (!owner) {
    patchFiles({ loading: false, error: "not connected -- file search unavailable" });
    return;
  }
  const requestId = ++searchSeq;
  searchOwner = owner;
  searchTerm = term;
  owner.searchFiles(requestId, term, paletteAtom()?.respectIgnores);
  timeoutTimer = setTimeout(() => {
    timeoutTimer = null;
    if (requestId !== searchSeq) return; // a newer query (or a close) owns the pane now
    // A connection swap dropped the request with its socket: say nothing,
    // rather than blame a "newer daemon" that never saw the frame -- but the
    // pane must not stay frozen on "Searching..." either.
    if (searchOwner !== null && searchOwner !== getChat()) {
      patchFiles({ loading: false });
      return;
    }
    patchFiles({ loading: false, error: "the server did not answer -- file search needs a newer daemon" });
  }, SEARCH_TIMEOUT_MS);
}

/** Schedule (or cancel) the search for a fresh query. Any keystroke kills
 *  the pending debounce AND invalidates an in-flight reply. */
function scheduleFilesSearch(query: string): void {
  cancelSearch();
  if (paletteMode(query) !== "files") return;
  const st = paletteAtom();
  if (!st) return;
  const term = query.slice(FILES_PREFIX.length).trim();
  if (term === "") {
    // Reset the pane so the previous term's rows cannot pose as a bare "@"
    // answer. No request.
    paletteAtom({ ...st, files: null });
    return;
  }
  paletteAtom({ ...st, files: { matches: [], truncated: false, ignored: false, loading: true, error: null } });
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runFilesSearch(term);
  }, SEARCH_DEBOUNCE_MS);
}

/** The searchFilesResult sink (wired through app.tsx -> chat.ts). Replies
 *  stale by id, owner swap, or mode flip drop silently. */
export function onSearchFilesReply(requestId: number | undefined, result: SearchFilesResultWire): void {
  if (requestId === undefined || requestId !== searchSeq) return;
  if (timeoutTimer !== null) {
    clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }
  if (searchOwner !== null && searchOwner !== getChat()) {
    // The id is current and its timeout just disarmed, so this dropped
    // reply is the pane's last word: settle non-loading rather than
    // strand "Searching..." (the timer branch's swap-drop posture).
    patchFiles({ loading: false });
    return;
  }
  const st = paletteAtom();
  if (!st || paletteMode(st.query) !== "files") return;
  paletteAtom({
    ...st,
    files: {
      matches: rankFiles(result.matches ?? [], searchTerm),
      truncated: result.truncated === true,
      ignored: result.ignored === true,
      loading: false,
      error: result.error ?? null,
    },
  });
}

const fileBase = (m: SearchFileMatchWire): string => m.path.split(/[/\\]/).pop() ?? m.path;

/** Ordered-subsequence check: every needle is a substring of SOME haystack
 *  segment with increasing indices. Greedy earliest-match is exact here. */
function subsequenceMatch(haystack: string[], needles: string[]): boolean {
  if (needles.length === 0) return true;
  let i = 0;
  for (const seg of haystack) {
    if (seg.includes(needles[i]!)) {
      i++;
      if (i === needles.length) return true;
    }
  }
  return false;
}

/** Client ranking over the server's matches (all of which match the whole
 *  path query): basename hits stay on top. Tier 0: basename starts with the
 *  LAST query segment and the rest of the query matched the dirs above it;
 *  tier 1: basename contains a query segment; tier 2: path segments only;
 *  tier 3: nothing matched. Ties: shallower path, then lexicographic. */
export function rankFiles(matches: SearchFileMatchWire[], term: string): SearchFileMatchWire[] {
  const q = term.trim().toLowerCase().split("/").filter((s) => s !== "");
  const last = q[q.length - 1] ?? "";
  const score = (m: SearchFileMatchWire): number => {
    const segs = m.path.toLowerCase().split(/[/\\]/);
    const base = segs[segs.length - 1] ?? "";
    if (base.startsWith(last) && subsequenceMatch(segs.slice(0, -1), q.slice(0, -1))) return 0;
    if (q.some((s) => base.includes(s))) return 1;
    return subsequenceMatch(segs, q) ? 2 : 3;
  };
  const depth = (m: SearchFileMatchWire): number => m.path.split(/[/\\]/).length;
  return [...matches].sort(
    (a, b) =>
      score(a) - score(b) ||
      depth(a) - depth(b) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

function openFile(m: SearchFileMatchWire): void {
  const sep = m.root.endsWith("/") || m.root.endsWith("\\") ? "" : "/";
  const abs = m.root + sep + m.path;
  closePalette();
  fileOpener?.(abs);
}

// ── Open/close and shared key grammar ──────────────────────────────────────

export function openPalette(prefill = ""): void {
  if (paletteAtom()) return;
  const chat = getChat();
  cancelSearch();
  // Capture the pre-overlay focus for the close; body/nothing falls back to
  // the composer.
  const prev = document.activeElement as HTMLElement | null;
  restoreFocusEl = prev && prev !== document.body ? prev : null;
  document.addEventListener("focusin", steerStrayFocus);
  paletteAtom({ options: nameCache ?? [], query: prefill, index: 0, files: null, respectIgnores: loadRespectIgnores() });
  // The atom's render microtask is queued ahead of this one: the input
  // exists by the time we run. The input is uncontrolled, so a prefill
  // rides the element directly.
  queueMicrotask(() => {
    if (!paletteInputEl) return;
    paletteInputEl.value = prefill;
    paletteInputEl.focus();
  });
  if (!chat || nameCacheOwner !== chat) {
    fetchCommandNames((options, owner) => {
      storeNames(options, owner);
      const st = paletteAtom();
      if (st) paletteAtom({ ...st, options, index: 0 });
    });
  }
}

/** Files mode from a cold start or from an open commands-mode palette (the
 *  tree's truncated-hint rides this). */
export function openPaletteFiles(): void {
  const st = paletteAtom();
  if (!st) {
    openPalette(FILES_PREFIX);
    return;
  }
  cancelSearch();
  paletteAtom({ ...st, query: FILES_PREFIX, index: 0, files: null });
  queueMicrotask(() => {
    if (!paletteInputEl) return;
    paletteInputEl.value = FILES_PREFIX;
    paletteInputEl.focus();
  });
}

export function closePalette(): void {
  if (!paletteAtom()) return;
  cancelSearch();
  document.removeEventListener("focusin", steerStrayFocus); // before the focus move below
  paletteAtom(null);
  // Back to the captured element if still in the document, else the
  // composer (where the chord was normally struck).
  if (restoreFocusEl && document.contains(restoreFocusEl)) restoreFocusEl.focus();
  else chatInputEl?.focus();
  restoreFocusEl = null;
  // Refresh for the next open (a lost round keeps the previous cache).
  fetchCommandNames(storeNames);
}

export function filterPalette(st: PaletteState): CompletionItem[] {
  const q = st.query.trim().toLowerCase();
  if (q === "") return st.options;
  return st.options.filter(
    (o) => o.value.toLowerCase().includes(q) || (o.description?.toLowerCase().includes(q) ?? false),
  );
}

export function onPaletteQuery(text: string): void {
  const st = paletteAtom();
  if (st) paletteAtom({ ...st, query: text, index: 0 });
  scheduleFilesSearch(text);
}

/** Keys the palette INPUT handles (focus lives here, never on the
 *  textarea): the completion menu's arrow grammar (wrap) + Escape/Enter.
 *  Shared by both modes -- only what Enter RUNS differs. */
export function onPaletteKeydown(e: KeyboardEvent): void {
  const st = paletteAtom();
  if (!st) return;
  if (e.key === "Escape") {
    e.preventDefault();
    closePalette();
    return;
  }
  if (e.key === "Tab") {
    // The focus trap: Tab never steps onto the page behind the overlay.
    e.preventDefault();
    cyclePaletteFocus(e.shiftKey);
    return;
  }
  // Alt+I is box-level: live anywhere the overlay is up, and always
  // consumed (unconsumed, Firefox opens Page Info). Flipping in commands
  // mode or at a bare "@" just persists; the next file request rides the
  // new setting.
  if (isIgnoresChord(e)) {
    e.preventDefault();
    togglePaletteIgnores();
    return;
  }
  const filesMode = paletteMode(st.query) === "files";
  const n = filesMode ? (st.files?.matches.length ?? 0) : filterPalette(st).length;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (n === 0) return;
    const i = Math.min(st.index, n - 1);
    paletteAtom({ ...st, index: e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n });
    return;
  }
  if (e.key === "Enter") {
    // The palette input lives inside the chat form: Enter must never fall
    // through to the form's implicit submit.
    e.preventDefault();
    if (n === 0) return;
    const i = Math.min(st.index, n - 1);
    if (filesMode) openFile(st.files!.matches[i]!);
    else runCommand(filterPalette(st)[i]!.value);
  }
}

function runCommand(command: string): void {
  closePalette();
  getChat()?.sendSlashCommand(command);
}

/** Flip + persist the ignore pref; in files mode with a term, re-run the
 *  query through the same debounce + stale-drop pipeline so the pane
 *  re-answers (scheduleFilesSearch resets or no-ops elsewhere). */
export function togglePaletteIgnores(): void {
  const st = paletteAtom();
  if (!st) return;
  const next = st.respectIgnores === false; // off was on; on (or absent) goes off
  storeRespectIgnores(next);
  paletteAtom({ ...st, respectIgnores: next });
  scheduleFilesSearch(st.query);
}

const rootLabel = (root: string): string => root.split(/[/\\]/).pop() || root;

function FilesList(st: PaletteState): JsxChild {
  const pane = st.files;
  if (!pane) {
    return st.respectIgnores === false ? (
      <div className="combobox-empty">
        Type a file path -- ignores off, every folder is searched; Alt+I filters again
      </div>
    ) : (
      <div className="combobox-empty">
        Type a file path -- ignores hide noise folders; Alt+I searches everything
      </div>
    );
  }
  if (pane.loading && pane.matches.length === 0) {
    return <div className="combobox-empty" role="status">Searching...</div>;
  }
  if (pane.error !== null) {
    return <div className="combobox-empty" role="status">{pane.error}</div>;
  }
  const active = pane.matches.length > 0 ? Math.min(st.index, pane.matches.length - 1) : -1;
  return (
    <>
      {pane.matches.map((m, i) => (
        <div
          key={`${m.root}\u0000${m.path}`}
          className={`completion-item${i === active ? " active" : ""}`}
          onMousedown={(e: MouseEvent) => {
            e.preventDefault();
            openFile(m);
          }}
        >
          {fileBase(m)}
          <span className="command-item-description">{rootLabel(m.root)}/{m.path}</span>
        </div>
      ))}
      {pane.matches.length === 0 ? <div className="combobox-empty">No matching file</div> : null}
      {pane.truncated ? (
        <div className="combobox-empty">More matches exist -- keep typing to narrow.</div>
      ) : null}
      {st.respectIgnores !== false ? (
        pane.ignored ? (
          <div className="combobox-empty">ignore rules hid some matches -- type a folder name to search it</div>
        ) : (
          <div className="combobox-empty">ignores hide noise folders -- Alt+I searches everything</div>
        )
      ) : (
        <div className="combobox-empty">ignores off -- noise folders are searched too; Alt+I filters again</div>
      )}
    </>
  );
}

export function CommandPalette(): JsxChild {
  const st = paletteAtom();
  if (!st) return null;
  const filesMode = paletteMode(st.query) === "files";
  const list = filesMode ? null : filterPalette(st);
  const active = list !== null && list.length > 0 ? Math.min(st.index, list.length - 1) : -1;
  return (
    <div
      id="command-palette"
      className="command-palette"
      role="dialog"
      aria-modal="true"
      aria-labelledby="command-palette-title"
      tabindex={-1}
      ref={paletteRootRef}
    >
      <h2 id="command-palette-title" className="visually-hidden">
        Command palette
      </h2>
      <input
        id="command-palette-input"
        className="command-palette-input"
        type="text"
        autocomplete="off"
        placeholder={filesMode ? "Search file paths" : "Type a command, or @ to find files"}
        ref={paletteInputRef}
        onInput={(e: Event) => onPaletteQuery((e.currentTarget as HTMLInputElement).value)}
        onKeydown={onPaletteKeydown}
      />
      <div className="command-palette-list">
        {filesMode ? (
          FilesList(st)
        ) : (
          <>
            {list!.map((o, i) => (
              <div
                key={o.value}
                className={`completion-item${i === active ? " active" : ""}`}
                // mousedown + preventDefault: run without the blur-then-click
                // dance the completion menu already refuses.
                onMousedown={(e: MouseEvent) => {
                  e.preventDefault();
                  runCommand(o.value);
                }}
              >
                {o.display ?? o.value}
                {o.description ? (
                  <span className="command-item-description">{o.description}</span>
                ) : null}
              </div>
            ))}
            {list!.length === 0 ? <div className="combobox-empty">No matching command</div> : null}
            {/* What the next file request will ride; Alt+I is live here too. */}
            {st.respectIgnores === false ? (
              <div className="combobox-empty">
                @ file searches include every folder -- Alt+I filters again
              </div>
            ) : (
              <div className="combobox-empty">
                @ file searches hide noise folders -- Alt+I searches everything
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
