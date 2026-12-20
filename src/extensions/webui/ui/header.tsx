/// <reference lib="dom" />
// The header strip: the global band (#session-info -- settings, theme,
// chat/editor mode, workbench) and the chat-column header (#chat-header --
// sidebar disclosure, session identity + copy, the read-only banners,
// reasoning visibility, exec fence). Atoms are read straight from their
// modules; the app-owned bits arrive as props: the theme dialog (its atoms
// and lifecycle stay in app.tsx) and the copy flash (the app's clipboard
// seam confirms the id the header names).

import { IconCheck, IconClock, IconCopy, IconGear, IconModeSwap, IconPalette, IconThinking, IconWorkbench } from "./icons.tsx";
import { getChat } from "./session.ts";
import { sessionCostAtom } from "./chat/chat.ts";
import { runState } from "./run-state.ts";
import { ATTACHED_VIEW } from "./chat/chat-view-state.ts";
import { classifyFence, fenceGlyph, fenceTitle } from "./fence-chip.tsx";
import { chipLabel } from "./sidebar/subagents.tsx";
import { onCloseLogView, onCloseSubagentView, onTakeOverPeek } from "./sidebar/log-window.ts";
import { onFenceToggle, viewedWorkerTask, fenceArmAtom } from "./composer/composer.ts";
import { editorModeAtom, sidebarCollapsedAtom, workbenchCollapsedAtom, onToggleEditorMode, onToggleSidebar, onToggleWorkbench } from "./layout-chrome.ts";
import { settingsAtom, openSettings } from "./settings/settings.ts";
import { cronAtom, cronAvailableAtom, openCron } from "./cron/cron.ts";

interface SessionInfoBandProps {
  /** The app owns the theme dialog; the band only opens it. */
  themeOpen: boolean;
  themeTitle: string;
  onOpenTheme: () => void;
}

export function SessionInfoBand(p: SessionInfoBandProps) {
  const editorMode = editorModeAtom();
  const dockCollapsed = workbenchCollapsedAtom();
  return (
    <div id="session-info">
      <span className="header-status-group">
        {/* Settings: the live-at-open config dialog (settings.ts owns
            the snapshot doctrine). Escape returns focus here. */}
        <button
          type="button"
          id="settings-btn"
          className="icon-btn settings-open-btn toggleable"
          aria-label="Settings"
          aria-haspopup="dialog"
          aria-expanded={settingsAtom().open ? "true" : "false"}
          title="Settings Menu"
          onClick={openSettings}
        >
          {/* Icon-only: the solid gear carries the button; zero text. */}
          <IconGear />
        </button>
        {/* Cron: the scheduled-task panel (cron.ts owns the live-at-open
            doctrine). The button renders only when the daemon's authOk
            attests the cron service is registered. Escape returns focus here. */}
        {cronAvailableAtom() ? (
          <button
            type="button"
            id="cron-btn"
            className="icon-btn cron-open-btn toggleable"
            aria-label="Cron"
            aria-haspopup="dialog"
            aria-expanded={cronAtom().open ? "true" : "false"}
            title="Scheduled Tasks"
            onClick={openCron}
          >
            {/* Icon-only, like settings: zero text. */}
            <IconClock />
          </button>
        ) : null}
        {/* Theme editor opener (theme-view.tsx dialog). The glyph is
            tinted by currentColor, so it recolors with whatever palette
            is on screen (.theme-btn). Rides after settings so the
            group's pinned children keep their slots. */}
        <button
          type="button"
          id="theme-btn"
          className="icon-btn theme-btn"
          title={p.themeTitle}
          aria-label={p.themeTitle}
          aria-haspopup="dialog"
          aria-expanded={p.themeOpen ? "true" : "false"}
          onClick={p.onOpenTheme}
        >
          <IconPalette />
        </button>
        {/* Chat/Editor mode swap (layout-chrome owns the mode doctrine;
            the title carries the truth of both shapes). aria-pressed
            names the EDITOR side. */}
        <button
          type="button"
          id="editor-mode-toggle"
          className="icon-btn editor-mode-toggle toggleable"
          aria-label="Toggle chat/editor mode"
          aria-pressed={editorMode ? "true" : "false"}
          title={
            editorMode
              ? "Editor mode on: file tree + viewer own the workspace, the chat docks right - click for the chat layout"
              : "Editor mode off: click to hand the workspace to the file tree + viewer (the chat docks right)"
          }
          onClick={onToggleEditorMode}
        >
          <IconModeSwap />
        </button>
        {/* Workbench disclosure: the header's LAST control, glyph =
            panel with its RIGHT column solid-filled -- the dock this
            button opens. aria-expanded mirrors the OPEN state; in the
            editor shape the label honestly changes tenant with the
            mode (shared dock flag, see layout-chrome). */}
        <button
          type="button"
          id="workbench-toggle"
          className="icon-btn workbench-toggle toggleable"
          aria-label={editorMode ? "Toggle chat dock" : "Toggle workbench pane"}
          aria-expanded={dockCollapsed ? "false" : "true"}
          title={editorMode ? "Toggle Chat (right pane sidebar)" : "Toggle Workbench (right pane sidebar)"}
          onClick={onToggleWorkbench}
        >
          <IconWorkbench />
        </button>
      </span>
    </div>
  );
}

interface ChatHeaderProps {
  /** The app's clipboard seam owns the flash; the header names the id. */
  copyFlash: boolean;
  onCopySessionId: (id: string) => void;
}

/** The run-state glyph: working / stuck / done / error, visible regardless
 *  of tab visibility. The region is ALWAYS mounted (empty when idle) so the
 *  aria-live polite channel exists before its first announcement; the text
 *  changes only at run boundaries, never per token. Stuck names the call
 *  (tool name, else call id) in both the title and the accessible label. */
export function RunStateChip() {
  const value = runState();
  if (value === null) {
    return <span id="run-state-chip" className="run-state-chip" role="status" aria-live="polite" />;
  }
  const at = value.indexOf(":");
  const state = value.slice(0, at);
  const detail = at === -1 ? "" : value.slice(at + 1);
  const glyph = state === "stuck" ? "!" : state === "done" ? "\u2713" : state === "error" ? "\u2715" : "\u25cf";
  const label =
    state === "stuck" ? `Stuck: ${detail || "tool call"}` :
    state === "done" ? "Done" :
    state === "error" ? "Error" : "Working";
  return (
    <span
      id="run-state-chip"
      className="run-state-chip"
      data-state={state}
      role="status"
      aria-live="polite"
      aria-label={label}
      title={label}
    >
      {glyph}
    </span>
  );
}

/** The pane's identity (the id copy badge, the browse chips) plus its own
 *  controls (reasoning visibility, exec fence). The GLOBAL controls
 *  (settings/theme/chat-editor mode/workbench) ride SessionInfoBand. */
export function ChatHeader(p: ChatHeaderProps) {
  // The named view state (chat.ts) -- the banner copy, the identity dim
  // and the fence gate derive from it. The shell reads the same atoms.
  const view = getChat()?.sessionViewAtom() ?? ATTACHED_VIEW;
  const nav = getChat()?.subSessionsAtom() ?? null;
  const subagentView = (getChat()?.sessionKindAtom() ?? null) === "subagent";
  const sessionId = getChat()?.sessionIdAtom() ?? null;
  const browseView = view.mode !== "attached" || view.workerView;
  // The badge names the ATTACHED session's id (a worker view names the
  // worker's OWN id -- what viewLog/search key on); copy ships the full id.
  const badgeId = sessionId;
  // Server posture strings: "worker (fence: bwrap|seatbelt|off|none -- probe failed)" / "inline (unfenced)" / "[degraded: ...]".
  const toolExec = getChat()?.toolExecAtom() ?? "";
  // Reasoning visibility (localStorage; live transcripts and cold logs alike).
  const hideThinking = getChat()?.hideThinkingAtom() ?? false;
  // The strip becomes a control exactly when the ATTACHED live session shows a worker-plane fence;
  // inline/degraded postures and either browse mode stay inert.
  const fenceClickable =
    toolExec.includes("fence:") &&
    !toolExec.includes("degraded") &&
    !browseView &&
    sessionId !== null;
  // Chip posture via classifyFence (fence-chip.tsx): icon-only, the full
  // posture rides title + aria-label.
  const fenceState = classifyFence(toolExec);
  // The two-step arm's visible state (composer.ts onFenceToggle): while
  // armed, the chip wears .fence-armed and its title says what the second
  // click commits.
  const fenceArmed = fenceArmAtom();
  return (
    <div id="chat-header">
      {/* Left cluster: disclosure + identity chip + browse chips ride
          together so the header keeps exactly two flex children;
          space-between with a bare fourth child would strand a chip. */}
      <span className="header-identity-group">
        {/* Sidebar disclosure: the glyph fill mirrors to the LEFT
            column (IconWorkbench flip) -- the sidebar lives left of
            this column. One preference, two shapes: desktop drops
            #sidebar out of the flex row, mobile opens/closes the
            drawer (sidebarCollapsedAtom doctrine). */}
        <button
          type="button"
          id="sidebar-toggle"
          className="icon-btn sidebar-toggle toggleable"
          aria-label="Toggle sessions sidebar"
          aria-expanded={sidebarCollapsedAtom() ? "false" : "true"}
          title="Toggle Sessions sidebar"
          onClick={onToggleSidebar}
        >
          <IconWorkbench flip />
        </button>
        {/* The pane's subject identity: worker view prefixes "Subagent:"
            (badge = the worker's OWN session id); an interactive attach
            says "Session:". The dim is log view only -- there the badge
            is a cold record, not the subject. */}
        <span id="session-label" className="session-label" style={view.mode !== "attached" ? { opacity: "0.5" } : undefined}>
          {subagentView ? "Subagent:" : "Session:"}{" "}
          <button
            type="button"
            id="current-session-id"
            className={p.copyFlash ? "current-session-id copied" : "current-session-id"}
            title={badgeId ? "Copy full session id" : undefined}
            aria-label={badgeId ? "Copy full session id" : undefined}
            onClick={
              badgeId
                ? (e: MouseEvent) => {
                    // The badge had no click action before the copy; stop
                    // so it never bubbles into an ancestor handler.
                    e.stopPropagation();
                    p.onCopySessionId(badgeId);
                  }
                : undefined
            }
          >
            {/* The badge is the full-id copy button, never a title slot
                (titles live on the sidebar rows). The icon/check pair
                swaps on .copied; empty glyphs keep textContent pure. */}
            {badgeId ? badgeId.slice(0, 8) : ""}
            <IconCopy className="session-copy-icon" />
            <IconCheck className="session-copy-check" />
          </button>
        </span>
        {/* Sub-session controls: the eras a RESET or a checkpoint cut, walked
            one at a time. Each step is a position view (chat.openSubSession). */}
        {nav !== null && nav.ranges.length > 1 ? (
          <span id="subsession-nav" className="subsession-nav">
            <button
              type="button"
              id="subsession-prev"
              className="icon-btn subsession-step"
              disabled={nav.index <= 0}
              title={`Sub-session ${nav.index} of ${nav.ranges.length}: go to the previous one`}
              aria-label="Previous sub-session"
              onClick={() => getChat()?.openSubSession(nav.index - 1)}
            >
              ‹
            </button>
            <span className="subsession-count" title="Sub-sessions in this session log">
              {nav.index + 1}/{nav.ranges.length}
            </span>
            <button
              type="button"
              id="subsession-next"
              className="icon-btn subsession-step"
              disabled={nav.index >= nav.ranges.length - 1}
              title={`Sub-session ${nav.index + 1} of ${nav.ranges.length}: go to the next one`}
              aria-label="Next sub-session"
              onClick={() => getChat()?.openSubSession(nav.index + 1)}
            >
              ›
            </button>
          </span>
        ) : null}
        {/* The read-only banners, one per named view (the honest state
            NAME is the copy); the peek adds the Take over claim beside
            its close control. An unlanded seek says so in view.note
            instead of silently showing the head. */}
        {view.mode === "observing" && view.subjectId !== null ? (
          <span id="log-view-label" className="log-view-label">
            Observing log: <span id="current-log-id" className="current-log-id">{view.subjectId.slice(0, 8)}</span> -- read only
            {view.note ? <span className="view-note">({view.note})</span> : null}{" "}
            <button
              type="button"
              id="close-log-view-btn"
              className="close-view-btn"
              title="Close log view"
              aria-label="Close log view (back to the attached session)"
              onClick={onCloseLogView}
            >
              ✕
            </button>
          </span>
        ) : view.mode === "peeking" && view.subjectId !== null ? (
          <span id="peek-view-label" className="peek-view-label">
            Viewing session:{" "}
            <span id="current-peek-id" className="current-peek-id" title={view.subjectId}>
              {view.subjectId.slice(0, 8)}
            </span>{" "}
            -- read only
            {view.note ? <span className="view-note">({view.note})</span> : null}{" "}
            <button
              type="button"
              id="peek-takeover-btn"
              className="peek-takeover-btn"
              title={`Attach to ${view.subjectId} and write to it -- the peek ends and the session attaches`}
              onClick={onTakeOverPeek}
            >
              Take over
            </button>{" "}
            <button
              type="button"
              id="close-peek-view-btn"
              className="close-view-btn"
              title="Close peek (back to the attached session)"
              aria-label="Close peek (back to the attached session)"
              onClick={onCloseLogView}
            >
              ✕
            </button>
          </span>
        ) : null}
        {/* The subagent mirror of the log-view label: step label on
            screen, worker session id on the title; an evicted ticker
            row falls back to the bare session id. */}
        {subagentView ? (
          <span id="subagent-view-label">
            Viewing subagent:{" "}
            <span id="current-subagent-label" title={sessionId ?? ""}>
              {chipLabel(
                viewedWorkerTask() ?? {
                  taskId: sessionId ?? "",
                  description: "",
                },
              )}
            </span>{" "}
            <button
              type="button"
              id="close-subagent-view-btn"
              className="close-view-btn"
              title="Close subagent view"
              aria-label="Close subagent view"
              onClick={onCloseSubagentView}
            >
              ✕
            </button>
          </span>
        ) : null}
        {/* Session cost: renders only when the daemon priced this
            session's model; a browse view shows the browsed session's
            line (its replayed frames carry it too). */}
        {sessionCostAtom() ? (
          <span
            id="session-cost-strip"
            className="session-cost-strip"
            title="Session cost, priced by the daemon's modelPricing config; re-prices on model switch"
          >
            session cost: {sessionCostAtom()}
          </span>
        ) : null}
      </span>
      <span className="header-status-group">
        {/* Reasoning visibility toggle: a per-browser view switch
            (toggleHideThinking -> localStorage + a sweep of thinking
            blocks). Glyph-only like its siblings; always clickable --
            in log view it is the only way to hide cold reasoning. */}
        <button
          type="button"
          id="thinking-toggle"
          className="icon-btn thinking-toggle toggleable"
          // Same idiom as #search-btn next door: a pressed toggle chip.
          // Pressed = the view deviation is engaged (reasoning hidden);
          // the default "shown" state reads unpressed.
          aria-pressed={hideThinking}
          aria-label={`Reasoning ${hideThinking ? "hidden" : "shown"}: click to ${
            hideThinking ? "show" : "hide"
          } reasoning in this browser`}
          title={
            `Reasoning ${hideThinking ? "hidden" : "shown"} in this browser -- show or hide it here (view setting only: it does not change the CLI's /thinking session state, and it applies to the log being browsed too)`
          }
          onClick={() => getChat()?.toggleHideThinking()}
        >
          <IconThinking off={hideThinking} />
        </button>
        {toolExec ? (
          // Exec-fence posture, icon-only: the posture -> shape/tint
          // table lives with classifyFence; the raw server posture
          // rides the aria-label and the "Sandbox Mode: ..." sentence
          // the title (fenceTitle) -- nothing is icon-decoded.
          <button
            type="button"
            id="tool-exec-status"
            className={[
              "icon-btn",
              "tool-exec-status",
              toolExec.includes("degraded") ? "tool-exec-degraded" : "",
              fenceClickable ? "toggleable" : "",
              fenceArmed ? "fence-armed" : "",
            ]
              .filter(Boolean)
              .join(" ") || undefined}
            title={
              fenceArmed
                ? "Click again to turn the exec fence OFF -- tools will run UNFENCED from the next tool call (this session only)"
                : fenceTitle(fenceState, toolExec, fenceClickable, browseView)
            }
            aria-label={`Tool execution: ${toolExec}`}
            onClick={fenceClickable ? onFenceToggle : undefined}
          >
            {fenceGlyph(fenceState)}
          </button>
        ) : null}
        {/* Run-state glyph: LAST in the strip (the ordering pins above keep
            reasoning/fence at the head); always mounted, empty when idle. */}
        <RunStateChip />
      </span>
    </div>
  );
}
