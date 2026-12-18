/// <reference lib="dom" />
// Session/log sidebar. Both lists share one row grammar:
//
//   profile · provider/model          [status] [action]
//   start date & time · (ctx used / ctx total) · (msg count)  [plug n]
//
// The connected-client count shows as the bottom-row plug pinned to the
// card's bottom-right (icon + number for 2+, icon only for 1, nothing at
// 0/unattested) -- never a text metric.
//
// No literal parens anywhere: status renders as a glyph badge (custom
// inline-SVG set in icons.tsx, tinted by currentColor, native title
// tooltip), profile as quiet muted text. Missing segments are omitted
// outright, never rendered empty; " · " (middle dot, U+00B7) is the segment
// separator between the slots the example dot-joins (the profile/model join
// dot rides only when both speak). The line-1 action pins right
// (margin-left:auto), no sep.
// The raw session id is not displayed at all: it stays the selection key,
// pin/export identifier and handler argument -- never card text.

import { formatTokenCount, SIDEBAR_MIN_WIDTH, shortId } from "../utils.ts";
import { IconChevron, IconKebab, IconPlug, IconSearch, RowStatusGlyph } from "../icons.tsx";
import { SubagentsSection, isLive } from "./subagents.tsx";
import type { JsxChild, Ref } from "@utils/jsx";
import type { SearchHitWire, TaskInfoWire } from "@extensions/websocket/protocol.ts";

export interface SessionInfo {
  id: string;
  profile?: string;
  /** Explicit session name; absent/null means the display name is the profile. */
  title?: string | null;
  model?: string;
  createdAt: number;
  lastActivityAt: number;
  /** Live websocket clients on this session (registry metadata via the list
   *  payload). Shown as the card's bottom-right plug, never as text. */
  connectedClients: number;
  /** A pending question is blocking this session (registry metadata via the
   *  list payload). Wins the status slot: the card badges awaiting_question
   *  instead of working/idle while a human answer is outstanding. */
  questionPending?: boolean;
  /** Sidebar row slots: the conversation record count (same rule as the cold
   *  rows' messageCount: user input and model responses only -- tool traffic
   *  and bookkeeping never count) and the last token_usage snapshot. */
  messageCount?: number;
  ctxUsed?: number;
  ctxTotal?: number;
  /** Absolute JSONL log path on the server; omitted when the server could
   *  not compute it (the menu then hides "Copy log file path"). */
  logPath?: string;
  /** Server-persisted pin flag; the sidebar's pin marks hydrate from it. */
  pinned?: boolean;
  /** Sidecar subagent board for this manager row (the SESSIONS payload's
   *  additive field; the wire grammar lives in agent-sessions/wire-messages). */
  subagents?: TaskInfoWire[];
}

export interface LogInfo {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  messageCount: number;
  /** Derived index state (idle/awaiting_question/interrupted/parked);
   *  absent when the log has no reconciled row yet. */
  state?: string;
  /** Index-attested model/profile + ctx; absent on legacy logs (segments omitted). */
  model?: string;
  profile?: string;
  /** Heuristic title derived from the log's first user messages (see
   *  deriveTitleFromMessages); absent until the index has a derived title.
   *  Renders on its own middle line -- never in the profile slot. */
  title?: string;
  ctxUsed?: number;
  ctxTotal?: number;
  /** Absolute JSONL log path on the server; omitted when the server could
   *  not compute it (the menu then hides "Copy log file path"). */
  logPath?: string;
  /** Server-persisted pin flag; the sidebar's pin marks hydrate from it. */
  pinned?: boolean;
  /**
   * Durable subagent lineage the restart sidecar attests for this cold
   * manager (LOGS_LISTED's additive nested field, taskLineageWire grammar:
   * recorded outcomes or "interrupted", frozen clocks, `durable: true`).
   * Absent when there is no lineage -- the section then renders nowhere,
   * exactly as before. Rows open through the cold log-view machinery.
   */
  subagents?: TaskInfoWire[];
}

export interface ContextMenuItem {
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

/** Sidebar full-text search panel state (see the search button in the header).
 *  `results` is null until the first search settles; an empty array means the
 *  last query matched nothing. `live` hits open via switchSession, cold ones
 *  via viewLog (the app picks the verb). */
export interface SearchState {
  open: boolean;
  query: string;
  /** A search request is in flight (the debounce or the server scan). */
  pending: boolean;
  results: SearchHitWire[] | null;
}

/** Local sidebar line-3 stamp: "MM-DD HH:MM" while the timestamp's year is
 *  the current one, "YYYY-MM-DD HH:MM" otherwise. The comparison is against
 *  the render-time clock (no cache), so a Dec-31/Jan-1 flip needs no special
 *  casing: the same timestamp simply grows its year back on the first render
 *  after the flip. Display only -- nothing sorts or filters on this string. */
export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => n.toString().padStart(2, "0");
  const rest = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear() ? rest : `${d.getFullYear()}-${rest}`;
}

interface SidebarProps {
  sessions: SessionInfo[];
  activeSessionId: string | null;
  workingMap: Map<string, boolean>;
  /** Per-session spinner-retire truth (chat.ts sessionContentMap): a row's
   *  Stop spinner dies with that session's first content frame. Content
   *  frames are active-session-only on the wire, so a background row's
   *  spinner rides until its own frames arrive or working:false lands. */
  contentMap: Map<string, boolean>;
  logs: LogInfo[];
  activeLogId: string | null;
  /** Server-pinned row ids (pin-store.ts, hydrated from the list payload
   *  flags; see app.tsx). Pinned rows sort above unpinned ones within their
   *  own section, relative order kept. */
  pinnedIds: Set<string>;
  sidebarWidth: number;
  sidebarMax: number;
  /** Whole-panel visibility (the chat-header disclosure; see
   *  layout-chrome.ts sidebarCollapsedAtom). ONE preference, two shapes:
   *  collapsed adds .sidebar-hidden (desktop drops the panel out of the
   *  flex row); shown adds .open (the mobile drawer's shipped open hook,
   *  inert on desktop). */
  sidebarCollapsed: boolean;
  /** Recent Logs section state (see layout-chrome.ts logsPanel). `logsCollapsed` hides
   *  the list and drops the titlebar's drag-handle semantics entirely -- a
   *  collapsed section has no height to drag. Height clamps ride as props so
   *  the aria limits and the seam's clamp stay one source. */
  logsCollapsed: boolean;
  logsHeight: number;
  logsMin: number;
  logsMax: number;
  /** Server-global subagent task feed; the section nested under each session
   *  card filters it to its own manager (null-parent tasks match no row and
   *  never render -- same scoping rule the retired strip enforced). */
  tasks: TaskInfoWire[];
  /** Manager session ids carrying catch-up dots (chat.ts's catchupAtom):
   *  subagent activity that arrived while the session's pane and deck were
   *  not on screen. Live cards only -- a dot marks task activity, and the
   *  task feed is live-session traffic. */
  catchupIds: ReadonlySet<string>;
  /** Subagents-section collapse, keyed by session id (each card folds on
   *  its own; see layout-chrome.ts). */
  subagentsCollapsed: ReadonlySet<string>;
  /** Wall clock for the rows' elapsed clocks (app ticks it once per second
   *  while any task is live; finished rows freeze on their own). */
  now: number;
  onCreate: () => void;
  onSwitch: (sessionId: string) => void;
  onCancel: (sessionId: string) => void;
  onViewLog: (logId: string) => void;
  /** Open a task row in the main view: the app routes by row kind (see
   *  openTargetFor) -- live rows attach their worker session
   *  (chat.switchSession), settled and durable restart-survivor rows ride
   *  the cold log-view machinery (chat.viewLog). */
  onOpenTask: (taskId: string, task: TaskInfoWire) => void;
  /** A task row's context menu (right-click + kebab + keyboard twins; the
   *  app builds the honest task action set on the shared ContextMenu
   *  machinery -- same open/positioning/focus path as the session/log rows). */
  onTaskMenu: (e: MouseEvent | KeyboardEvent, task: TaskInfoWire, rowEl: HTMLElement) => void;
  onToggleSubagents: (sid: string) => void;
  onSessionMenu: (e: MouseEvent | KeyboardEvent, session: SessionInfo, rowEl: HTMLElement) => void;
  onLogMenu: (e: MouseEvent | KeyboardEvent, logId: string, rowEl: HTMLElement) => void;
  /** Search panel state + handlers (header magnifier toggles `open`). */
  search: SearchState;
  searchInputRef: Ref;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onSearchQuery: (text: string) => void;
  onSearchKeydown: (e: KeyboardEvent) => void;
  /** Activate a hit: live → switchSession, cold → viewLog (app decides). */
  onActivateHit: (hit: SearchHitWire) => void;
  onResizeStart: (e: PointerEvent) => void;
  onResizeMove: (e: PointerEvent) => void;
  onResizeEnd: (e: PointerEvent) => void;
  onResizeKey: (e: KeyboardEvent) => void;
  onResizeReset: (e: MouseEvent) => void;
  /** The chevron at the right of the Recent Logs titlebar. */
  onToggleLogs: () => void;
  /** The #log-list scroll edge: the app watches it for the BOTTOM (the list
   *  is DESCENDING, so older history lives below the fold) and pages
   *  loadOlderLogs from there. The geometry test is the pure
   *  logsListNearBottom seam below; the handler just wires it. */
  onLogsScroll?: (e: Event) => void;
  /** The same five gestures for the Recent Logs section, bound to its
   *  titlebar (drag anywhere on it but the collapse button; double-click
   *  resets the height; arrows resize it while it has keyboard focus). */
  onLogsResizeStart: (e: PointerEvent) => void;
  onLogsResizeMove: (e: PointerEvent) => void;
  onLogsResizeEnd: (e: PointerEvent) => void;
  onLogsResizeKey: (e: KeyboardEvent) => void;
  onLogsResizeReset: (e: MouseEvent) => void;
}

interface SidebarRowProps {
  /** Slab styling: "session-item" (live) or "log-item" (cold). */
  kindClass: string;
  /** Session/log id, echoed as data-sid so search activation can find the
   * row to scroll (see scrollHitIntoView). */
  sid: string;
  active: boolean;
  /** The card's subagents section hangs off it (deck.html option 2; what
   * the class paints lives in .session-item.joined in styles.css).
   * Caller-owned -- only the active manager whose board is non-empty
   * qualifies. */
  joined?: boolean;
  model?: string | null;
  /** Line-1 profile tag, dot-joined ahead of the model; omitted when absent.
   *  (Title no longer rides here: it got its own middle line.) */
  profile?: string | null;
  /** Middle line: the session title (derived or renamed), full value on the
   *  native title attribute since the line ellipsizes. Omitted outright when
   *  absent (the row stays two lines). */
  title?: string | null;
  /** Line-1 status badge: raw state token (working/idle/awaiting_question/
   *  interrupted/parked). Renders as a glyph badge (see styles .row-glyph)
   *  with the human label as native title; unknown tokens fall back to text.
   *  null/empty omits the segment. */
  status?: string | null;
  /** Optional color modifier for the status slot (cold-log derived states). */
  statusClass?: string;
  ctxUsed?: number;
  ctxTotal?: number;
  messageCount?: number;
  /** Live rows only; absent on cold logs (structurally 0 clients). Renders
   *  as the bottom-row plug icon, never a text metric (see styles
   *  .row-clients): aria-hidden decoration, the tooltip carries the figure. */
  connectedClients?: number;
  createdAt: number;
  /** Server pin flag: leads line-1 with a small badge (see styles .row-pin). */
  pinned?: boolean;
  /** The catch-up dot: subagent activity arrived while this session's pane
   *  and deck were off screen (chat.ts's catchupAtom). Renders as a corner
   *  dot on the card; the click that attaches clears it (the act of
   *  attaching IS the look). Absent/false renders nothing. */
  catchup?: boolean;
  /** Line-1 trailing action node (Stop / Resume); null omits the slot. */
  action?: JsxChild;
  onSelect: () => void;
  /** Right-click AND its keyboard twins (Menu key / Shift+F10, and the
   *  keyboard-fired contextmenu event). rowEl is the row element: the app
   *  anchors keyboard-opened menus on it and restores focus there on close. */
  onContextMenu?: (e: MouseEvent | KeyboardEvent, rowEl: HTMLElement) => void;
}

function rowClass(kindClass: string, active: boolean, joined?: boolean, catchup?: boolean): string {
  return `${kindClass}${active ? " active" : ""}${joined ? " joined" : ""}${catchup ? " catchup" : ""}`;
}

/** Status tokens with a custom glyph (see .row-glyph-* in styles.css); the
 *  value is the badge's native title. Unlisted tokens render as text. */
const STATUS_GLYPHS: Record<string, string> = {
  working: "Working",
  idle: "Idle",
  awaiting_question: "Awaiting question",
  interrupted: "Interrupted",
  parked: "Parked",
};

/** Stable partition: pinned rows lead their section, everything else keeps
 *  the incoming order (sort is stable, so both halves stay untouched). */
export function sortPinned<T extends { id: string }>(rows: T[], pinned: Set<string>): T[] {
  return [...rows].sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
}

/** Section label for RECENT LOGS day grouping: "Today" and
 *  "Yesterday" for the LOCAL calendar day (not a rolling 24h -- 23:50 and
 *  00:10 are different days), otherwise the ISO-style YYYY-MM-DD so a stale
 *  run reads unambiguously. `now` is the caller's wall clock (the sidebar's
 *  ticking `now` prop), keeping the function pure and TZ-honest. */
export function daySectionLabel(ts: number, now: number): string {
  const d = new Date(ts);
  const n = new Date(now);
  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, n)) return "Today";
  if (sameDay(d, new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1))) return "Yesterday";
  const p = (x: number): string => x.toString().padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The pinned group's label. Pinned rows stay FIRST (sortPinned's untouched
 *  order), grouped as one section of their own -- they ride THROUGH the day
 *  grouping, they are never sorted into it. */
export const PINNED_LOGS_LABEL = "Pinned";

export interface LogSection {
  label: string;
  logs: LogInfo[];
}

/** Split the (pinned-first sorted) Recent Logs list into labelled sections:
 *  the pinned block under PINNED_LOGS_LABEL, then day runs under
 *  daySectionLabel. Runs are CONSECUTIVE: the list's order is never
 *  re-decided here, so an out-of-order timestamp (a pinned demotion, a
 *  server quirk) simply re-opens its day's label lower down -- the label
 *  always states what the rows under it show. */
export function logSections(logs: LogInfo[], pinnedIds: Set<string>, now: number): LogSection[] {
  const out: LogSection[] = [];
  for (const log of sortPinned(logs, pinnedIds)) {
    const label = pinnedIds.has(log.id) ? PINNED_LOGS_LABEL : daySectionLabel(log.createdAt, now);
    const last = out[out.length - 1];
    if (last !== undefined && last.label === label) last.logs.push(log);
    else out.push({ label, logs: [log] });
  }
  return out;
}

/** What the RECENT LOGS header quotes as the first date of what follows:
 *  the day label of the FIRST rendered row (the pinned block's first row
 *  when there is one). Empty list -- or a collapsed panel showing nothing
 *  -- says nothing. */
export function logsHeaderDate(logs: LogInfo[], pinnedIds: Set<string>, now: number): string | null {
  const first = sortPinned(logs, pinnedIds)[0];
  return first ? daySectionLabel(first.createdAt, now) : null;
}

/** Trigger band for the RECENT LOGS older-page request (the transcript
 *  pane's TOP_TRIGGER_PX mirrored on the list's BOTTOM -- the cold list is
 *  DESCENDING, so its "older" is the bottom edge). A list that does not
 *  overflow its box never triggers: there is nothing below the fold. */
export const LOGS_BOTTOM_TRIGGER_PX = 150;

/** Pure geometry: is this scrollable element within LOGS_BOTTOM_TRIGGER_PX
 *  of its bottom? Layout-free like clampMenuAnchor: it reads the scroll
 *  metrics directly, so every direction stays testable without layout. */
export function logsListNearBottom(el: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): boolean {
  if (el.scrollHeight <= el.clientHeight) return false;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - LOGS_BOTTOM_TRIGGER_PX;
}

/**
 * Scroll the sidebar row a search hit names into view (owner QoL
 * 2026-11-05): the click activates elsewhere, and the row can sit below the
 * fold of the list the search panel just re-mounted (opening search drops
 * the lists, so their scroll position is gone). Scoped to the list the hit
 * declares (live -> #session-list, cold -> #log-list), so an id present on
 * both sides scrolls the one the click opens. Missing row is a silent
 * no-op -- a session can end between the search and the click. "nearest"
 * keeps the scroll minimal: a visible row never moves. Returns the row it
 * revealed (null for the missing case) so the caller can hand it focus -- the
 * search hit that was just clicked unmounted with the panel.
 */
export function scrollHitIntoView(
  root: Document | Element,
  live: boolean,
  sid: string,
): HTMLElement | null {
  const el = root.querySelector(`#${live ? "session" : "log"}-list [data-sid="${sid}"]`);
  el?.scrollIntoView({ block: "nearest" });
  return (el as unknown as HTMLElement | null) ?? null;
}

/** One sidebar row in the shared grammar; the callers decide which slots exist. */
export function SidebarRow(p: SidebarRowProps) {
  const line1: JsxChild[] = [];
  if (p.pinned) line1.push(<span className="row-pin" title="Pinned">📌</span>);
  // Profile leads, dot-joined to the model; the sep rides only when both
  // halves exist (both-missing omits). The title is NOT here: it rides its
  // own middle line between this row and the metrics row.
  if (p.profile) line1.push(<span className="row-profile">{p.profile}</span>);
  if (p.profile && p.model) line1.push(<span className="row-sep">·</span>);
  if (p.model) line1.push(<span className="row-model">{p.model}</span>);
  if (p.status) {
    // Glyph badge when the token has a glyph, plain text when it doesn't;
    // the human label always rides as the native title (plug idiom).
    const hasGlyph = Object.hasOwn(STATUS_GLYPHS, p.status);
    const label = hasGlyph ? STATUS_GLYPHS[p.status] : p.status.replace(/_/g, " ");
    line1.push(
      <span
        className={p.statusClass ? `row-status ${p.statusClass}` : "row-status"}
        title={label}
        aria-hidden="true"
      >
        {hasGlyph ? <RowStatusGlyph status={p.status!} /> : label}
      </span>,
    );
  }
  if (p.action) line1.push(<span className="row-action row-action-right">{p.action}</span>);

  // Bottom row: date · ctx · msgs. The date always leads, so every metric
  // that rides gets a sep; unattested slots are omitted outright (legacy
  // logs: date · msgs). The live plug trails at the card's bottom-right
  // (row-action-right idiom, margin-left:auto): the inline plug glyph
  // (icons.tsx IconPlug) inside the decorated span (see .row-clients).
  // Rules: 0/unattested renders nothing; 1 is icon-only; 2+ rides the
  // number; the native title is the tooltip.
  const line3: JsxChild[] = [<span className="row-date">{formatDateTime(p.createdAt)}</span>];
  const ctx =
    p.ctxUsed != null
      ? `${formatTokenCount(p.ctxUsed)}${p.ctxTotal != null && Number.isFinite(p.ctxTotal) ? `/${formatTokenCount(p.ctxTotal)}` : ""}`
      : null;
  const msgs =
    p.messageCount != null && p.messageCount > 0
      ? `${p.messageCount} msg${p.messageCount > 1 ? "s" : ""}`
      : null;
  for (const part of [ctx, msgs]) {
    if (!part) continue;
    line3.push(<span className="row-sep">·</span>, <span className="row-metric">{part}</span>);
  }
  const clients = p.connectedClients ?? 0;
  if (clients > 0) {
    line3.push(
      <span
        className="row-clients"
        title={`${clients} client${clients === 1 ? "" : "s"} connected`}
        aria-hidden="true"
      >
        <IconPlug />
        {clients > 1 ? <span className="row-clients-count">{clients}</span> : null}
      </span>,
    );
  }
  // Visible twin of the right-click (owner: the affordance must be SEEABLE),
  // inline at the end of the metrics line -- trailing the client plug, never
  // its own row. Revealed on row hover/focus; belongs to the row, not the
  // selection (the click stops with the button). Anchor = the click point;
  // focus-return lands on the row.
  if (p.onContextMenu) {
    // Callback-ref handle to the mounted button (house escape hatch): the
    // click resolves the owning row from the DOM parent, not the event.
    let menuBtn: HTMLElement | null = null;
    line3.push(
      <button
        className="row-menu-btn"
        type="button"
        aria-label={p.kindClass === "log-item" ? "Log actions" : "Session actions"}
        title={p.kindClass === "log-item" ? "Log actions" : "Session actions"}
        ref={(el) => {
          if (el) menuBtn = el as unknown as HTMLElement;
        }}
        onClick={(e: MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          const row = (menuBtn?.parentElement?.parentElement ?? null) as HTMLElement | null;
          if (row) p.onContextMenu?.(e, row);
        }}
      >
        <IconKebab />
      </button>,
    );
  }

  return (
    <div
      className={rowClass(p.kindClass, p.active, p.joined, p.catchup)}
      data-sid={p.sid}
      // Focusable list item (audit 1.2): the div carried click/contextmenu
      // listeners but no semantics, so rows were invisible to keyboards and
      // assistive tech. Enter/Space activate exactly what a left-click does;
      // the Menu key / Shift+F10 open exactly what a right-click opens.
      role="listitem"
      tabindex="0"
      // "Which row is on screen" rode only the accent border; a reader needs
      // it stated (aria-current on the active row of a role=list).
      aria-current={p.active ? "true" : undefined}
      onClick={p.onSelect}
      onKeydown={(e: KeyboardEvent) => {
        // Direct presses on the row itself only; keys landing on its own
        // buttons (Stop/Resume) belong to those buttons.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault(); // Space must not page-scroll while the row has focus
          p.onSelect();
        } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
          e.preventDefault();
          p.onContextMenu?.(e, e.currentTarget as HTMLElement);
        }
      }}
      onContextMenu={(e: MouseEvent) => {
        e.preventDefault();
        p.onContextMenu?.(e, e.currentTarget as HTMLElement);
      }}
    >
      {/* The catch-up dot: subagent activity that arrived while this
          session's pane and deck were off screen. Color alone would say
          nothing to a reader, so it carries the deck-badge weight: native
          title + aria-label (role=img), the question pill's own grammar.
          Absolutely placed in the card's corner (see .row-catchup): never
          inside a flex line, so it shifts no slot when it appears. */}
      {p.catchup ? (
        <span
          className="row-catchup"
          role="img"
          title="New subagent activity"
          aria-label="New subagent activity"
        />
      ) : null}
      <div className="row-l1">{line1}</div>
      {/* Middle line: the title, ellipsized with the full value on the
          native title; omitted outright when absent (two-line row). */}
      {p.title ? (
        <div className="row-l2" title={p.title}>
          {p.title}
        </div>
      ) : null}
      <div className="row-l3">{line3}</div>
    </div>
  );
}

/** Split `text` on every case-insensitive occurrence of `needle` and wrap
 *  each in <mark>. Whitespace inside a snippet is already collapsed to
 *  single spaces server-side (see makeSnippet in handlers-logs.ts). */
function highlightMatches(text: string, needle: string): JsxChild[] {
  if (!needle) return [text];
  const lower = text.toLowerCase();
  const out: JsxChild[] = [];
  let i = 0;
  while (i < text.length) {
    const idx = lower.indexOf(needle, i);
    if (idx < 0) {
      out.push(text.slice(i));
      break;
    }
    if (idx > i) out.push(text.slice(i, idx));
    out.push(<mark className="search-mark">{text.slice(idx, idx + needle.length)}</mark>);
    i = idx + needle.length;
  }
  return out;
}

/** One search-result row. The grammar mirrors SidebarRow (profile/model dot
 *  join, date + match-count metrics), with the excerpt snippets trailing. */
function SearchHitRow(p: { hit: SearchHitWire; query: string; onActivate: () => void }) {
  const { hit } = p;
  const line1: JsxChild[] = [];
  const name = hit.profile || shortId(hit.logId);
  line1.push(<span className="row-profile">{name}</span>);
  if (hit.model) line1.push(<span className="row-sep">·</span>, <span className="row-model">{hit.model}</span>);
  // live/cold rides a quiet glyph-adjacent tag; a click NEVER attaches:
  // live opens a read-only peek with an explicit Take over, cold observes
  // the log. The tag's title states that honestly for both.
  line1.push(
    <span className={`search-scope${hit.live ? " search-scope-live" : ""}`} title={hit.live ? "Live session -- opens read-only (Take over to write)" : "Archived log -- opens read-only"}>
      {hit.live ? "live" : "log"}
    </span>,
  );
  // Attested subagent hits (the log Recent Logs hides) say so, with
  // the delegation task as the handle. Absent on interactive hits -- the
  // row renders exactly as before.
  if (hit.subagentOf) {
    line1.push(
      <span className="search-subagent" title={hit.subagentOf}>subagent of {hit.subagentOf}</span>,
    );
  }

  const line3: JsxChild[] = [
    <span className="row-date">{formatDateTime(hit.lastActivityAt)}</span>,
    <span className="row-sep">·</span>,
    <span className="row-metric">
      {hit.matchCount} match{hit.matchCount === 1 ? "" : "es"}
    </span>,
  ];

  return (
    <div className="search-hit" onClick={p.onActivate} tabindex="0"
      onKeydown={(e: KeyboardEvent) => { if (e.key === "Enter") p.onActivate(); }}
    >
      <div className="row-l1">{line1}</div>
      <div className="row-l3">{line3}</div>
      {hit.snippets.map((s, i) => (
        <div key={i} className="search-snippet">{highlightMatches(s, p.query)}</div>
      ))}
    </div>
  );
}

/** Search panel: a filter-style input above a scrollable result list. Empty
 *  query is a client-side idle prompt (never sent to the server). */
function SearchPanel(p: {
  search: SearchState;
  inputRef: Ref;
  onQuery: (text: string) => void;
  onKeydown: (e: KeyboardEvent) => void;
  onClose: () => void;
  onActivate: (hit: SearchHitWire) => void;
}) {
  const { search } = p;
  let body: JsxChild;
  if (search.pending) {
    body = <div className="search-status">Searching…</div>;
  } else if (search.results === null) {
    body = <div className="search-status">Type to search all session logs.</div>;
  } else if (search.results.length === 0) {
    body = <div className="search-status">No logs match{search.query ? ` "${search.query}"` : ""}.</div>;
  } else {
    body = search.results.map((hit) => (
      <SearchHitRow key={hit.logId} hit={hit} query={search.query} onActivate={() => p.onActivate(hit)} />
    ));
  }
  return (
    <div id="search-panel" className="search-panel">
      <div id="search-bar" className="search-bar">
        <IconSearch size={14} className="search-bar-glyph" />
        <input
          id="search-input"
          className="search-input"
          data-bwignore="true"
          data-1p-ignore="true"
          data-lpignore="true"
          type="text"
          placeholder="Search logs…"
          autocomplete="off"
          spellcheck="false"
          ref={p.inputRef}
          onInput={(e: Event) => p.onQuery((e.currentTarget as HTMLInputElement).value)}
          onKeydown={p.onKeydown}
        />
        <button id="search-clear" className="search-clear" type="button" title="Close search (Esc)" aria-label="Close search" onClick={p.onClose}>✕</button>
      </div>
      <div id="search-results" className="search-results">{body}</div>
    </div>
  );
}

/** The live manager card's board: task-feed rows merged with the SESSIONS
 *  snapshot, deduped by taskId, feed copy winning. */
function subagentBoard(owned: TaskInfoWire[], snapshot?: TaskInfoWire[]): TaskInfoWire[] {
  if (snapshot === undefined || snapshot.length === 0) return owned;
  const byTask = new Map<string, TaskInfoWire>();
  for (const t of snapshot) byTask.set(t.taskId, t);
  for (const t of owned) byTask.set(t.taskId, t);
  return [...byTask.values()];
}

export function Sidebar(p: SidebarProps) {
  // The visibility class is never absent: shown rides .open (the drawer
  // hook), collapsed rides .sidebar-hidden (out of the flex row). Joined
  // with the logs-section class the same way the fence chip composes.
  const classes = [
    p.logsCollapsed ? "logs-collapsed" : "",
    p.sidebarCollapsed ? "sidebar-hidden" : "open",
  ]
    .filter(Boolean)
    .join(" ");
  // The header's first date of what follows, computed once per render.
  const headerDate = logsHeaderDate(p.logs, p.pinnedIds, p.now);
  // The subagent rows' selected key: the PANE's subject. A log view names
  // the screen while one is open (a cold row, a settled/durable subagent
  // transcript -- worker logs ride their worker sid); otherwise the attached
  // session does. Keying only activeSessionId left an observed cold subagent
  // row unmarked -- same selected treatment live and cold.
  const viewedSubjectId = p.activeLogId ?? p.activeSessionId;
  return (
    <aside id="sidebar" className={classes}>
      <div className="sidebar-header">
        <h2>Sessions</h2>
        <div className="sidebar-header-actions">
          <button
            id="search-btn"
            className={p.search.open ? "icon-btn search-btn active" : "icon-btn search-btn"}
            type="button"
            title={p.search.open ? "Close search" : "Search logs"}
            aria-label={p.search.open ? "Close search" : "Search all session logs"}
            aria-pressed={p.search.open}
            onClick={() => (p.search.open ? p.onCloseSearch() : p.onOpenSearch())}
          >
            <IconSearch />
          </button>
          <button id="new-session-btn" className="icon-btn new-session-btn" title="New session" onClick={p.onCreate}>+</button>
        </div>
      </div>

      {p.search.open ? (
        <SearchPanel
          search={p.search}
          inputRef={p.searchInputRef}
          onQuery={p.onSearchQuery}
          onKeydown={p.onSearchKeydown}
          onClose={p.onCloseSearch}
          onActivate={p.onActivateHit}
        />
      ) : (
        <>
      <div id="session-list" role={p.sessions.length > 0 ? "list" : undefined}>
        {sortPinned(p.sessions, p.pinnedIds).flatMap((s) => {
          const isWorking = p.workingMap.get(s.id) ?? false;
          const board = subagentBoard(
            p.tasks.filter((t) => t.sessionId === s.id),
            s.subagents,
          );
          // A board of exactly one SETTLED row is a partial truth, not a
          // deck -- but only when the session is UNATTESTED: a cold boot
          // that reconnects straight onto a worker pane upserts one row and
          // nothing else, and the manager may have more the client never
          // saw. A session whose SESSIONS row carries the `subagents` stamp
          // IS attested (the server's durable + this-lifetime board), so
          // its one settled row is corroborated and renders. Two rows or any
          // live task earn the section regardless.
          const attested = (s.subagents?.length ?? 0) > 0;
          const showBoard = board.length > 1 || board.some(isLive) || attested;
          // The deck join (deck.html option 2): the card and its section
          // read as one shape when THIS is the active manager -- or when the
          // pane holds one of its workers (a selected subagent keeps the
          // manager's borders up, owner ask 2026-12-07) -- and it actually
          // has a board to hang. Same predicate the section's own render
          // condition reads, so the two can never disagree.
          const workerOnScreen = board.some(
            (t) => t.agentSessionId !== undefined && t.agentSessionId === viewedSubjectId,
          );
          const joined = (s.id === p.activeSessionId || workerOnScreen) && showBoard;
          return [
            <SidebarRow
              key={s.id}
              kindClass="session-item"
              sid={s.id}
              active={s.id === p.activeSessionId}
              joined={joined}
              pinned={p.pinnedIds.has(s.id)}
              model={s.model}
              profile={s.profile}
              title={s.title}
              // Idle omits the badge outright (the cold-log rule, now shared):
              // the resting state is the default. Working omits it too: the
              // Stop button's spinner is the busy tell; only a pending question speaks in this slot.
              status={s.questionPending ? "awaiting_question" : null}
              statusClass={s.questionPending ? "log-state-awaiting_question" : undefined}
              ctxUsed={s.ctxUsed}
              ctxTotal={s.ctxTotal}
              messageCount={s.messageCount}
              connectedClients={s.connectedClients}
              createdAt={s.createdAt}
              // The catch-up dot: live cards only (the task feed is
              // live-session traffic; cold lineage rows never carry one).
              catchup={p.catchupIds.has(s.id)}
              action={
                isWorking ? (
                  // The composer idiom: the spinner rides the Stop button
                  // itself (.spinner is currentColor-tracked, so it survives
                  // the hover flip), not the status badge.
                  <button
                    className="session-cancel-btn"
                    title="Stop"
                    onClick={(e: MouseEvent) => {
                      e.stopPropagation();
                      p.onCancel(s.id);
                    }}
                  >
                    {p.contentMap.get(s.id) ? null : <span className="spinner"></span>}
                    Stop
                  </button>
                ) : null
              }
              onSelect={() => p.onSwitch(s.id)}
              onContextMenu={(e, rowEl) => p.onSessionMenu(e, s, rowEl)}
            />,
            // The collapsible Subagents section nests directly under the
            // manager card: task-feed rows plus the SESSIONS row's sidecar
            // snapshot (boards that predate this lifetime).
            showBoard ? (
              <SubagentsSection
                key={`${s.id}:subagents`}
                sid={s.id}
                tasks={board}
                now={p.now}
                collapsed={p.subagentsCollapsed.has(s.id)}
                hung={joined}
                viewedSessionId={viewedSubjectId}
                onToggle={() => p.onToggleSubagents(s.id)}
                onOpenTask={p.onOpenTask}
                onTaskMenu={p.onTaskMenu}
              />
            ) : null,
          ];
        })}
      </div>

      {/* Secondary header: the Recent Logs title, its collapse chevron, and
          the vertical drag handle for the list below. The seam logic lives in
          layout-chrome.ts; the titlebar is a focusable separator so the keyboard gets
          the same respect #sidebar-resize has (arrows resize, Home/End clamp).
          While collapsed there is no height to drag, so the handle semantics
          (role, tabindex, row-resize cursor) drop out entirely and the header
          is just a header again. */}
      <div
        className={
          p.logsCollapsed
            ? "sidebar-header sidebar-header-secondary"
            : "sidebar-header sidebar-header-secondary sidebar-header-resize"
        }
        role={p.logsCollapsed ? undefined : "separator"}
        aria-orientation={p.logsCollapsed ? undefined : "horizontal"}
        aria-label={p.logsCollapsed ? undefined : "Resize Recent Logs height"}
        aria-valuenow={p.logsCollapsed ? undefined : p.logsHeight}
        aria-valuemin={p.logsCollapsed ? undefined : p.logsMin}
        aria-valuemax={p.logsCollapsed ? undefined : p.logsMax}
        tabindex={p.logsCollapsed ? undefined : "0"}
        onPointerdown={p.onLogsResizeStart}
        onPointermove={p.onLogsResizeMove}
        onPointerup={p.onLogsResizeEnd}
        onPointercancel={p.onLogsResizeEnd}
        onKeydown={p.onLogsResizeKey}
        onDblclick={p.onLogsResizeReset}
      >
        <h2>
          Recent Logs
          {/* The first date of what follows: the list can run
              hundreds of rows deep, and the header names the day the top of
              it belongs to. Quiet chrome, not a second title. A COLLAPSED
              section shows nothing following, so it dates nothing. */}
          {!p.logsCollapsed && headerDate !== null ? (
            <span className="logs-header-date">{headerDate}</span>
          ) : null}
        </h2>
        {/* Chevron: down while expanded (click folds the list up), up while
            collapsed (click opens it back down). The button swallows its own
            pointerdown and dblclick, so a press on it is never a drag and a
            double-click on it is never a height reset. */}
        <button
          id="logs-toggle"
          className="icon-btn logs-toggle"
          type="button"
          aria-expanded={p.logsCollapsed ? "false" : "true"}
          aria-controls="log-list"
          aria-label={p.logsCollapsed ? "Expand recent logs" : "Collapse recent logs"}
          title={p.logsCollapsed ? "Expand recent logs" : "Collapse recent logs"}
          onClick={p.onToggleLogs}
          onPointerdown={(e: MouseEvent) => e.stopPropagation()}
          onDblclick={(e: MouseEvent) => e.stopPropagation()}
        >
          {/* The flip rides a rotation class on the chevron svg: -up turns
              the down-chevron 180 degrees. */}
          <IconChevron
            className={p.logsCollapsed ? "logs-toggle-glyph logs-toggle-glyph-up" : "logs-toggle-glyph"}
          />
        </button>
      </div>
      <div id="log-list" role={p.logs.length > 0 ? "list" : undefined} onScroll={p.onLogsScroll}>
        {p.logs.length === 0 ? (
          <div
            className="log-empty"
            style={{ padding: "10px", "font-size": "0.875rem", color: "var(--text-muted)", "text-align": "center" }}
          >
            No recent logs
          </div>
        ) : (
          // Day sections: the flat 200-row list got light date labels -- "Today", "Yesterday", then YYYY-MM-DD -- with the
          // pinned block grouped as its own section ABOVE them (the existing
          // pinned-first order rides through unchanged; see logSections).
          // The labels are presentation-role: they restate what every row's
          // own line-3 date already says, so the list's items stay the rows.
          logSections(p.logs, p.pinnedIds, p.now).flatMap((section, si) => [
            <div key={`log-section-${si}`} className="log-section-label" role="presentation">
              {section.label}
            </div>,
            ...section.logs.flatMap((log) => [
            <SidebarRow
              key={log.id}
              kindClass="log-item"
              sid={log.id}
              active={log.id === p.activeLogId}
              // The deck join (owner ruling 2026-12-08): a SELECTED Recent
              // Logs row reads as ONE continuous highlight with its board, so
              // it joins the section below. Cold rows carry no lineage, so the
              // selection alone is the warrant. The border give-way is paint
              // (.log-item.active.joined), not this hook.
              joined={log.id === p.activeLogId && (log.subagents?.length ?? 0) > 0}
              pinned={p.pinnedIds.has(log.id)}
              model={log.model}
              profile={log.profile}
              title={log.title}
              // Derived index state badges the row (idle stays unbadged).
              status={log.state && log.state !== "idle" ? log.state : null}
              statusClass={log.state ? `log-state-${log.state}` : undefined}
              ctxUsed={log.ctxUsed}
              ctxTotal={log.ctxTotal}
              messageCount={log.messageCount}
              createdAt={log.createdAt}
              onSelect={() => p.onViewLog(log.id)}
              onContextMenu={(e, rowEl) => p.onLogMenu(e, log.id, rowEl)}
            />,
            // The same nested Subagents section the live cards get, riding
            // the cold row's sidecar-attested lineage (rows carry
            // durable:true; opening one reads the worker's durable log
            // through the cold log-view machinery). No lineage -- and the
            // section renders nowhere, as before.
            log.subagents && log.subagents.length > 0 ? (
              <SubagentsSection
                key={`${log.id}:subagents`}
                sid={log.id}
                tasks={log.subagents}
                now={p.now}
                collapsed={p.subagentsCollapsed.has(log.id)}
                // Selected row => green hang (the deck only renders under a
                // row that has one, so the row's join predicate is already
                // met here; see .subagents-section.hung.hung-green).
                hung={log.id === p.activeLogId ? "green" : false}
                viewedSessionId={viewedSubjectId}
                onToggle={() => p.onToggleSubagents(log.id)}
                onOpenTask={p.onOpenTask}
                onTaskMenu={p.onTaskMenu}
              />
            ) : null,
            ]),
          ])
        )}
      </div>
        </>
      )}

      {/* Drag/keyboard resize handle straddling the right border. The logic
          lives in layout-chrome.ts; hidden by CSS in the mobile drawer
          media query. */}
      <div
        id="sidebar-resize"
        className="vertical-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuenow={p.sidebarWidth}
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={p.sidebarMax}
        tabindex="0"
        onPointerdown={p.onResizeStart}
        onPointermove={p.onResizeMove}
        onPointerup={p.onResizeEnd}
        onPointercancel={p.onResizeEnd}
        onKeydown={p.onResizeKey}
        onDblclick={p.onResizeReset}
      />
    </aside>
  );
}

/** Pure viewport clamp for a fixed-positioned menu box anchored at (x, y)
 *  with size (w, h). A pointing event near the bottom or right edge would
 *  otherwise push the box offscreen; nudge it back inside the pad frame
 *  staying as close to the anchor as possible. A box larger than the
 *  viewport pins to the top-left pad. Geometry-only so the layout-free
 *  dom harness can pin every direction (same reasoning as panel-resize's
 *  env seam); the caller measures and applies. Zero rect (no layout)
 *  degrades to (pad, pad), the documented fallback. */
export function clampMenuAnchor(
  x: number,
  y: number,
  w: number,
  h: number,
  viewportWidth: number,
  viewportHeight: number,
  pad = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(pad, viewportWidth - w - pad);
  const maxTop = Math.max(pad, viewportHeight - h - pad);
  return {
    left: Math.min(Math.max(x, pad), maxLeft),
    top: Math.min(Math.max(y, pad), maxTop),
  };
}

/**
 * Row context menu (audit 1.2): a real WAI menu. role=menu/menuitem, arrow
 * keys move focus, Enter/Space activates (menuitems are divs -- no native
 * activation), Escape closes (the app's onClose returns focus to the row
 * that opened it). The app focuses the first item when the menu mounts, so
 * a keyboard-opened menu is operable without traversal, and Tab never has
 * to hunt items that sit at tabindex="-1".
 */
export function ContextMenu(props: {
  menu: ContextMenuState;
  rootRef: Ref;
  onClose: () => void;
}) {
  const onMenuKeydown = (e: KeyboardEvent): void => {
    const root = e.currentTarget as HTMLElement;
    const items = Array.from(root.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const n = items.length;
      const next =
        e.key === "Home" ? 0
        : e.key === "End" ? n - 1
        : e.key === "ArrowDown" ? (idx + 1) % n
        : (idx - 1 + n) % n;
      items[idx < 0 ? 0 : next]?.focus();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "Tab") {
      // WAI menu: Tab dismisses and moves on. Deliberately NOT prevented:
      // traversal continues (the dismiss hands focus to the row, and the
      // browser advances from there). Without this, Tab would leave the
      // overlay mounted with focus wandering out of it.
      props.onClose();
    }
  };

  return (
    <div
      className="context-menu"
      role="menu"
      ref={props.rootRef}
      style={{ left: `${props.menu.x}px`, top: `${props.menu.y}px` }}
      onKeydown={onMenuKeydown}
    >
      {props.menu.items.map((it, i) => (
        <div
          key={i}
          role="menuitem"
          tabindex="-1"
          className={`context-menu-item${it.danger ? " context-menu-item-danger" : ""}`}
          onClick={it.onSelect}
          onKeydown={(e: KeyboardEvent) => {
            // Div menuitems get no native Enter/Space activation.
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              it.onSelect();
            }
          }}
        >
          {it.label}
        </div>
      ))}
    </div>
  );
}
