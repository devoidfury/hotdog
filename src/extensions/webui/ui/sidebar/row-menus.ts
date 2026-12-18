/// <reference lib="dom" />
// The row context-menu machinery: the menu atom, its mount ref, the
// focus-return/clamp arming, and the row grammars (session, log, subagent)
// plus the shared copy/export actions. Actions owned by other domains ride
// in as parameters at the wiring site (Stop is the app's cancel path with
// the announcer arm; Reveal run dir is the files workbench), so the import
// graph stays a DAG rooted at app.tsx.
import { reactiveState, copyText, shortId } from "../utils.ts";
import { domRef } from "../dom-refs.ts";
import { getChat, getToken } from "../session.ts";
import {
  clampMenuAnchor,
  type ContextMenuItem,
  type ContextMenuState,
  type SessionInfo,
} from "./sessions.tsx";
import { openTargetFor } from "./subagents.tsx";
import type { TaskInfoWire } from "@extensions/websocket/protocol.ts";
import { pinnedIdsAtom, togglePinned } from "./pins.ts";
import { activeLogIdAtom, clearLogView, logsAtom } from "./log-window.ts";

export const contextMenuAtom = reactiveState<ContextMenuState | null>(null);

/** Atoms the app's render effect must subscribe to. */
export const rowMenuAtoms = [contextMenuAtom];

// The row that opened the current menu: dismissContextMenu's focus-return
// target (the menu itself is keyboard-operated via roles + arrow traversal).
let contextMenuTriggerEl: HTMLElement | null = null;

// The mounted menu root; armContextMenu's clamp and the outside-mousedown
// test read it, the app's overlay JSX mounts contextMenuRef.
let contextMenuEl: HTMLDivElement | null = null;
export const contextMenuRef = domRef<HTMLDivElement>((el) => {
  contextMenuEl = el;
});

export function dismissContextMenu(): void {
  const trigger = contextMenuTriggerEl;
  contextMenuTriggerEl = null;
  // Focus-return: the menu holds focus from the moment it opens, so if it
  // is still inside at teardown, focus goes back to the opening row -- never
  // <body>. Mousedown-outside onto a focusable control is unaffected: the
  // browser's handling runs after this listener.
  if (
    trigger &&
    trigger.parentNode &&
    contextMenuEl &&
    contextMenuEl.contains(document.activeElement as unknown as Node)
  ) {
    trigger.focus();
  }
  contextMenuAtom(null);
}

/** Pointing events (contextmenu/click) anchor at their coordinates; the
 *  keyboard paths carry none -- anchor at the row's rect, falling back to
 *  the origin when there is no layout to measure. */
export function rowMenuPoint(e: MouseEvent | KeyboardEvent, rowEl: HTMLElement): { x: number; y: number } {
  const pointing = e.type === "contextmenu" || e.type === "click";
  const mx = pointing ? (e as MouseEvent).clientX ?? 0 : 0;
  const my = pointing ? (e as MouseEvent).clientY ?? 0 : 0;
  if (mx || my) return { x: mx, y: my };
  const r = rowEl?.getBoundingClientRect?.();
  return r ? { x: r.left + 12, y: r.bottom + 2 } : { x: 0, y: 0 };
}

/** Arm a menu just put on the atom: remember the row for dismiss's focus-
 *  return, keep the box fully on screen, and move focus to the first item
 *  once the atom's render microtask has run. Every open takes focus so a
 *  keyboard-opened menu is immediately operable (items sit at tabindex="-1",
 *  out of Tab's way by design). */
export function armContextMenu(rowEl: HTMLElement): void {
  contextMenuTriggerEl = rowEl;
  queueMicrotask(() => {
    const el = contextMenuEl;
    const menu = contextMenuAtom();
    if (el && menu) {
      // position:fixed, so the rect shares the viewport origin. Correct the
      // ANCHOR ON THE ATOM, not just the style: ContextMenu re-applies
      // style from state on every coalesced render, so a style-only nudge
      // jumps back offscreen on the next payload refresh. The style write
      // stays for a flash-free first frame.
      const r = el.getBoundingClientRect();
      const c = clampMenuAnchor(
        r.left,
        r.top,
        r.width,
        r.height,
        window.innerWidth,
        window.innerHeight,
      );
      if (c.left !== menu.x || c.top !== menu.y) {
        el.style.left = `${c.left}px`;
        el.style.top = `${c.top}px`;
        contextMenuAtom({ ...menu, x: c.left, y: c.top });
      }
    }
    contextMenuEl?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  });
}

// ── Shared row actions (copy toast, export) ────────────────────────────────

let copyToastTimer: ReturnType<typeof setTimeout> | null = null;

/** Ephemeral bottom-center toast (#copy-toast) -- deliberately NOT a
 *  transcript system message: a "Copied" bubble must not land in an open
 *  cold-log window. */
export function showCopyToast(text: string): void {
  let toast = document.getElementById("copy-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "copy-toast";
    toast.className = "copy-toast";
    // Polite live region: the toast is the only carrier of "Copied" /
    // "Copy failed" and the honest refusal lines, so readers need it.
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.classList.add("visible");
  if (copyToastTimer) clearTimeout(copyToastTimer);
  copyToastTimer = setTimeout(() => {
    toast?.classList.remove("visible");
    copyToastTimer = null;
  }, 1800);
}

export function copyRowValue(text: string, label: string): void {
  void copyText(text).then((ok) => {
    showCopyToast(ok ? `${label} copied` : "Copy failed: clipboard unavailable");
  });
}

/** Raw JSONL download through the /export route: a navigation cannot carry
 *  the token header, so it rides the query string (the route checks it with
 *  exactly the /verify validation); Content-Disposition makes the click
 *  download instead. */
function exportSessionLog(id: string): void {
  const a = document.createElement("a");
  a.href = `/export/${encodeURIComponent(id)}?token=${encodeURIComponent(getToken() ?? "")}`;
  a.download = `${id}.jsonl`;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Pin/Unpin toggle, one per row grammar, leading the menu. */
function pinMenuItem(id: string): ContextMenuItem {
  return {
    label: pinnedIdsAtom().has(id) ? "Unpin" : "Pin",
    onSelect: () => {
      togglePinned(id);
      dismissContextMenu();
    },
  };
}

/** Shared tail: copy id, copy path (hidden when the server omitted it), export. */
function rowMenuTail(id: string, logPath: string | undefined): ContextMenuItem[] {
  return [
    {
      label: "Copy session id",
      onSelect: () => {
        copyRowValue(id, "Session id");
        dismissContextMenu();
      },
    },
    ...(logPath
      ? [
          {
            label: "Copy log file path",
            onSelect: () => {
              copyRowValue(logPath, "Log file path");
              dismissContextMenu();
            },
          },
        ]
      : []),
    {
      label: "Export",
      onSelect: () => {
        exportSessionLog(id);
        dismissContextMenu();
      },
    },
  ];
}

export function onSessionMenu(
  e: MouseEvent | KeyboardEvent,
  s: SessionInfo,
  rowEl: HTMLElement,
  onStop: (sessionId: string) => void,
): void {
  const displayName = s.title || s.profile || "default";
  const isWorking = getChat()?.sessionWorkingMap.get(s.id) ?? false;
  const { x, y } = rowMenuPoint(e, rowEl);
  contextMenuAtom({
    x,
    y,
    items: [
      pinMenuItem(s.id),
      ...(isWorking
        ? [
            {
              label: "Stop",
              // Same availability and handler as the row's inline Stop (no
              // confirm): the chat cancel path plus the optimistic
              // working-flag clear.
              onSelect: () => {
                onStop(s.id);
                dismissContextMenu();
              },
            },
          ]
        : [
            {
              label: "Dismiss",
              // Idle rows only (working rows keep Stop above). Confirm: it
              // tears down a live agent; the log and the pin survive, the
              // row demotes to Recent Logs.
              onSelect: () => {
                if (
                  confirm(
                    `Dismiss session ${shortId(s.id)}? The live session closes; its log stays in Recent Logs.`,
                  )
                ) {
                  getChat()?.dismissSession(s.id);
                }
                dismissContextMenu();
              },
            },
          ]),
      ...rowMenuTail(s.id, s.logPath),
      {
        label: "Rename",
        onSelect: () => {
          const newName = prompt("Rename session:", displayName);
          if (newName !== null && newName.trim() !== "") {
            getChat()?.renameSession(s.id, newName.trim());
          }
          dismissContextMenu();
        },
      },
      {
        label: "Delete",
        danger: true,
        onSelect: () => {
          if (confirm(`Delete session ${shortId(s.id)}?`)) {
            getChat()?.deleteSession(s.id);
          }
          dismissContextMenu();
        },
      },
    ],
  });
  armContextMenu(rowEl);
}

export function onLogMenu(e: MouseEvent | KeyboardEvent, logId: string, rowEl: HTMLElement): void {
  const logPath = logsAtom().find((l) => l.id === logId)?.logPath;
  const { x, y } = rowMenuPoint(e, rowEl);
  contextMenuAtom({
    x,
    y,
    items: [
      pinMenuItem(logId),
      {
        label: "Resume",
        // Loads the log as a live session, keeps its id, no confirm.
        onSelect: () => {
          getChat()?.loadLog(logId);
          dismissContextMenu();
        },
      },
      ...rowMenuTail(logId, logPath),
      {
        label: "Delete",
        danger: true,
        onSelect: () => {
          if (confirm(`Delete log ${shortId(logId)}?`)) {
            getChat()?.deleteLog(logId);
          }
          dismissContextMenu();
        },
      },
    ],
  });
  armContextMenu(rowEl);
}

/** Row-press routing shared by the sidebar row and the menu's Open
 *  (openTargetFor decides): LIVE worker rows attach their session; SETTLED/
 *  DURABLE rows open the worker's durable log through viewLog; a row with
 *  nothing honest to open has its item hidden by the caller. */
export function openTaskRow(t: TaskInfoWire): void {
  const target = openTargetFor(t);
  if (target === null) return;
  if ("logId" in target) {
    // The app-side activeLogId rides onLogViewed, like any cold-row click.
    getChat()?.viewLog(target.logId);
    return;
  }
  // End any log browse in the same click: the header never carries both
  // labels, and the log row drops its highlight.
  if (activeLogIdAtom() !== null) clearLogView();
  // The subagent hint: if this attach fails, the pane owes the honest
  // fallback card, not a raw error bubble.
  getChat()?.switchSession(target.sessionId, { subagent: true });
}

/**
 * Subagent row menu: the SAME machinery as the session/log rows, with an
 * action set honest for a task row -- zero dead items. Open = exactly the
 * row-click action (hidden when openTargetFor has nothing); Cancel rides
 * only while live (taskInterrupt refuses non-active tasks).
 *
 * Log actions ride the SESSION idioms (a subagent's transcript IS a session
 * log): "Copy log file path" appears iff agentLogPath rode and "Export" iff
 * agentSessionId rode -- the rowMenuTail hidden-when-omitted rule, item by
 * item. Export is the existing /export/:id route keyed by that id (no new
 * endpoint). "Reveal run directory" appears iff runDir rode the feed
 * (workflow spawns only) -- absence IS the truthful treatment for an
 * inapplicable action. Queued (agent never built) hides both log items;
 * settled states keep them (the log persists past settle -- Export must
 * stay reachable to triage a failure).
 */
export function onSubagentMenu(
  e: MouseEvent | KeyboardEvent,
  t: TaskInfoWire,
  rowEl: HTMLElement,
  revealRunDir: (path: string) => void,
): void {
  const { x, y } = rowMenuPoint(e, rowEl);
  const live = t.status === "running" || t.status === "queued";
  // Narrow the optional fields once into consts: the spreads below build
  // closures, and a closure over `t.x` loses the truthiness narrowing.
  const workerSid = t.agentSessionId;
  const logPath = t.agentLogPath;
  const runDir = t.runDir;
  const openTarget = openTargetFor(t);
  contextMenuAtom({
    x,
    y,
    items: [
      ...(openTarget
        ? [
            {
              label: "Open",
              onSelect: () => {
                openTaskRow(t);
                dismissContextMenu();
              },
            },
          ]
        : []),
      {
        label: "Copy task id",
        onSelect: () => {
          copyRowValue(t.taskId, "Task id");
          dismissContextMenu();
        },
      },
      ...(logPath
        ? [
            {
              label: "Copy log file path",
              onSelect: () => {
                copyRowValue(logPath, "Log file path");
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(workerSid
        ? [
            {
              label: "Export",
              onSelect: () => {
                exportSessionLog(workerSid);
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(runDir
        ? [
            {
              label: "Reveal run directory",
              onSelect: () => {
                revealRunDir(runDir);
                dismissContextMenu();
              },
            },
          ]
        : []),
      ...(live
        ? [
            {
              label: "Cancel",
              // Confirm like the retired panel's Cancel (it tears down a
              // running agent); the stop is the server-validated
              // taskInterrupt, refusals land as taskControl notices.
              onSelect: () => {
                if (
                  confirm(
                    `Cancel subagent ${shortId(t.taskId)}? The task agent stops and the task is marked cancelled.`,
                  )
                ) {
                  getChat()?.interruptTask(t.taskId);
                }
                dismissContextMenu();
              },
            },
          ]
        : []),
    ],
  });
  armContextMenu(rowEl);
}

// Close the menu on any mousedown outside it. No deferral needed: the
// mousedown that opens a menu lands before contextMenuAtom is set, and a
// right-click elsewhere closes the old menu and reopens via contextmenu.
document.addEventListener("mousedown", (e: MouseEvent) => {
  if (!contextMenuAtom()) return;
  if (contextMenuEl && contextMenuEl.contains(e.target as Node)) return;
  dismissContextMenu();
});
