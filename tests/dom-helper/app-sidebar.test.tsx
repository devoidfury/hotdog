/// <reference lib="dom" />
// Sidebar glue, Recent Logs (window, delta frames) and context menus.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
  L1,
  SID,
  app,
  attach,
  clearSent,
  el,
  els,
  key,
  logRow,
  prepare,
  restoreGlobals,
  sent,
  sessionRow,
  sleep,
  store,
  tick,
  win,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── Sidebar glue ────────────────────────────────────────────────────────────

describe("sidebar glue", () => {
  it("the create button asks for a new session", async () => {
    clearSent();
    el("#new-session-btn").click();
    await tick();
    expect(sent("createSession")).toHaveLength(1);
  });

  it("clicking the attached row is a no-op; another row switches", async () => {
    await attach();
    clearSent();
    els(".session-item")[0]!.click();
    expect(sent("switchSession")).toHaveLength(0);

    ws.fireMessage({ type: "sessions", sessions: [sessionRow, { ...sessionRow, id: "s-ui-0002" }] });
    await tick();
    clearSent();
    els(".session-item")[1]!.click();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe("s-ui-0002");
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
  });

  it("a working row re-polls sessions and its Cancel sends the cancel", async () => {
    clearSent();
    ws.fireMessage({ type: "sessionState", sessionId: "s-other-1", key: "working", value: true });
    ws.fireMessage({ type: "sessions", sessions: [sessionRow, { ...sessionRow, id: "s-other-1" }] });
    await tick();
    expect(sent("listSessions").length).toBeGreaterThan(0); // workingMapChange re-poll
    clearSent();
    els(".session-cancel-btn")[0]!.click();
    const [c] = sent<{ sessionId: string }>("cancel");
    expect(c?.sessionId).toBe("s-other-1");
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
  });

  it("the log menu's Resume loads the log as a session", async () => {
    // The inline card Resume was retired (owner 2026-11-09); this is now
    // the only resume path, so the menu item carries the old pin.
    clearSent();
    els(".log-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Resume")!.click();
    await tick();
    expect(sent<{ logId: string }>("loadLog")[0]?.logId).toBe(L1);
    expect(document.querySelector(".context-menu")).toBeNull(); // dismissed after pick
  });

  it("the fence strip acts for the attached worker posture", async () => {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: SID,
      profile: "manager",
      title: null,
      currentModel: "m1",
      models: ["m1"],
      toolExec: "worker (fence: bwrap)",
    });
    await tick();
    clearSent();
    app.confirmSeen = [];
    el("#tool-exec-status").click(); // first click: arm
    expect(sent("execFence")).toEqual([]);
    el("#tool-exec-status").click(); // second click: commit
    expect(app.confirmSeen).toEqual([]); // the arm replaced the dialog
    expect(sent("execFence")).toEqual([{ type: "execFence", sessionId: SID, policy: "off" }]);

    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "toolExec", value: "worker (fence: off)" });
    await tick();
    clearSent();
    el("#tool-exec-status").click(); // off -> probe needs no confirm
    expect(sent("execFence")).toEqual([{ type: "execFence", sessionId: SID, policy: "probe" }]);
  });
});

// ── Sidebar resize ──────────────────────────────────────────────────────────

describe("sidebar resize", () => {
  const handle = () => {
    const h = el("#sidebar-resize");
    const any = h as unknown as Record<string, unknown>;
    any.offsetParent ??= {};
    any.setPointerCapture ??= () => {};
    return h;
  };

  const ariaNow = () => el("#sidebar-resize").getAttribute("aria-valuenow");

  it("drag updates the CSS var live and persists on release", async () => {
    handle();
    handle().dispatchEvent({ type: "pointerdown", pointerId: 1, clientX: 300, currentTarget: handle() } as unknown as Event);
    expect(document.body.classList.contains("sidebar-resizing")).toBe(true);
    handle().dispatchEvent({ type: "pointermove", pointerId: 1, clientX: 330, currentTarget: handle() } as unknown as Event);
    const docStyle = (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style;
    expect(docStyle.getPropertyValue("--sidebar-width")).toBe("330px");
    handle().dispatchEvent({ type: "pointerup", pointerId: 1, clientX: 330, currentTarget: handle() } as unknown as Event);
    expect(document.body.classList.contains("sidebar-resizing")).toBe(false);
    expect(store.get("hotdog.sidebarWidth")).toBe("330");
    await tick();
  });

  it("moves/ends from a different pointer are ignored", () => {
    handle();
    handle().dispatchEvent({ type: "pointermove", pointerId: 99, clientX: 500, currentTarget: handle() } as unknown as Event);
    handle().dispatchEvent({ type: "pointerup", pointerId: 99, currentTarget: handle() } as unknown as Event);
    // (no drag active for id 99: nothing threw, width unchanged)
    const docStyle = (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style;
    expect(docStyle.getPropertyValue("--sidebar-width")).toBe("330px");
  });

  it("keys step and jump to the clamp limits; unrelated keys do nothing", async () => {
    key(el("#sidebar-resize"), "ArrowRight", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("346");
    key(el("#sidebar-resize"), "ArrowLeft", { shiftKey: true, currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("298");
    key(el("#sidebar-resize"), "End", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("720"); // End names the static 780; the 0.6x1200 viewport cap binds first
    key(el("#sidebar-resize"), "Home", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("200");
    key(el("#sidebar-resize"), "a", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("200");
    expect(store.get("hotdog.sidebarWidth")).toBe("200");
    await tick();
  });

  it("double-click resets to the default and forgets the stored width", () => {
    el("#sidebar-resize").dispatchEvent({ type: "dblclick", currentTarget: el("#sidebar-resize") } as unknown as Event);
    const docStyle = (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style;
    expect(docStyle.getPropertyValue("--sidebar-width")).toBe("300px");
    expect(store.has("hotdog.sidebarWidth")).toBe(false);
  });

  it("the 0.6 viewport fraction binds, and a wide viewport lifts End to the new static max", () => {
    // Wide screen: 0.6*2000 = 1200 sits above the static 780, so End reaches it.
    win.innerWidth = 2000;
    key(el("#sidebar-resize"), "End", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("780");
    // Back on the stubbed 1200 viewport the fraction caps again (min(780, 720)).
    win.innerWidth = 1200;
    key(el("#sidebar-resize"), "End", { currentTarget: el("#sidebar-resize") });
    expect(ariaNow()).toBe("720");
    // Leave the panel at the default for the rest of the suite (also forgets).
    el("#sidebar-resize").dispatchEvent({ type: "dblclick", currentTarget: el("#sidebar-resize") } as unknown as Event);
    expect(ariaNow()).toBe("300");
  });

  it("a hidden handle (mobile drawer) is inert", () => {
    const h = el("#sidebar-resize");
    (h as unknown as Record<string, unknown>).offsetParent = null;
    h.dispatchEvent({ type: "pointerdown", pointerId: 7, clientX: 0, currentTarget: h } as unknown as Event);
    expect(document.body.classList.contains("sidebar-resizing")).toBe(false);
    delete (h as unknown as Record<string, unknown>).offsetParent;
  });
});

// ── Recent Logs: collapse + vertical resize ────────────────────────────────
// The same seam, one axis over, driven through the mounted app: the titlebar
// rides the list's TOP edge, so the pointer and the height move opposite ways
// (drag up = taller). Keys: ArrowUp grows. Storage rides its own two keys, and
// the collapse button owns its own gestures.

const logsBar = () => {
  const b = el(".sidebar-header-secondary");
  const any = b as unknown as Record<string, unknown>;
  any.offsetParent ??= {};
  any.setPointerCapture ??= () => {};
  return b;
};
const logsHeightVar = (): string =>
  (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style.getPropertyValue(
    "--logs-height",
  );
const logsPointer = (type: string, over: Record<string, unknown> = {}): void => {
  const b = logsBar();
  b.dispatchEvent({ type, currentTarget: b, ...over } as unknown as Event);
};
const logsAria = (): string | null => el(".sidebar-header-secondary").getAttribute("aria-valuenow");

describe("Recent Logs section", () => {
  it("the titlebar starts as the handle and the chevron starts expanded", () => {
    expect(logsAria()).toBe("240");
    expect(el(".sidebar-header-secondary").getAttribute("role")).toBe("separator");
    expect(el("#logs-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(el("#sidebar").classList.contains("logs-collapsed")).toBe(false);
  });

  it("dragging the titlebar UP grows the list, release persists", () => {
    logsPointer("pointerdown", { pointerId: 1, clientY: 500 });
    expect(document.body.classList.contains("logs-resizing")).toBe(true);
    logsPointer("pointermove", { pointerId: 1, clientY: 460 });
    expect(logsHeightVar()).toBe("280px"); // 240 + (500 - 460): near-edge, so up grows
    expect(store.has("hotdog.logsHeight")).toBe(false); // nothing written mid-drag
    logsPointer("pointerup", { pointerId: 1, clientY: 460 });
    expect(document.body.classList.contains("logs-resizing")).toBe(false);
    expect(store.get("hotdog.logsHeight")).toBe("280");
    expect(logsAria()).toBe("280");
  });

  it("dragging DOWN shrinks it, and the clamp floor holds", () => {
    logsPointer("pointerdown", { pointerId: 2, clientY: 460 });
    logsPointer("pointermove", { pointerId: 2, clientY: 520 });
    expect(logsHeightVar()).toBe("220px");
    logsPointer("pointermove", { pointerId: 2, clientY: 5000 });
    expect(logsHeightVar()).toBe("96px"); // LOGS_MIN_HEIGHT
    logsPointer("pointerup", { pointerId: 2, clientY: 5000 });
    expect(store.get("hotdog.logsHeight")).toBe("96");
  });

  it("keys resize it (ArrowUp grows) and Home/End clamp; the reset forgets", async () => {
    logsBar().dispatchEvent({ type: "dblclick", currentTarget: logsBar() } as unknown as Event);
    expect(logsHeightVar()).toBe("240px");
    expect(store.has("hotdog.logsHeight")).toBe(false);
    key(logsBar(), "ArrowUp", { currentTarget: logsBar() });
    expect(logsAria()).toBe("256");
    key(logsBar(), "ArrowDown", { shiftKey: true, currentTarget: logsBar() });
    expect(logsAria()).toBe("208");
    key(logsBar(), "End", { currentTarget: logsBar() });
    expect(logsAria()).toBe("680"); // min(900, stubbed 900 - LOGS_VIEWPORT_RESERVE 220)
    key(logsBar(), "Home", { currentTarget: logsBar() });
    expect(logsAria()).toBe("96");
    key(logsBar(), "a", { currentTarget: logsBar() });
    expect(logsAria()).toBe("96");
    expect(store.get("hotdog.logsHeight")).toBe("96");
    logsBar().dispatchEvent({ type: "dblclick", currentTarget: logsBar() } as unknown as Event);
    expect(logsHeightVar()).toBe("240px");
    expect(store.has("hotdog.logsHeight")).toBe(false);
    await tick();
  });

  it("the chevron collapses the section and keeps the height the user left", async () => {
    logsPointer("pointerdown", { pointerId: 3, clientY: 300 });
    logsPointer("pointermove", { pointerId: 3, clientY: 268 });
    logsPointer("pointerup", { pointerId: 3, clientY: 268 });
    expect(store.get("hotdog.logsHeight")).toBe("272");
    el("#logs-toggle").click();
    await tick();
    expect(el("#sidebar").classList.contains("logs-collapsed")).toBe(true);
    expect(el("#logs-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(store.get("hotdog.logsCollapsed")).toBe("1");
    // A collapsed section has no height to drag: the gestures are inert.
    logsPointer("pointerdown", { pointerId: 4, clientY: 300 });
    expect(document.body.classList.contains("logs-resizing")).toBe(false);
    key(logsBar(), "ArrowUp", { currentTarget: logsBar() });
    expect(logsAria()).toBeNull(); // the handle semantics are gone while collapsed
    expect(store.get("hotdog.logsHeight")).toBe("272");
    // Expand: the user's height rides along (the var was never touched).
    el("#logs-toggle").click();
    await tick();
    expect(el("#sidebar").classList.contains("logs-collapsed")).toBe(false);
    expect(logsAria()).toBe("272");
    expect(logsHeightVar()).toBe("272px");
    expect(store.get("hotdog.logsCollapsed")).toBe("0");
    // Leave the section as the app shipped it for the suites below.
    logsBar().dispatchEvent({ type: "dblclick", currentTarget: logsBar() } as unknown as Event);
    expect(logsHeightVar()).toBe("240px");
  });

  it("a gesture on the chevron is never a drag or a reset", () => {
    const toggle = el("#logs-toggle");
    toggle.dispatchEvent({ type: "pointerdown", pointerId: 5, clientY: 300, currentTarget: toggle } as unknown as Event);
    expect(document.body.classList.contains("logs-resizing")).toBe(false);
    toggle.dispatchEvent({ type: "dblclick", currentTarget: toggle } as unknown as Event);
    expect(logsHeightVar()).toBe("240px");
  });

  it("a cold search hit reveals a collapsed list before scrolling to the row", async () => {
    // scrollHitIntoView has no scroll box to reveal a row in while the section
    // is collapsed, so onActivateHit expands it first (the height the user left
    // rides along untouched).
    el("#logs-toggle").click();
    await tick();
    expect(el("#sidebar").classList.contains("logs-collapsed")).toBe(true);

    el("#search-btn").click();
    await tick();
    const input = el("#search-input");
    (input as unknown as { value: string }).value = "needle";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    await sleep(300); // the search debounce
    const [req] = sent<{ requestId: number }>("searchLogs");
    expect(req?.requestId).toBeNumber();
    ws.fireMessage({
      type: "searchResults",
      requestId: req!.requestId,
      query: "needle",
      results: [{ logId: L1, lastActivityAt: 2, matchCount: 1, profile: "manager", live: false, snippets: ["a needle line"] }],
    });
    await tick();
    el(".search-hit").click();
    await tick();
    expect(el("#sidebar").classList.contains("logs-collapsed")).toBe(false);
    expect(el("#logs-toggle").getAttribute("aria-expanded")).toBe("true");
    const row = els(".log-item").find((r) => r.getAttribute("data-sid") === L1);
    expect(row).toBeDefined();
    expect((row as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls).toEqual([{ block: "nearest" }]);
    // Revealing is a collapse-flag write only: the height the user left (here,
    // none) is never rewritten, and the section stays expanded below.
    expect(store.has("hotdog.logsHeight")).toBe(false);
    expect(store.get("hotdog.logsCollapsed")).toBe("0");
  });
});

// ── RECENT LOGS lazy window (older pages on the bottom edge) ───────────────

describe("Recent Logs lazy window: older pages on the bottom edge", () => {
  const winRow = (id: string, ts: number, extra: Record<string, unknown> = {}) => ({
    id,
    createdAt: ts,
    lastActivityAt: ts,
    messageCount: 1,
    ...extra,
  });
  const logIds = (): string[] => els("#log-list .log-item").map((r) => r.getAttribute("data-sid") ?? "");
  const setScroll = (scrollTop: number): void => {
    const list = el("#log-list") as unknown as { scrollTop: number; clientHeight: number; scrollHeight: number };
    list.scrollTop = scrollTop;
    list.clientHeight = 240;
    list.scrollHeight = 1000; // 150px band starts at scrollTop 610
  };
  const fireScroll = (): void => {
    el("#log-list").dispatchEvent(new Event("scroll"));
  };

  async function baseFrame(): Promise<void> {
    ws.fireMessage({
      type: "logsListed",
      logs: [winRow("lw-1", 300), winRow("lw-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "lw-2" },
      pinnedLogs: [winRow("lw-9", 50, { pinned: true })],
    });
    await tick();
  }

  it("the base frame renders head + pinnedLogs (deduped, pinned floats up)", async () => {
    await attach();
    await baseFrame();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2"]);
    // The pinned tail row carries the real pin mark and floats above the
    // day rows (sortPinned): proof pinnedLogs merged into the list, not
    // just rendered from a side channel.
    const pinnedRow = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "lw-9")!;
    expect(pinnedRow.querySelector(".row-pin")).toBeTruthy();
  });

  it("mid-list scroll fires nothing; bottom edge fires ONE loadOlderLogs; a second edge while in flight is inert", async () => {
    clearSent();
    setScroll(0);
    fireScroll();
    expect(sent("loadOlderLogs")).toHaveLength(0);
    setScroll(900);
    fireScroll();
    const reqs = sent<{ requestId: number; olderThan: unknown }>("loadOlderLogs");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.olderThan).toEqual({ lastActivityAt: 200, id: "lw-2" });
    fireScroll(); // in flight: the once-per-gap guard holds
    expect(sent("loadOlderLogs")).toHaveLength(1);
  });

  it("a stale requestId drops; the matching page appends and dedupes; the cursor re-attests; a refusal frees the slot", async () => {
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid + 50, // a frame from a superseded request
      logs: [winRow("lw-ghost", 99)],
      hasOlder: true,
    });
    await tick();
    expect(logIds()).not.toContain("lw-ghost");
    fireScroll(); // still the same request in flight (stale reply changed nothing)
    expect(sent("loadOlderLogs")).toHaveLength(1);

    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [winRow("lw-3", 150), winRow("lw-1", 300)], // lw-1 repeats the head
      hasOlder: true,
      olderCursor: { lastActivityAt: 150, id: "lw-3" },
    });
    await tick();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2", "lw-3"]); // dup dropped, server order kept

    clearSent();
    setScroll(900);
    fireScroll();
    const req2 = sent<{ requestId: number; olderThan: unknown }>("loadOlderLogs")[0]!;
    expect(req2.olderThan).toEqual({ lastActivityAt: 150, id: "lw-3" }); // the PAGE's cursor, not the base one
    // Honest refusal: no rows, slot freed -- the next bottom edge retries.
    ws.fireMessage({ type: "loadOlderLogsResult", requestId: req2.requestId, error: "boom" });
    await tick();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2", "lw-3"]);
    fireScroll();
    expect(sent("loadOlderLogs")).toHaveLength(2);
    // Settle this one with a real last page (held rows: lw-3, lw-4).
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: sent<{ requestId: number }>("loadOlderLogs")[1]!.requestId,
      logs: [winRow("lw-4", 100)],
      hasOlder: false,
    });
    await tick();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2", "lw-3", "lw-4"]);
  });

  it("the base frame reconciles the held pages: fresh copies win, LIVE ids drop, deleted ids never resurrect", async () => {
    // lw-4 went LIVE (another tab hit Continue): the cold list must not
    // keep its held page copy.
    ws.fireMessage({
      type: "sessions",
      sessions: [sessionRow, { id: "lw-4", createdAt: 100, lastActivityAt: 100, connectedClients: 1 }],
    });
    await baseFrame();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2", "lw-3"]); // live id gone, unpinned held row kept
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    // lw-3 (a held page row) dies: logDeleted prunes the hold, so the next
    // base frame cannot resurrect it from memory.
    clearSent();
    ws.fireMessage({ type: "logDeleted", logId: "lw-3" });
    await tick();
    await baseFrame();
    expect(logIds()).toEqual(["lw-9", "lw-1", "lw-2"]);
    expect(sent("listLogs").length).toBeGreaterThan(0); // the existing refresh idiom still runs
  });

  it("a cold pin unpinned elsewhere loses its seat AND its mark: pinnedLogs is the complete attestation", async () => {
    await baseFrame(); // pins lw-9 via pinnedLogs
    expect(logIds()).toContain("lw-9");
    // Another tab unpinned it: the frame ships no pinnedLogs and lw-9 sits
    // past the head -- silence means gone: a windowed attestation carries no
    // unpinned flag for rows it omits.
    ws.fireMessage({
      type: "logsListed",
      logs: [winRow("lw-1", 300), winRow("lw-2", 200)],
      hasOlder: false,
    });
    await tick();
    expect(logIds()).not.toContain("lw-9");
    // And the mark itself: ship the row back INSIDE the head unpinned -- a
    // lingering pinnedIdsAtom entry would badge it and float it up.
    ws.fireMessage({
      type: "logsListed",
      logs: [winRow("lw-1", 300), winRow("lw-9", 50, { pinned: false }), winRow("lw-2", 200)],
      hasOlder: false,
    });
    await tick();
    const row9 = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "lw-9")!;
    expect(row9).toBeTruthy();
    expect(row9.querySelector(".row-pin")).toBeNull();
  });

  it("an unattested mark dies while its row is OFF-screen, so a later page row rides plain", async () => {
    await baseFrame(); // lw-9 pinned via pinnedLogs; cursor at lw-2
    expect(logIds()).toContain("lw-9");
    // Unpinned elsewhere: the frame neither ships lw-9 nor attests it, and
    // the row is gone from the list -- a sweep over VISIBLE rows would leave
    // the mark orphaned, so the sweep runs over all marks.
    ws.fireMessage({
      type: "logsListed",
      logs: [winRow("lw-1", 300), winRow("lw-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "lw-2" },
    });
    await tick();
    expect(logIds()).not.toContain("lw-9");
    // The page now ships lw-9 unpinned (its ts sits below the cursor): plain
    // row at the tail, no badge, no float above the day rows.
    clearSent();
    setScroll(900);
    fireScroll();
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [winRow("lw-9", 50, { pinned: false })],
      hasOlder: false,
    });
    await tick();
    const ids = logIds();
    expect(ids[0]).not.toBe("lw-9");
    const row9 = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "lw-9")!;
    expect(row9).toBeTruthy();
    expect(row9.querySelector(".row-pin")).toBeNull();
    ws.fireMessage({ type: "logDeleted", logId: "lw-9" }); // clear the held row for the suites below
    await tick();
  });

  it("an older page lands at its comparator place, not the tail: an older pinned row keeps its seat", async () => {
    ws.fireMessage({
      type: "logsListed",
      logs: [winRow("lp-1", 300)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 300, id: "lp-1" },
      pinnedLogs: [winRow("lp-p", 170, { pinned: true })],
    });
    await tick();
    clearSent();
    setScroll(900);
    fireScroll();
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [winRow("lp-2", 200), winRow("lp-3", 150)],
      hasOlder: false,
    });
    await tick();
    expect(logIds()).toEqual(["lp-p", "lp-1", "lp-2", "lp-3"]); // the float hides the merge
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    // Raw order: the page row NEWER than the pinned row slots above its seat;
    // a tail append (or a head re-anchor) buries it under rows older still.
    expect(logIds()).toEqual(["lp-1", "lp-2", "lp-p", "lp-3"]);
    // No held rows leak into the suites below.
    ws.fireMessage({ type: "logDeleted", logId: "lp-2" });
    ws.fireMessage({ type: "logDeleted", logId: "lp-3" });
    await tick();
  });

  it("a search hit OUTSIDE the window still opens (viewLog by id); the absent row no-ops and focus falls to the chip", async () => {
    clearSent();
    el("#search-btn").click();
    await tick();
    const input = el("#search-input");
    (input as unknown as { value: string }).value = "needle";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    await sleep(300); // the search debounce
    const [req] = sent<{ requestId: number }>("searchLogs");
    ws.fireMessage({
      type: "searchResults",
      requestId: req!.requestId,
      query: "needle",
      results: [{ logId: "lw-remote", lastActivityAt: 2, matchCount: 1, live: false, snippets: ["a needle line"] }],
    });
    await tick();
    el(".search-hit").click();
    await tick();
    // The read opens regardless of the window (the list hides, the log
    // stays addressable), and the missing sidebar row is a silent no-op
    // (scrollHitIntoView) -- focus falls back to the chip, nothing throws.
    expect(sent<{ logId: string }>("viewLog").some((m) => m.logId === "lw-remote")).toBe(true);
    expect(document.activeElement).toBe(el("#search-btn") as unknown as Element);
    expect(logIds()).not.toContain("lw-remote");

    // Leave the lists as the suites below expect.
    ws.fireMessage({ type: "logDeleted", logId: "lw-9" }); // drops its pin mark too
    await tick();
    ws.fireMessage({ type: "logsListed", logs: [logRow] });
    await tick();
    expect(logIds()).toEqual([L1]);
  });
});

// ── RECENT LOGS delta refreshes: gen watermark + targeted pushes ────────────
// The server posts two LOGS_LISTED postures (full / full:false) stamped with
// a "<boot>-<counter>" membership gen, plus the targeted logRowAdded /
// logRowRemoved pushes (+1 each) and the complete-set logPins frame. This
// section pins the client half: the watermark-gated delta PREPEND (seam held
// intact), the traceable full re-attest on a mismatch (exactly ONE bare
// listLogs, no `since`), the mid-list insert of an old-ts demote, the
// prune-through-held-pages with the value-based seam still walking, and the
// wholesale pin re-derive (off-screen marks included). Every delta posture
// also fires WITH the complete pinnedLogs: a re-shipped pinned row replaces
// its held row IN PLACE and never re-anchors at the head, because the merged
// total DESC order is what the mid-list INSERT reads. The pinned float hides
// that order in the render, so the raw-order assertions lift the mark with an
// empty logPins frame first.

describe("Recent Logs delta refreshes: gen watermark and targeted pushes", () => {
  const dRow = (id: string, ts: number, extra: Record<string, unknown> = {}) => ({
    id,
    createdAt: ts,
    lastActivityAt: ts,
    messageCount: 1,
    ...extra,
  });
  const logIds = (): string[] => els("#log-list .log-item").map((r) => r.getAttribute("data-sid") ?? "");
  const setScroll = (scrollTop: number): void => {
    const list = el("#log-list") as unknown as { scrollTop: number; clientHeight: number; scrollHeight: number };
    list.scrollTop = scrollTop;
    list.clientHeight = 240;
    list.scrollHeight = 1000; // 150px band starts at scrollTop 610
  };
  const fireScroll = (): void => {
    el("#log-list").dispatchEvent(new Event("scroll"));
  };

  it("a delta PREPENDS with the seam held; a gen mismatch re-attests full, exactly once", async () => {
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("dl-1", 300), dRow("dl-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "dl-2" },
      gen: "b-1",
    });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2"]);

    // Delta (gen continues at +0): strictly-newer rows PREPEND; the held
    // paging seam is untouched (the frame ships none) -- proof: the bottom
    // edge still pages from the BASE frame's cursor.
    ws.fireMessage({ type: "logsListed", full: false, logs: [dRow("dl-3", 400)], gen: "b-1" });
    await tick();
    expect(logIds()).toEqual(["dl-3", "dl-1", "dl-2"]);
    clearSent();
    setScroll(900);
    fireScroll();
    const reqs = sent<{ requestId: number; olderThan: unknown }>("loadOlderLogs");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.olderThan).toEqual({ lastActivityAt: 200, id: "dl-2" });
    ws.fireMessage({ type: "loadOlderLogsResult", requestId: reqs[0]!.requestId, logs: [], hasOlder: false });
    await tick();

    // Mismatched delta (gen jumped): dropped -- and it triggers ONE bare
    // listLogs (no `since`): the traceable re-attest.
    clearSent();
    ws.fireMessage({ type: "logsListed", full: false, logs: [dRow("dl-4", 500)], gen: "b-9" });
    await tick();
    expect(logIds()).not.toContain("dl-4");
    let bare = sent("listLogs");
    expect(bare).toHaveLength(1);
    expect(bare[0]).toEqual({ type: "listLogs" }); // no since: full frame demanded
    // A second mismatch while the re-attest is pending does NOT spam.
    ws.fireMessage({ type: "logRowAdded", row: dRow("dl-5", 600), gen: "b-9" });
    await tick();
    expect(sent("listLogs")).toHaveLength(1);
    expect(logIds()).not.toContain("dl-5");

    // The full frame settles it (watermark adopted, pending freed), and a
    // later delta continues from the new gen.
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("dl-4", 500), dRow("dl-3", 400), dRow("dl-1", 300), dRow("dl-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "dl-2" },
      gen: "b-9",
    });
    await tick();
    expect(logIds()).toEqual(["dl-4", "dl-3", "dl-1", "dl-2"]);
    ws.fireMessage({ type: "logsListed", full: false, logs: [dRow("dl-6", 700)], gen: "b-9" });
    await tick();
    expect(logIds()).toEqual(["dl-6", "dl-4", "dl-3", "dl-1", "dl-2"]);

    // With a held watermark the app's refresh idiom carries `since` (the
    // newest held row) -- delta cost on a quiet store.
    clearSent();
    ws.fireMessage({ type: "logDeleted", logId: "dl-gone" });
    await tick();
    const refresh = sent<{ type: string; since?: unknown }>("listLogs");
    expect(refresh).toHaveLength(1);
    expect(refresh[0]!.since).toEqual({ lastActivityAt: 700, id: "dl-6" });
  });

  it("a delta re-shipping an OLDER pinned tail row keeps the merged list total DESC; the next push inserts mid-list", async () => {
    // Base [a(300), b(200)] with a pinned tail p(50): a pin below the head is
    // what pins are for, and the delta contract ships EVERY pinned cold row
    // with every frame, older-than-cursor included.
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("jd-a", 300), dRow("jd-b", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "jd-b" },
      pinnedLogs: [dRow("jd-p", 50, { pinned: true })],
      gen: "jd-1",
    });
    await tick();
    expect(logIds()).toEqual(["jd-p", "jd-a", "jd-b"]); // the float, not the merge order
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [dRow("jd-d", 400)],
      pinnedLogs: [dRow("jd-p", 50, { pinned: true })],
      gen: "jd-1",
    });
    await tick();
    expect(logIds()).toEqual(["jd-p", "jd-d", "jd-a", "jd-b"]);
    // The merged order the push walks, stated raw: lift the mark and the rows
    // read the comparator's order -- d, a, b, p, never d, p, a, b.
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["jd-d", "jd-a", "jd-b", "jd-p"]);
    // The targeted demote on top of that list: r(250) INSERTS between
    // a(300) and b(200) -- the insert walks the merged comparator order,
    // so the pinned float above must not pull it to the head.
    ws.fireMessage({ type: "logPins", pinnedIds: ["jd-p"] });
    ws.fireMessage({ type: "logRowAdded", row: dRow("jd-r", 250), gen: "jd-2" });
    await tick();
    expect(logIds()).toEqual(["jd-p", "jd-d", "jd-a", "jd-r", "jd-b"]);
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["jd-d", "jd-a", "jd-r", "jd-b", "jd-p"]);
  });

  it("a re-shipped held row replaces IN PLACE: one slot, the fresh copy's data and position", async () => {
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("jp-a", 300), dRow("jp-b", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "jp-b" },
      pinnedLogs: [dRow("jp-p", 50, { pinned: true })],
      gen: "jp-1",
    });
    await tick();
    // A ZERO-row delta (the quiet refresh a log view sends when nothing is
    // newer) still carries the complete pinnedLogs -- and p's attested ts has
    // moved to 250, so the position re-derives from the fresh data.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [],
      pinnedLogs: [dRow("jp-p", 250, { pinned: true, messageCount: 7 })],
      gen: "jp-1",
    });
    await tick();
    expect(logIds().filter((id) => id === "jp-p")).toHaveLength(1); // re-attested, never duplicated
    const rowP = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "jp-p")!;
    expect(rowP.querySelector(".row-metric")!.textContent).toBe("7 msgs"); // the fresh copy won
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["jp-a", "jp-p", "jp-b"]); // its seat came from the fresh ts
  });

  it("every delta posture with the complete pinnedLogs: prepend, whole-frame drop, settle, quiet re-attest", async () => {
    // Head + pinned tail + a HELD page: the pin's seat sits below the seam,
    // exactly where a real old pin lives.
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("jq-1", 300), dRow("jq-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "jq-2" },
      pinnedLogs: [dRow("jq-p", 50, { pinned: true })],
      gen: "q-1",
    });
    await tick();
    clearSent();
    setScroll(900);
    fireScroll();
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [dRow("jq-old", 120)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 120, id: "jq-old" },
    });
    await tick();
    expect(logIds()).toEqual(["jq-p", "jq-1", "jq-2", "jq-old"]);
    // (1) strictly-newer delta WITH pinnedLogs: prepend; the pin keeps its
    // tail seat and the value-based seam still walks from the held page.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [dRow("jq-new", 400)],
      pinnedLogs: [dRow("jq-p", 50, { pinned: true })],
      gen: "q-1",
    });
    await tick();
    expect(logIds()).toEqual(["jq-p", "jq-new", "jq-1", "jq-2", "jq-old"]);
    // Raw order (the float hides the pin's seat): the re-shipped copy stayed
    // at the tail instead of re-anchoring behind the new head.
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["jq-new", "jq-1", "jq-2", "jq-old", "jq-p"]);
    ws.fireMessage({ type: "logPins", pinnedIds: ["jq-p"] });
    await tick();
    clearSent();
    setScroll(900);
    fireScroll();
    expect(sent<{ olderThan: unknown }>("loadOlderLogs")[0]!.olderThan).toEqual({ lastActivityAt: 120, id: "jq-old" });
    // (2) mismatched delta WITH pinnedLogs: dropped WHOLE -- no row, no pin
    // copy -- and exactly one bare re-attest.
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [dRow("jq-ghost", 500)],
      pinnedLogs: [dRow("jq-ghostpin", 60, { pinned: true })],
      gen: "q-7",
    });
    await tick();
    expect(logIds()).not.toContain("jq-ghost");
    expect(logIds()).not.toContain("jq-ghostpin");
    expect(sent("listLogs")).toHaveLength(1);
    expect(sent("listLogs")[0]).toEqual({ type: "listLogs" });
    // (3) the settling full frame re-ships the pin: seat holds, held page rides
    // below, the frame re-attests the seam.
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("jq-new", 400), dRow("jq-1", 300), dRow("jq-2", 200)],
      pinnedLogs: [dRow("jq-p", 50, { pinned: true })],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "jq-2" },
      gen: "q-7",
    });
    await tick();
    expect(logIds()).toEqual(["jq-p", "jq-new", "jq-1", "jq-2", "jq-old"]);
    // (4) quiet zero-row delta WITH pinnedLogs: nothing moves -- raw order
    // included, not just the floated render -- and no request.
    clearSent();
    ws.fireMessage({
      type: "logsListed",
      full: false,
      logs: [],
      pinnedLogs: [dRow("jq-p", 50, { pinned: true })],
      gen: "q-7",
    });
    await tick();
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["jq-new", "jq-1", "jq-2", "jq-old", "jq-p"]);
    expect(sent("listLogs")).toHaveLength(0);
    // The held page must not leak into the suites below.
    ws.fireMessage({ type: "logDeleted", logId: "jq-old" });
    await tick();
  });

  it("logRowAdded INSERTS by the DESC comparator (mid-list), dedupes re-adds, floats a pinned demote", async () => {
    ws.fireMessage({ type: "logsListed", logs: [dRow("dl-1", 300), dRow("dl-2", 200)], hasOlder: false, gen: "m-1" });
    await tick();
    // An old-ts demote lands between the 300 and the 200 row -- not at the
    // head, not at the tail.
    ws.fireMessage({ type: "logRowAdded", row: dRow("dl-mid", 250), gen: "m-2" });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-mid", "dl-2"]);
    // Re-added after a stale overlap: the fresh copy wins and the row rides
    // exactly once.
    ws.fireMessage({ type: "logRowAdded", row: dRow("dl-mid", 250, { messageCount: 2 }), gen: "m-3" });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-mid", "dl-2"]);
    // A dismissed row keeps its pin: the fresh flag re-attests the mark the
    // sessionDeleted notice dropped, and it floats above the day rows.
    ws.fireMessage({ type: "logRowAdded", row: dRow("dl-pin", 10, { pinned: true }), gen: "m-4" });
    await tick();
    expect(logIds()).toEqual(["dl-pin", "dl-1", "dl-mid", "dl-2"]);
    const pinnedRow = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "dl-pin")!;
    expect(pinnedRow.querySelector(".row-pin")).toBeTruthy();
  });

  it("logRowRemoved prunes the list AND held pages; the value-based seam keeps walking", async () => {
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("dl-1", 300), dRow("dl-2", 200)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 200, id: "dl-2" },
      gen: "r-1",
    });
    await tick();
    clearSent();
    setScroll(900);
    fireScroll();
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [dRow("dl-a", 150), dRow("dl-b", 100)],
      hasOlder: true,
      olderCursor: { lastActivityAt: 100, id: "dl-b" },
    });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2", "dl-a", "dl-b"]);
    // Removal inside the HELD pages: the row is gone from the render, and
    // the held copy cannot resurrect it on the next base frame.
    ws.fireMessage({ type: "logRowRemoved", sessionId: "dl-a", gen: "r-2" });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2", "dl-b"]);
    // Seam untouched by the removal: the bottom edge still pages from the
    // held VALUE cursor.
    clearSent();
    setScroll(900);
    fireScroll();
    const reqs = sent<{ requestId: number; olderThan: unknown }>("loadOlderLogs");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.olderThan).toEqual({ lastActivityAt: 100, id: "dl-b" });
    // Even removing the row the cursor NAMES cannot strand the walk: the
    // cursor is a value, not an index -- the in-flight page still lands.
    ws.fireMessage({ type: "logRowRemoved", sessionId: "dl-b", gen: "r-3" });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2"]);
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: reqs[0]!.requestId,
      logs: [dRow("dl-c", 50)],
      hasOlder: false,
    });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2", "dl-c"]);
    // Clean the held row out for the suites below.
    ws.fireMessage({ type: "logRowRemoved", sessionId: "dl-c", gen: "r-4" });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-2"]);
  });

  it("the logPins frame re-derives marks WHOLESALE, off-screen ids included", async () => {
    ws.fireMessage({
      type: "logsListed",
      logs: [dRow("dl-1", 300)],
      pinnedLogs: [dRow("dl-pin9", 50, { pinned: true })],
      hasOlder: true,
      olderCursor: { lastActivityAt: 300, id: "dl-1" },
      gen: "p-1",
    });
    await tick();
    expect(logIds()).toEqual(["dl-pin9", "dl-1"]);
    // Unpinned elsewhere: the complete set drops the id, so the mark dies
    // -- the row keeps its seat (rows are not the pins frame's business),
    // plain and un-floated.
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-pin9"]);
    const demoted = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "dl-pin9")!;
    expect(demoted.querySelector(".row-pin")).toBeNull();
    // Pinned elsewhere an id this tab does NOT hold: no row to mark yet,
    // but the mark set gains it -- when a later page ships the row, it
    // floats and badges from the mark, not from the page frame.
    ws.fireMessage({ type: "logPins", pinnedIds: ["dl-off9"] });
    await tick();
    expect(logIds()).toEqual(["dl-1", "dl-pin9"]);
    clearSent();
    setScroll(900);
    fireScroll();
    const rid = sent<{ requestId: number }>("loadOlderLogs")[0]!.requestId;
    ws.fireMessage({
      type: "loadOlderLogsResult",
      requestId: rid,
      logs: [dRow("dl-off9", 50)],
      hasOlder: false,
    });
    await tick();
    expect(logIds()).toEqual(["dl-off9", "dl-1", "dl-pin9"]);
    const offRow = els("#log-list .log-item").find((r) => r.getAttribute("data-sid") === "dl-off9")!;
    expect(offRow.querySelector(".row-pin")).toBeTruthy();
    // Leave the lists as the suites below expect.
    ws.fireMessage({ type: "logPins", pinnedIds: [] });
    ws.fireMessage({ type: "logDeleted", logId: "dl-off9" }); // drops the held copy too
    await tick();
    ws.fireMessage({ type: "logsListed", logs: [logRow] });
    await tick();
    expect(logIds()).toEqual([L1]);
  });
});

// ── Context menus ───────────────────────────────────────────────────────────

describe("context menus", () => {
  const menuButtons = () => els(".context-menu-item");

  it("session menu: rename through the prompt, delete & dismiss behind confirm", async () => {
    await attach();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    // Pin leads; the contextual action (Cancel while working, Dismiss when
    // idle), the copies and Export follow; Rename/Delete keep the bottom
    // slots. The fixture row carries no logPath, so "Copy log file path"
    // is hidden.
    expect(menuButtons().map((b) => b.textContent)).toEqual([
      "Pin",
      "Dismiss",
      "Copy session id",
      "Export",
      "Rename",
      "Delete",
    ]);

    clearSent();
    menuButtons().find((b) => b.textContent === "Rename")!.click();
    await tick();
    expect(sent<{ type: string; sessionId: string; newName: string }>("renameSession")[0]).toEqual({
      type: "renameSession",
      sessionId: SID,
      newName: "renamed",
    });
    expect(document.querySelector(".context-menu")).toBeNull(); // dismissed after pick

    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    clearSent();
    app.confirmAnswer = false;
    menuButtons().find((b) => b.textContent === "Delete")!.click();
    await tick();
    expect(sent("deleteSession")).toHaveLength(0);
    app.confirmAnswer = true;
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    menuButtons().find((b) => b.textContent === "Delete")!.click();
    await tick();
    expect(sent<{ sessionId: string }>("deleteSession")[0]?.sessionId).toBe(SID);

    // Dismiss is confirm-gated too (it tears down a live agent): refuse ->
    // nothing on the wire; accept -> the plain dismissSession frame.
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    clearSent();
    app.confirmAnswer = false;
    menuButtons().find((b) => b.textContent === "Dismiss")!.click();
    await tick();
    expect(sent("dismissSession")).toHaveLength(0);
    app.confirmAnswer = true;

    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    menuButtons().find((b) => b.textContent === "Dismiss")!.click();
    await tick();
    expect(sent<{ type: string; sessionId: string }>("dismissSession")[0]).toEqual({
      type: "dismissSession",
      sessionId: SID,
    });
    expect(document.querySelector(".context-menu")).toBeNull(); // dismissed after pick
  });

  it("an empty rename name changes nothing", async () => {
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    app.promptAnswer = "   ";
    clearSent();
    menuButtons().find((b) => b.textContent === "Rename")!.click();
    await tick();
    expect(sent("renameSession")).toHaveLength(0);
    app.promptAnswer = "renamed";
  });

  it("log menu deletes; deleting the viewed log exits log view", async () => {
    // Enter log view first.
    els(".log-item")[0]!.click();
    ws.fireMessage({ type: "logViewed", logId: L1, entries: [{ source: "prompt", content: "log line" }] });
    await tick();
    expect(el("#log-view-label")).toBeTruthy();

    els(".log-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    // Pin leads, then the Resume entry (the sole resume path since the
    // inline card button was retired 2026-11-09) and the shared tail;
    // Delete takes the bottom slot (no "Copy log file path": the fixture
    // log row omits it).
    expect(menuButtons().map((b) => b.textContent)).toEqual([
      "Pin",
      "Resume",
      "Copy session id",
      "Export",
      "Delete",
    ]);
    menuButtons().find((b) => b.textContent === "Delete")!.click();
    await tick();
    expect(sent<{ logId: string }>("deleteLog")[0]?.logId).toBe(L1);

    clearSent();
    ws.fireMessage({ type: "logDeleted", logId: L1 });
    await tick();
    // Active log vanished: log view exits (label gone) and the list refreshes.
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(sent("listLogs").length).toBeGreaterThan(0);
  });

  it("deleting the viewed log restores the live transcript (same exit as closing log view)", async () => {
    // Enter log view with a different log than the section fixture above.
    ws.fireMessage({
      type: "logsListed",
      logs: [logRow, { id: "l-doomed", createdAt: 1, lastActivityAt: 2, messageCount: 2 }],
    });
    await tick();
    // Cards show no ids: the doomed row is the list's second entry.
    const doomed = els(".log-item")[1]!;
    expect(doomed).toBeTruthy();
    doomed.click(); // onViewLog
    ws.fireMessage({
      type: "logViewed",
      logId: "l-doomed",
      entries: [{ source: "prompt", content: "gone-log line" }],
    });
    await tick();
    expect(el("#message-list").textContent).toContain("gone-log line");

    clearSent();
    ws.fireMessage({ type: "logDeleted", logId: "l-doomed" });
    await tick();
    // The restore path the normal exit uses: re-switch to the live session
    // (server replays) with the transcript cleared, never leaving the
    // deleted log on screen for live events to append beneath.
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe(SID);
    expect(document.querySelector("#log-view-label")).toBeNull();

    // The server's re-attach lands; live events render into the restored
    // transcript, and the dead log's entries are gone.
    ws.fireMessage({ type: "sessionCreated", sessionId: SID });
    ws.fireMessage({ type: "userMessage", sessionId: SID, content: "live tail" });
    await tick();
    const text = el("#message-list").textContent ?? "";
    expect(text).toContain("live tail");
    expect(text).not.toContain("gone-log line");

    // Leave the transcript clean-ish for the sections below.
    ws.fireMessage({ type: "logsListed", logs: [logRow] });
    await tick();
  });

  it("mousedown outside the menu dismisses it; inside does not", async () => {
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    menuButtons()[0]!.dispatchEvent({ type: "mousedown", target: menuButtons()[0] } as unknown as Event);
    await tick();
    expect(document.querySelector(".context-menu")).toBeTruthy();

    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();
    expect(document.querySelector(".context-menu")).toBeNull();
    // With no menu open, stray mousedowns are ignored (no crash).
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
  });

  it("Pin sends setPinned; the menu label follows the server payload flag", async () => {
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    const pin = menuButtons().find((b) => b.textContent === "Pin")!;
    expect(pin).toBeTruthy();
    clearSent();
    pin.click();
    await tick();
    // Optimistic flip out on the wire; localStorage is gone entirely.
    expect(sent<{ type: string; sessionId: string; pinned: boolean }>("setPinned")[0]).toEqual({
      type: "setPinned",
      sessionId: SID,
      pinned: true,
    });

    // The label follows the broadcast, not the click: only a sessions
    // payload carrying pinned:true moves the toggle to Unpin.
    ws.fireMessage({ type: "sessions", sessions: [{ ...sessionRow, pinned: true }] });
    await tick();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    const unpin = menuButtons().find((b) => b.textContent === "Unpin")!;
    expect(unpin).toBeTruthy();
    clearSent();
    unpin.click();
    await tick();
    expect(sent<{ type: string; sessionId: string; pinned: boolean }>("setPinned")[0]).toEqual({
      type: "setPinned",
      sessionId: SID,
      pinned: false,
    });

    // Reconcile the atom back to the plain fixture state.
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
  });

  it("the optimistic flip reverts when the server round-trip fails", async () => {
    // Pre-click state: the row is unpinned per the server's truth.
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
    expect(els(".session-item")[0]!.querySelector(".row-pin")).toBeNull();

    // Click Pin: the icon flips immediately, before any server reply.
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    clearSent();
    menuButtons().find((b) => b.textContent === "Pin")!.click();
    await tick();
    expect(sent("setPinned")).toHaveLength(1);
    expect(els(".session-item")[0]!.querySelector(".row-pin")).toBeTruthy();
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();

    // The round-trip FAILED: the reconcile payload disagrees with the flip
    // (server refused the id / lost the write / store reload says no). The
    // UI must snap back to the pre-click value -- flags on rows present in
    // the payload win outright (applyPinnedFlags).
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
    expect(els(".session-item")[0]!.querySelector(".row-pin")).toBeNull();

    // No ghost pin: the menu's label reads the same atom as the row icon,
    // so it offers Pin again, never a lingering Unpin.
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuButtons().find((b) => b.textContent === "Pin")).toBeTruthy();
    expect(menuButtons().find((b) => b.textContent === "Unpin")).toBeUndefined();
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();
  });

  it("payload flags hydrate pins; a dead row's pin is dropped, no client-side prune", async () => {
    // Another tab's pin arrives as a flagged row and drives this tab's menu.
    ws.fireMessage({ type: "sessions", sessions: [{ ...sessionRow, pinned: true }] });
    await tick();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuButtons().find((b) => b.textContent === "Unpin")).toBeTruthy();
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();

    // sessionDeleted drops the stale mark immediately (the server store is
    // already pruned by the delete handler); no list round-trip needed.
    ws.fireMessage({ type: "sessionDeleted", sessionId: SID });
    await tick();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuButtons().find((b) => b.textContent === "Pin")).toBeTruthy();
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();
  });

  it("menu Stop mirrors the row affordance: working-only, same cancel path", async () => {
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuButtons().map((b) => b.textContent)).toEqual([
      "Pin",
      "Stop",
      "Copy session id",
      "Export",
      "Rename",
      "Delete",
    ]);
    clearSent();
    menuButtons().find((b) => b.textContent === "Stop")!.click();
    await tick();
    // Same frame as the inline row Stop, no confirm on either.
    expect(sent<{ sessionId: string }>("cancel")[0]?.sessionId).toBe(SID);
    // Reset for the sections below.
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
  });

  it("Copy log file path appears when the row carries logPath", async () => {
    ws.fireMessage({
      type: "sessions",
      sessions: [{ ...sessionRow, logPath: "/srv/hotdog/sessions/s-ui-0001.jsonl" }],
    });
    await tick();
    els(".session-item")[0]!.dispatchEvent(new Event("contextmenu"));
    await tick();
    expect(menuButtons().map((b) => b.textContent)).toEqual([
      "Pin",
      "Dismiss",
      "Copy session id",
      "Copy log file path",
      "Export",
      "Rename",
      "Delete",
    ]);
    // Dismiss; later menus read the (restored) plain fixture again.
    document.dispatchEvent({ type: "mousedown", target: document.body } as unknown as Event);
    await tick();
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
  });
});

