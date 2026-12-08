/// <reference lib="dom" />
// Subagents sidebar section: the deck (deck.html column 2). A collapsible
// "Subagents" list nested directly under the manager session card that
// delegated the tasks (Recent Logs' disclosure idiom: label + chevron,
// aria-expanded/aria-controls). LIVE tasks (running/queued) ride as CARDS --
// top line the resolved profile · short name (the session row's grammar; the
// short name is the task-id suffix, never the description), question pill,
// elapsed clock, meta line, 2px status left edge -- longest-running first;
// everything else compresses into a "Settled · N"
// group label over a field of small status badges (glyph per status,
// status-tinted chip, profile · short name -- status, duration tooltip).
// Pressing a card or a badge opens the WORKER'S OWN session view (live ones
// attach via switchSession, settled/durable ones open the durable log via
// viewLog -- openTargetFor decides; the transcript is the standard session
// surface, no second path).
//
// App re-renders never carry task streaming: the ticker updates the deck
// when tasksAtom flips (per taskUpdate), and the transcript streams through
// the session view's own imperative DOM path.

import type { TaskInfoWire } from "@extensions/websocket/protocol.ts";
import { IconChevron, IconKebab, SubagentStatusGlyph } from "../icons.tsx";

/**
 * Milliseconds the display clock shows. Only the task's own agent-turn time
 * counts: queued tasks tick their wall-clock wait, an in-flight turn ticks
 * from its anchor on top of the banked total, and a parked RUNNING task
 * (judge running for it, waiting on a lane slot, between warm retries) sits
 * frozen at the accumulated total -- so terminal and parked tasks read the
 * same way (accumulated active time). Also the deck's card sort key
 * (longest-running first).
 *
 * adoptedLive: no turn anchor exists (the in-flight turn started in a dead
 * lifetime, turnStartedAt stays null) -- tick the wall clock since spawn.
 */
function elapsedMs(info: TaskInfoWire, now: number): number {
  return info.adoptedLive === true
    ? Math.max(0, now - info.createdAt)
    : info.status === "queued"
      ? Math.max(0, now - info.createdAt)
      : info.activeMs +
        (info.turnStartedAt === null ? 0 : Math.max(0, now - info.turnStartedAt));
}

/** formatElapsed: the clock grammar over elapsedMs (see there). */
export function formatElapsed(info: TaskInfoWire, now: number): string {
  const secs = Math.max(0, Math.floor(elapsedMs(info, now) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

/** RUNNING with no agent turn in flight: parked (judge/lane/retry wait). */
function isParked(info: TaskInfoWire): boolean {
  return info.status === "running" && !info.inRun;
}

/** Exported for the sidebar's board guard (Sidebar's `showBoard`): the
 *  section's own live/settled split, so the caller and the deck agree on
 *  which half a row is. */
export function isLive(info: TaskInfoWire): boolean {
  return info.status === "running" || info.status === "queued";
}

/**
 * Card label: the task_id suffix after the last ':' (the step name, e.g.
 * `chrome#2`); without a ':' the first few words of the description; failing
 * everything, the raw id. The full id + description ride the title. Only the
 * two display fields are read, so the header can label an evicted task from
 * its bare id too. The deck's top line and tooltips do NOT use this: they
 * take the bare suffix or the raw id (shortName) -- repeating the
 * description here was the top line's duplication with the meta line.
 */
export function chipLabel(task: Pick<TaskInfoWire, "taskId" | "description">): string {
  const at = task.taskId.lastIndexOf(":");
  if (at !== -1 && at < task.taskId.length - 1) return task.taskId.slice(at + 1);
  const words = (task.description || "").trim().split(/\s+/).slice(0, 5).join(" ");
  return words || task.taskId;
}

/**
 * The short name: the task_id suffix after the last ':' (the step name, e.g.
 * `chrome#2`); without a suffix, the FULL task_id -- never the description
 * words (the meta line below the card already shows the description;
 * repeating it in the label was the owner-flagged duplication). A bare id
 * rides whole; the card's own width clips it.
 */
export function shortName(task: Pick<TaskInfoWire, "taskId">): string {
  const at = task.taskId.lastIndexOf(":");
  return at !== -1 && at < task.taskId.length - 1 ? task.taskId.slice(at + 1) : task.taskId;
}

/**
 * The shared tooltip grammar (live card title + settled badge title): the
 * resolved profile leads the short name when attested (the session row's
 * "profile · model" grammar), then the status token and the display clock;
 * a row whose worker key was never recorded says why it cannot open. The
 * badge may add `withDescription`: a settled row has no meta line (the live
 * card does), so its description rides as the title's second line (owner
 * ruling 2026-12-08).
 */
function taskTooltip(t: TaskInfoWire, now: number, withDescription = false): string {
  const name = shortName(t);
  const head = t.profile ? `${t.profile} · ${name}` : name;
  const base = `${head} -- ${t.status}, ${formatElapsed(t, now)}${t.agentSessionId === undefined ? " (transcript not on record)" : ""}`;
  // The settled badge has no meta line (the live card does, and its tooltip
  // stays clean); the description rides as the title's second line.
  return withDescription && t.description ? `${base}\n${t.description}` : base;
}

/** The run part of a task id (`<run>:<step>` convention); null when unrunned. */
function runOf(taskId: string): string | null {
  const at = taskId.lastIndexOf(":");
  return at > 0 ? taskId.slice(0, at) : null;
}

/**
 * Per-task run discriminator, present ONLY when the list spans 2+ distinct
 * runs (one run's rows need no prefix). The shortest trailing dash-segment
 * group that no other run also ends with, so `hotdog-archeology` beats
 * reprinting `20261017-1848-hotdog-archeology`.
 */
export function runDiscriminators(tasks: TaskInfoWire[]): Map<string, string> {
  const runs = new Map<string, string[]>();
  for (const t of tasks) {
    const run = runOf(t.taskId);
    if (!run) continue;
    const ids = runs.get(run);
    if (ids) ids.push(t.taskId);
    else runs.set(run, [t.taskId]);
  }
  const out = new Map<string, string>();
  if (runs.size <= 1) return out;
  const runList = [...runs.keys()];
  runList.forEach((run, i) => {
    const segs = run.split("-");
    let disc = run;
    for (let k = 1; k < segs.length; k++) {
      const cand = segs.slice(-k).join("-");
      if (!runList.some((other, j) => j !== i && (other === cand || other.endsWith("-" + cand)))) {
        disc = cand;
        break;
      }
    }
    for (const id of runs.get(run)!) out.set(id, disc);
  });
  return out;
}

interface SectionProps {
  /** The section's manager session (ids are keys/aria anchors, never text). */
  sid: string;
  /** This manager's tasks (the Sidebar scopes the global feed per row). */
  tasks: TaskInfoWire[];
  now: number;
  collapsed: boolean;
  /** The manager card above is the active one and joined to this section
   *  (deck.html option 2; what the class paints lives in
   *  .subagents-section.hung in styles.css). `"green"` hangs the section in
   *  the row's OWN selection tint instead of the amber accent: a selected
   *  Recent Logs row is emerald while the app accent is amber, so borrowing
   *  --accent-soft would drop an amber bar under a green row and break the
   *  one-line read (owner ruling 2026-12-08). */
  hung?: boolean | "green";
  /** The session on screen in the main view: a card or badge highlights
   *  when its worker session IS the pane (the transcript is a session view). */
  viewedSessionId: string | null;
  onToggle: () => void;
  /** Card/badge press. The element itself rides along (additive second arg)
   *  so the app can route it through openTargetFor without a lookup. */
  onOpenTask: (taskId: string, task: TaskInfoWire) => void;
  /** The task's context menu: right-click on a card, the card's visible
   *  kebab trigger, and the keyboard twins all route here (the app runs the
   *  shared ContextMenu machinery; rowEl anchors/receives focus back). */
  onTaskMenu: (e: MouseEvent | KeyboardEvent, task: TaskInfoWire, rowEl: HTMLElement) => void;
}

/**
 * Where a press lands: the session view. A LIVE task (running/queued with a
 * worker session built) opens that session through the STANDARD attach
 * (switchSession -- the pane becomes the worker's session view,
 * watcher-scoped, with windowed replay + live tail). A SETTLED task (terminal)
 * and a DURABLE restart-survivor task both open the worker's OWN durable log
 * through the existing cold-log machinery (viewLog / LOG_VIEWED): a finished
 * subagent is a finished session. A task whose worker key was never recorded
 * (pre-join sidecar record, or one that died before its agent was built) has
 * nothing honest to open: the press stays inert (the card's menu still
 * copies the id) -- never a dead click pretending otherwise.
 *
 * The adoptedLive durable task is the overlay's exception: its worker session
 * is live here, so it opens the live tail (switchSession), not the cold log.
 */
export function openTargetFor(
  t: TaskInfoWire,
): { sessionId: string } | { logId: string } | null {
  if (t.agentSessionId === undefined) return null;
  if (t.adoptedLive === true) return { sessionId: t.agentSessionId };
  const live = t.durable !== true && isLive(t);
  return live ? { sessionId: t.agentSessionId } : { logId: t.agentSessionId };
}

/**
 * The collapsible section: the deck. Hidden with the section rather than
 * unmounted: the disclosure keeps its slot (the `#sidebar.logs-collapsed`
 * idiom one list down) and the deck's state (scroll, focus) survives a fold.
 */
export function SubagentsSection(p: SectionProps) {
  // The deck's two groups: LIVE tasks as cards, longest-running first (the
  // mockup's sort -- the card at the top is the task that has held the pane
  // the longest); everything else as a "Settled" badge field, newest first
  // (the section's settled order, unchanged). The caller gates on a non-empty
  // board, but either group can still come up empty (all live / all settled).
  const liveTasks: TaskInfoWire[] = [];
  const settledTasks: TaskInfoWire[] = [];
  for (const t of p.tasks) (isLive(t) ? liveTasks : settledTasks).push(t);
  liveTasks.sort((a, b) => elapsedMs(b, p.now) - elapsedMs(a, p.now));
  settledTasks.sort((a, b) => b.createdAt - a.createdAt);
  const discriminators = runDiscriminators(p.tasks);
  const listId = `subagent-list-${p.sid}`;
  // Per-section ids: the sidebar renders this section once per manager (live
  // cards AND cold lineage rows), so a static toggle id would duplicate it.
  const toggleId = `subagents-toggle-${p.sid}`;
  return (
    <div
      className={
        `subagents-section${p.collapsed ? " collapsed" : ""}` +
        (p.hung ? ` hung${p.hung === "green" ? " hung-green" : ""}` : "")
      }
      role="listitem"
    >
      <div className="subagents-header">
        <span className="subagents-label">Subagents</span>
        {/* "N live" only while live tasks exist: a panel reading "0 live"
            dresses the resting state as a status; the app already omits the
            resting state on session rows (deck.html's note). */}
        {liveTasks.length > 0 && <span className="subagents-meta">{liveTasks.length} live</span>}
        {/* Chevron idiom, the .logs-toggle grammar: the flip rides a rotation
            class on the same svg, the label names the next click. */}
        <button
          id={toggleId}
          type="button"
          className="subagents-toggle"
          aria-expanded={p.collapsed ? "false" : "true"}
          aria-controls={listId}
          aria-label={p.collapsed ? "Expand subagents" : "Collapse subagents"}
          title={p.collapsed ? "Expand subagents" : "Collapse subagents"}
          onClick={p.onToggle}
        >
          <IconChevron
            className={
              p.collapsed
                ? "subagents-toggle-glyph subagents-toggle-glyph-up"
                : "subagents-toggle-glyph"
            }
          />
        </button>
      </div>
      <div id={listId} className="subagent-list">
        {liveTasks.length > 0 && (
          <div className="subagent-deck" role="list">
            {liveTasks.map((t) => {
              const disc = discriminators.get(t.taskId);
              const parked = isParked(t);
              const question = t.questionPending === true;
              // Tasks without a recorded worker key have nothing to open
              // (see openTargetFor): the press affordances drop, the card
              // stays readable and its menu stays available.
              const target = openTargetFor(t);
              // The meta line is the task's description -- the only per-task
              // metadata the wire carries (no model/token counts exist on
              // TaskInfoWire); omitted entirely when there is none.
              const meta = (t.description || "").trim();
              // Callback-ref handle to the mounted card (house escape hatch,
              // SidebarRow idiom): the kebab's click resolves its owning card
              // from the DOM, not from the event's currentTarget.
              let rowEl: HTMLElement | null = null;
              return (
                // The card shares the session/log row grammar (not a <button>:
                // the kebab trigger nests inside it): a focusable list item
                // with click-to-open, Enter/Space twins, and the right-click
                // plus Menu/Shift+F10 route to the same task context menu.
                <div
                  key={t.taskId}
                  data-task-id={t.taskId}
                  className={`subagent-row status-${t.status}${parked ? " waiting" : ""}${question ? " question" : ""}${t.agentSessionId !== undefined && t.agentSessionId === p.viewedSessionId ? " active" : ""}`}
                  title={taskTooltip(t, p.now)}
                  aria-current={
                    t.agentSessionId !== undefined && t.agentSessionId === p.viewedSessionId
                      ? "true"
                      : undefined
                  }
                  role="listitem"
                  tabindex="0"
                  ref={(el) => {
                    if (el) rowEl = el as unknown as HTMLElement;
                  }}
                  onClick={() => {
                    if (target) p.onOpenTask(t.taskId, t);
                  }}
                  onKeydown={(e: KeyboardEvent) => {
                    // Direct presses on the card only; keys landing on the
                    // kebab belong to the kebab (SidebarRow guard idiom).
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault(); // Space must not page-scroll while focused
                      if (target) p.onOpenTask(t.taskId, t);
                    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                      e.preventDefault();
                      p.onTaskMenu(e, t, e.currentTarget as HTMLElement);
                    }
                  }}
                  onContextMenu={(e: MouseEvent) => {
                    e.preventDefault();
                    p.onTaskMenu(e, t, e.currentTarget as HTMLElement);
                  }}
                >
                  <div className="subagent-row-top">
                    {/* Top line: the resolved profile · short name, riding as
                        ONE inline text run. The row-l1 profile/sep/model trio
                        is three spans because .row-l1 is a flex container with
                        a gap; this label is a single ellipsizing text container
                        (a flex ITEM), where sibling spans would run together
                        with no space between them. */}
                    <span className="subagent-row-label">
                      {disc ? `${disc}:` : ""}
                      {t.profile ? `${t.profile} · ` : ""}
                      {shortName(t)}
                    </span>
                    {question && (
                      <span
                        className="subagent-row-question"
                        role="img"
                        title="worker has an unanswered question"
                        aria-label="worker has an unanswered question"
                      >?</span>
                    )}
                    <span className={`subagent-row-elapsed${parked ? " waiting" : ""}`}>{formatElapsed(t, p.now)}</span>
                    {/* The visible twin of the right-click (session/log rows'
                        anchor idiom: same .row-menu-btn class, same kebab, same
                        hover/focus reveal; native button = Enter/Space free, and
                        the click never leaks into card-to-open). */}
                    <button
                      className="row-menu-btn"
                      type="button"
                      aria-label="Subagent actions"
                      title="Subagent actions"
                      onClick={(e: MouseEvent) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const row = rowEl ?? (e.currentTarget as HTMLElement | null)?.parentElement ?? null;
                        if (row) p.onTaskMenu(e, t, row);
                      }}
                    >
                      <IconKebab />
                    </button>
                  </div>
                  {meta !== "" && <div className="subagent-row-meta">{meta}</div>}
                </div>
              );
            })}
          </div>
        )}
        <div className="subagents-settled-label" role="presentation">Settled · {settledTasks.length}</div>
        <div className="subagent-badge-field" role="list">
          {settledTasks.map((t) => {
            // Same press routing as the cards: openTargetFor decides; a task
            // without a worker key stays inert (its title says why).
            const target = openTargetFor(t);
            const viewed =
              t.agentSessionId !== undefined && t.agentSessionId === p.viewedSessionId;
            return (
              // The badge wears the row grammar minus the kebab (a 25px chip
              // carries no menu trigger): focusable list item, click-to-open,
              // Enter/Space twins, right-click to the same task menu. The
              // glyph + tint carry the status; the tooltip carries the rest.
              <div
                key={t.taskId}
                data-task-id={t.taskId}
                className={`subagent-badge status-${t.status}${viewed ? " active" : ""}`}
                title={taskTooltip(t, p.now, true)}
                aria-current={viewed ? "true" : undefined}
                role="listitem"
                tabindex="0"
                onClick={() => {
                  if (target) p.onOpenTask(t.taskId, t);
                }}
                onKeydown={(e: KeyboardEvent) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault(); // Space must not page-scroll while focused
                    if (target) p.onOpenTask(t.taskId, t);
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    p.onTaskMenu(e, t, e.currentTarget as HTMLElement);
                  }
                }}
                onContextMenu={(e: MouseEvent) => {
                  e.preventDefault();
                  p.onTaskMenu(e, t, e.currentTarget as HTMLElement);
                }}
              >
                <SubagentStatusGlyph status={t.status} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
