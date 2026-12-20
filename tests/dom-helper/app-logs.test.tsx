/// <reference lib="dom" />
// Log-view controls, search peek, the fence matrix and header chips.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";

import { fenceArmAtom } from "@extensions/webui/ui/composer/composer.ts";

import { HIDE_THINKING_STORAGE_KEY } from "@extensions/webui/ui/thinking-pref.ts";
import {
  DEFAULT_THEME_ID,
  THEME_CUSTOM_STORAGE_KEY,
  THEME_REGISTRY,
  THEME_STORAGE_KEY,
  applyStoredTheme,
} from "@extensions/webui/ui/settings/theme-pref.ts";
import {
  L1,
  SID,
  activeRows,
  attach,
  clearSent,
  composerDisabled,
  el,
  els,
  g,
  key,
  prepare,
  restoreGlobals,
  sent,
  sentTypes,
  sleep,
  store,
  tick,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

describe("log-view controls", () => {
  it("viewing a log labels the header and disables the composer; close re-switches", async () => {
    await attach();
    clearSent();
    els(".log-item")[0]!.click();
    ws.fireMessage({ type: "logViewed", logId: L1, entries: [{ source: "prompt", content: "cold line" }] });
    await tick();
    expect(el("#log-view-label").textContent).toContain(L1.slice(0, 8));
    expect(el("#chat-input").hasAttribute("disabled")).toBe(true);
    expect(el("#message-list").textContent).toContain("cold line");

    clearSent();
    el("#close-log-view-btn").click();
    expect(sent<{ sessionId: string }>("switchSession")[0]?.sessionId).toBe(SID);
    await attach(); // server answers with the re-attach burst
    expect(el("#chat-input").hasAttribute("disabled")).toBe(false);
    expect(document.querySelector("#log-view-label")).toBeNull();
  });

  it("a viewed log seeds the run chip from a clean turn commit; anything else clears it", async () => {
    await attach();
    // Real durable shapes: a committed turn's tail is the turn_end record
    // (session-log's TURN_END hook), status "completed" -- never an
    // "assistant" source, which no log ever carries.
    ws.fireMessage({
      type: "logViewed",
      logId: L1,
      entries: [
        { source: "prompt", content: "cold" },
        { source: "turn_end", content: { status: "completed" } },
      ],
    });
    await tick();
    expect(el("#run-state-chip").getAttribute("data-state")).toBe("done");
    // A token_usage tail (turn open, or the log cut mid-turn) attests
    // nothing: the seeded glyph clears.
    ws.fireMessage({
      type: "logViewed",
      logId: L1,
      entries: [
        { source: "prompt", content: "cold" },
        { source: "token_usage", content: "" },
      ],
    });
    await tick();
    expect(el("#run-state-chip").textContent).toBe("");
    // A cancelled or error turn_end attests nothing either.
    ws.fireMessage({
      type: "logViewed",
      logId: L1,
      entries: [{ source: "turn_end", content: { status: "error" } }],
    });
    await tick();
    expect(el("#run-state-chip").textContent).toBe("");
    el("#close-log-view-btn").click();
    await attach();
    expect(el("#run-state-chip").textContent).toBe("");
  });
});

// ── Search hits peek (owner ruling 2026-11-18): read-only open, honest banner, explicit claim ──
// A click on a hit must NEVER silently re-attach the client (owner ruling 2026-11-18).
// A LIVE hit opens the named PEEKING state (viewLog read of the durable
// log; the socket keeps its session; the composer is locked; the banner
// names the subject and offers Take over + close); a COLD hit OBSERVES.
// The hit's query rides as the seek needle: a landed match gets the
// transient flash; a match the reachable history never ships is said so.

describe("search hits peek: read-only open, claim, honest seek", () => {
  const P1 = "s-peek-9001"; // a live session OTHER than the attached SID

  async function hitSearch(query: string, results: Array<Record<string, unknown>>): Promise<void> {
    el("#search-btn").click();
    await tick();
    const input = el("#search-input");
    (input as unknown as { value: string }).value = query;
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    clearSent();
    await sleep(300); // the search debounce
    const [req] = sent<{ requestId: number }>("searchLogs");
    ws.fireMessage({ type: "searchResults", requestId: req!.requestId, query, results });
    await tick();
  }

  it("a LIVE hit opens a read-only peek: viewLog read, ZERO attach frames", async () => {
    await attach();
    await hitSearch("needle", [
      { logId: P1, lastActivityAt: 2, matchCount: 1, profile: "other", live: true, snippets: ["a needle line"] },
    ]);
    el(".search-hit").click();
    await tick();
    // THE point: no silent attach; the peek rides the durable-log read.
    expect(sent("switchSession")).toHaveLength(0);
    expect(sent<{ logId: string }>("viewLog")[0]?.logId).toBe(P1);
    clearSent();
    ws.fireMessage({
      type: "logViewed",
      logId: P1,
      entries: [{ source: "prompt", content: "the needle line, rendered" }],
    });
    await tick();
    // Banner: the named state, the subject id, the read-only word, and
    // BOTH controls (claim + close).
    const label = el("#peek-view-label");
    expect(label.textContent).toContain(P1.slice(0, 8));
    expect(label.textContent).toContain("read only");
    expect(el("#peek-takeover-btn")).toBeTruthy();
    expect(el("#close-peek-view-btn")).toBeTruthy();
    // Composer locked; the pane shows the peeked transcript; the seek
    // LANDED on the matched row (flash + scroll) in the peeking pane.
    expect(composerDisabled()).toBe(true);
    expect((el("#input-area").getAttribute("class") ?? "")).toContain("read-only");
    expect(el("#message-list").textContent).toContain("the needle line, rendered");
    const flashed = document.querySelectorAll(".search-flash");
    expect(flashed).toHaveLength(1);
    expect(
      (flashed[0] as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls,
    ).toEqual([{ block: "center" }]);
    // Focus: the peek's arrival hands the claim the focus the chip held.
    expect(document.activeElement).toBe(el("#peek-takeover-btn"));
    // The manager did not move: its own row stays the highlighted session.
    expect(activeRows(".session-item")).toHaveLength(1);
  });

  it("Take over performs exactly ONE attach and restores the live composer", async () => {
    // Continues from the open peek above (ordered suite).
    clearSent();
    const claim = el("#peek-takeover-btn");
    claim.click();
    claim.click(); // a double-click cannot double-attach
    const sw = sent<{ sessionId: string }>("switchSession");
    expect(sw).toHaveLength(1);
    expect(sw[0]?.sessionId).toBe(P1);
    // The server answers the claim with the normal attach burst.
    ws.fireMessage({ type: "sessionCreated", sessionId: P1, profile: "other", title: null, currentModel: "m1", models: ["m1"] });
    ws.fireMessage({ type: "userMessage", content: "peeked hello now mine" });
    ws.fireMessage({ type: "sessionState", sessionId: P1, key: "cursor", value: 1 });
    await tick();
    expect(document.querySelector("#peek-view-label")).toBeNull();
    expect(composerDisabled()).toBe(false);
    expect(el("#message-list").textContent).toContain("peeked hello now mine");
  });

  it("a COLD hit observes with the honest state name and lands the match", async () => {
    await attach();
    await hitSearch("needle", [
      { logId: L1, lastActivityAt: 2, matchCount: 1, profile: "manager", live: false, snippets: ["a needle line"] },
    ]);
    el(".search-hit").click();
    await tick();
    expect(sent("switchSession")).toHaveLength(0);
    ws.fireMessage({ type: "logViewed", logId: L1, entries: [{ source: "prompt", content: "cold line with a needle" }] });
    await tick();
    const label = el("#log-view-label");
    expect(label.textContent).toContain("Observing log"); // the state NAME, not a euphemism
    expect(label.textContent).toContain(L1.slice(0, 8));
    expect(document.querySelector("#peek-view-label")).toBeNull();
    expect(composerDisabled()).toBe(true);
    expect(document.querySelectorAll(".search-flash")).toHaveLength(1);
    // Close: optimistic unlock (the re-attach re-attests), like the old
    // log-view close.
    el("#close-log-view-btn").click();
    await tick();
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(composerDisabled()).toBe(false);
  });

  it("a hit whose match is past the reachable history SAYS SO in the banner", async () => {
    await attach();
    await hitSearch("ghost", [
      { logId: P1, lastActivityAt: 2, matchCount: 1, profile: "other", live: true, snippets: ["..."] },
    ]);
    el(".search-hit").click();
    await tick();
    // The whole epoch fits the first page (no hasOlder) and the needle is
    // not in it: the peek opens, says the match is unreachable, and shows
    // no flash (never the head pretending to be the answer).
    ws.fireMessage({ type: "logViewed", logId: P1, entries: [{ source: "prompt", content: "nothing matching here" }] });
    await tick();
    expect(el("#peek-view-label").textContent).toContain("search match not in reachable history");
    expect(document.querySelectorAll(".search-flash")).toHaveLength(0);
    // Leave cleanly for the suites that follow.
    el("#close-peek-view-btn").click();
    await attach();
    expect(composerDisabled()).toBe(false);
  });
});

// ── Read-only view chips: keyboard-accessible controls (owner ruling 2026-11-18) ────────
// The field pass found the "Viewing log" chip's ✕ outside the interactive
// set. The controls are real BUTTONs now: they sit in the standard
// interactive set, carry a spoken name (the ✕ glyph is decoration, never a
// label), are type="button" (a chip close must never be a form submit),
// take focus, and activation -- Enter/Space turning into a click is native
// button semantics -- runs the same close/claim path the mouse runs.

describe("read-only view chips are keyboard-accessible (owner ruling 2026-11-18)", () => {
  const INTERACTIVE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  const interactiveSet = (): Set<Element> => new Set(Array.from(document.querySelectorAll(INTERACTIVE)));

  const assertControl = (node: HTMLElement, named: boolean): void => {
    expect(node.tagName).toBe("BUTTON");
    expect(node.getAttribute("type")).toBe("button");
    if (named) expect((node.getAttribute("aria-label") ?? "").length).toBeGreaterThan(3);
    expect(node.getAttribute("tabindex")).toBeNull(); // focusable by default, never exiled
    expect(interactiveSet().has(node)).toBe(true);
    node.focus();
    expect(document.activeElement).toBe(node);
  };

  async function openObserved(): Promise<void> {
    await attach();
    clearSent();
    el("#log-list .log-item").click(); // cold row -> the durable-log read
    await tick();
    ws.fireMessage({ type: "logViewed", logId: L1, entries: [{ source: "prompt", content: "cold line" }] });
    await tick();
  }

  it("the observing chip: close is a named focusable button and activates", async () => {
    await openObserved();
    expect(el("#log-view-label")).toBeTruthy();
    const close = el("#close-log-view-btn");
    assertControl(close, true);
    close.click(); // what Enter/Space fire natively on a focused button
    await tick();
    expect(document.querySelector("#log-view-label")).toBeNull();
  });

  async function openPeek(): Promise<void> {
    await attach();
    el("#search-btn").click();
    await tick();
    const input = el("#search-input");
    (input as unknown as { value: string }).value = "needle";
    input.dispatchEvent({ type: "input", currentTarget: input } as unknown as Event);
    clearSent();
    await sleep(300); // the search debounce
    const [req] = sent<{ requestId: number }>("searchLogs");
    ws.fireMessage({
      type: "searchResults",
      requestId: req!.requestId,
      query: "needle",
      results: [{ logId: "s-peek-9002", lastActivityAt: 2, matchCount: 1, profile: "other", live: true, snippets: ["a needle line"] }],
    });
    await tick();
    el(".search-hit").click();
    await tick();
    ws.fireMessage({ type: "logViewed", logId: "s-peek-9002", entries: [{ source: "prompt", content: "the needle line" }] });
    await tick();
  }

  it("the peek chip: claim AND close are named focusable buttons", async () => {
    await openPeek();
    expect(el("#peek-view-label")).toBeTruthy();
    assertControl(el("#peek-takeover-btn"), false); // its text IS the name
    assertControl(el("#close-peek-view-btn"), true);
    // Leave cleanly for the suites that follow.
    el("#close-peek-view-btn").click();
    await attach();
    await tick();
    expect(composerDisabled()).toBe(false);
  });

  it("the header chips keep their pressed-state grammar (toggle chips stay buttons)", () => {
    for (const id of ["#sidebar-toggle", "#thinking-toggle", "#tool-exec-status", "#search-btn"]) {
      const node = document.querySelector(id) as HTMLElement | null;
      if (!node) continue; // posture-dependent (the fence chip speaks only when the server does)
      expect(node.tagName).toBe("BUTTON");
      expect(node.getAttribute("type")).toBe("button");
      expect((node.getAttribute("aria-label") ?? "").length).toBeGreaterThan(3);
    }
  });
});

// ── Log-view round trip, working Cancel, fence matrix ───────────────────────
// Merged from the standalone log-view suite so app.tsx has exactly ONE booting
// test file: bun attributes the module's coverage per source file under the
// serial `bun test --coverage` run, and a second import-time booter would both
// fight for that attribution and inherit this file's browser stubs.

const LV_SID = "s-live-0001";
const LV_L1 = "l-log-0001";
const LV_L2 = "l-log-0002";

// Distinct lastActivityAt (LV_L1 newest): a LOGS_LISTED head arrives in the
// shipped DESC order, and the tests below read a row's identity off its index.
const lvLogRow = (id: string, lastActivityAt = id === LV_L1 ? 3 : 2) => ({
  id,
  createdAt: 1,
  lastActivityAt,
  messageCount: 5,
});
const lvSessionRow = {
  id: LV_SID,
  profile: "manager",
  title: null,
  model: "m1",
  createdAt: 1,
  lastActivityAt: 2,
  connectedClients: 1,
  messageCount: 3,
};

/** The sidebar replies every log-view enter/leave triggers (listLogs +
 *  listSessions). The sessions reply is what used to kill log view. */
function lvSidebarReplies(): void {
  ws.fireMessage({ type: "logsListed", logs: [lvLogRow(LV_L1), lvLogRow(LV_L2)] });
  ws.fireMessage({ type: "sessions", sessions: [lvSessionRow] });
}

/** A (re-)attach burst as the server sends it: sessionCreated, replay,
 *  cursor, then the sidebar/profile replies the client's handler asks for. */
function lvAttachBurst(userLine: string): void {
  ws.fireMessage({
    type: "sessionCreated",
    sessionId: LV_SID,
    profile: "manager",
    title: null,
    currentModel: "m1",
    models: ["m1"],
  });
  ws.fireMessage({ type: "userMessage", content: userLine });
  ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "cursor", value: 7 });
  lvSidebarReplies();
  ws.fireMessage({ type: "profiles", profiles: { manager: { body: "", model: null } } });
}

function lvViewLog(logId: string, text: string): void {
  const idx = logId === LV_L1 ? 0 : 1;
  els(".log-item")[idx]!.click();
  ws.fireMessage({ type: "logViewed", logId, entries: [{ source: "prompt", content: text }] });
  lvSidebarReplies();
}

/** Cards no longer display the raw id: a row's identity in the pinned fixture
 *  lists is its index (LV_L1 is 0, LV_L2 is 1). Reports the index of the one
 *  highlighted row of the given list. */
function activeRowIndex(sel: string): number {
  return els(sel).indexOf(activeRows(sel)[0]!);
}

describe("webui log-view round trip (real app wiring)", () => {
  beforeAll(async () => {
    // Query-suffixed copy: app-ui.test.tsx owns the plain-path import, which
    // is what bun attributes app.tsx's coverage to. Under the serial `bun
    // test --coverage` run the module registry is shared across files, and
    // this singleton boots at import -- a fresh copy keeps each file's
    // browser stubs (localStorage/WebSocket/fetch) authoritative.
    // The merged boot already opened the socket; land on a live session.
    ws.fireOpen();
    ws.fireMessage({ type: "authOk" });
    lvAttachBurst("live hello");
    await tick();
  });

  it("attached live session: composer enabled, live row highlighted, no log label", () => {
    expect(composerDisabled()).toBe(false);
    expect(activeRows(".session-item")).toHaveLength(1);
    expect(activeRows(".log-item")).toHaveLength(0);
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(el("#message-list").textContent).toContain("live hello");
  });

  it("viewing a log stays in log view across the sidebar refresh it triggers", async () => {
    lvViewLog(LV_L1, "LV_L1 cold line");
    await tick();
    expect(composerDisabled()).toBe(true);
    expect(el("#log-view-label")).toBeTruthy();
    expect(activeRows(".log-item")).toHaveLength(1);
    expect(activeRowIndex(".log-item")).toBe(0); // LV_L1's row
    expect(el("#message-list").textContent).toContain("LV_L1 cold line");
  });

  it("clicking the live session row while viewing a log exits log view and re-attaches", async () => {
    // Re-enter log view so this scenario stands on its own.
    lvViewLog(LV_L1, "LV_L1 cold line");
    await tick();
    ws.sent.length = 0;
    el(".session-item").click();
    // The bug: the click was a no-op -- nothing reached the socket.
    expect(sentTypes()).toContain("switchSession");
    // The server answers a switch-to-same-session with a full re-attach.
    lvAttachBurst("live hello 2");
    await tick();
    expect(composerDisabled()).toBe(false);
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(activeRows(".log-item")).toHaveLength(0);
    expect(activeRows(".session-item")).toHaveLength(1);
    const list = el("#message-list").textContent!;
    expect(list).toContain("live hello 2");
    expect(list).not.toContain("LV_L1 cold line");
  });

  it("log -> another log switches transcripts and stays in log view", async () => {
    lvViewLog(LV_L1, "LV_L1 cold line");
    await tick();
    ws.sent.length = 0;
    lvViewLog(LV_L2, "LV_L2 cold line");
    await tick();
    expect(sentTypes()).toContain("viewLog");
    expect(composerDisabled()).toBe(true);
    expect(activeRows(".log-item")).toHaveLength(1);
    expect(activeRowIndex(".log-item")).toBe(1); // LV_L2's row
    const list = el("#message-list").textContent!;
    expect(list).toContain("LV_L2 cold line");
    expect(list).not.toContain("LV_L1 cold line");
  });

  it("clicking the log row already being viewed re-renders it idempotently", async () => {
    ws.sent.length = 0;
    lvViewLog(LV_L2, "LV_L2 cold line");
    await tick();
    expect(sentTypes()).toContain("viewLog");
    expect(sentTypes()).not.toContain("switchSession");
    expect(composerDisabled()).toBe(true);
    expect(activeRows(".log-item")).toHaveLength(1);
    expect(activeRowIndex(".log-item")).toBe(1); // LV_L2's row (clicking it re-renders, stays active)
  });

  it("the close-log-view button still returns to the live session", async () => {
    ws.sent.length = 0;
    el("#close-log-view-btn").click();
    expect(sentTypes()).toContain("switchSession");
    lvAttachBurst("live hello 3");
    await tick();
    expect(composerDisabled()).toBe(false);
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(el("#message-list").textContent).toContain("live hello 3");
  });

  it("clicking a DIFFERENT live session row while viewing a log switches to it", async () => {
    // Re-enter log view, then leave for another (not the attached) session:
    // the sidebar must re-highlight the new session and log view must clear,
    // exactly like a live->live switch.
    lvViewLog(LV_L1, "LV_L1 cold line");
    await tick();
    expect(composerDisabled()).toBe(true);

    const OTHER = "s-live-0002";
    const otherRow = { ...lvSessionRow, id: OTHER, profile: "other", messageCount: 1 };
    ws.fireMessage({ type: "sessions", sessions: [lvSessionRow, otherRow] });
    await tick();
    ws.sent.length = 0;
    els(".session-item")[1]!.click();
    const sw = ws.sent
      .map((m) => JSON.parse(m) as { type: string; sessionId?: string })
      .find((m) => m.type === "switchSession");
    expect(sw?.sessionId).toBe(OTHER);

    ws.fireMessage({
      type: "sessionCreated",
      sessionId: OTHER,
      profile: "other",
      title: null,
      currentModel: "m1",
      models: ["m1"],
    });
    ws.fireMessage({ type: "userMessage", content: "other session line" });
    ws.fireMessage({ type: "sessionState", sessionId: OTHER, key: "cursor", value: 2 });
    ws.fireMessage({ type: "sessions", sessions: [lvSessionRow, otherRow] });
    ws.fireMessage({ type: "logsListed", logs: [lvLogRow(LV_L1), lvLogRow(LV_L2)] });
    await tick();
    expect(composerDisabled()).toBe(false);
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(activeRows(".session-item")).toHaveLength(1);
    expect(activeRowIndex(".session-item")).toBe(1); // the OTHER row's index
    const list = el("#message-list").textContent!;
    expect(list).toContain("other session line");
    expect(list).not.toContain("LV_L1 cold line");
  });
});

// Owner-ruled 2026-10-31: Cancel lives in the composer action row immediately
// left of Send, carrying the spinner; there is no standalone working row.
// Pinned here on the real app wiring.
describe("working state: spinnered composer Cancel (real app wiring)", () => {
  beforeAll(async () => {
    // Land on a known live session regardless of the previous suite's exit state.
    lvAttachBurst("working hello");
    await tick();
    expect(composerDisabled()).toBe(false);
  });

  const composerButtonIds = (): (string | null)[] =>
    Array.from(el("#composer-actions").children).map((c) => c.getAttribute("id"));

  it("idle: no indicator, no Stop in the composer", () => {
    expect(document.querySelector("#working-indicator")).toBeNull();
    expect(document.querySelector("#cancel-btn")).toBeNull();
  });

  it("working: Stop (carrying the spinner) sits inside #composer-actions left of Send", async () => {
    ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "working", value: true });
    await tick();

    // The standalone working row is gone; the busy tell is the button itself.
    expect(document.querySelector("#working-indicator")).toBeNull();
    const cancel = el("#composer-actions #cancel-btn");
    expect(cancel.querySelector(".spinner")).toBeTruthy();
    expect(cancel.textContent).toContain("Stop");
    const ids = composerButtonIds();
    const cancelAt = ids.indexOf("cancel-btn");
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(ids[cancelAt + 1]).toBe("send-btn");
  });

  it("the first streamed chunk retires the composer spinner", async () => {
    ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "working", value: true });
    await tick();
    
    expect(el("#cancel-btn .spinner")).toBeTruthy();
    ws.fireMessage({ type: "streamingChunk", content: "hi" });
    await tick();
    // The button stays (the turn is still live); only the lie retires.
    expect(el("#cancel-btn")).toBeTruthy();
    expect(el("#cancel-btn .spinner")).toBeNull();
  });

  it("clicking Stop sends {type:cancel} and drops the button", async () => {
    ws.sent.length = 0;
    el("#cancel-btn").click();
    const cancelMsg = ws.sent
      .map((m) => JSON.parse(m) as { type: string; sessionId?: string })
      .find((m) => m.type === "cancel");
    expect(cancelMsg?.sessionId).toBe(LV_SID);
    await tick();
    expect(document.querySelector("#working-indicator")).toBeNull();
    expect(document.querySelector("#cancel-btn")).toBeNull();
    // Send keeps its slot as the row's last control with Cancel gone.
    const ids = composerButtonIds();
    expect(ids[ids.length - 1]).toBe("send-btn");
  });
});

// Header-strip fence toggle (real app wiring). Worker postures ("fence:") are
// click-to-toggle FOR THE ATTACHED SESSION: probe -> off confirms with the
// explicit UNFENCED wording (cancelTask idiom), off -> probe applies without
// one. The strip repaints ONLY from the server's sessionState(key:"toolExec")
// push -- never optimistically. Inline/degraded postures and log view stay
// inert. Pinned with a stubbed global confirm around the real FakeWebSocket.
describe("header fence toggle (real app wiring)", () => {
  const prevConfirm = g.confirm;
  let fenceConfirmCalls = 0;

  // The arm is module state: every fence test starts unarmed.
  beforeEach(() => {
    fenceArmAtom(false);
  });

  afterAll(() => {
    if (prevConfirm === undefined) delete g.confirm;
    else g.confirm = prevConfirm;
  });

  function stubConfirm(answer: boolean): void {
    fenceConfirmCalls = 0;
    g.confirm = () => {
      fenceConfirmCalls++;
      return answer;
    };
  }

  /** Re-attach to the log-view fixture session carrying a posture. */
  async function attachWithPosture(posture: string | undefined): Promise<void> {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: LV_SID,
      profile: "manager",
      title: null,
      currentModel: "m1",
      models: ["m1"],
      ...(posture !== undefined ? { toolExec: posture } : {}),
    });
    ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "cursor", value: 9 });
    lvSidebarReplies();
    await tick();
  }

  const fenceMsgs = () =>
    ws.sent
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .filter((m) => m.type === "execFence");

  it("worker posture renders the clickable affordance and a naming tooltip", async () => {
    await attachWithPosture("worker (fence: bwrap)");
    const strip = el("#tool-exec-status");
    // Icon-only: the posture truth rides the aria-label (always) and the
    // title (clickable case); the icon identity (shield-check for an
    // in-force jail) rides the svg class.
    expect(strip.textContent).toBe("");
    expect(strip.getAttribute("aria-label")).toBe("Tool execution: worker (fence: bwrap)");
    expect(strip.querySelector("svg.fence-on")).toBeTruthy();
    expect(strip.getAttribute("class")).toContain("toggleable");
    // The clickable chip must never carry disabled: an inverted
    // disabled={fenceClickable} once made the live chip swallow every click
    // (disabled <button> eats the event) while every harness click still
    // worked -- the click-suppressing dom-helper now catches that, and this
    // pin names the invariant directly.
    expect(strip.hasAttribute("disabled")).toBe(false);
    // Button chrome lives in the class, not an inline style attribute.
    expect(strip.getAttribute("style")).toBeNull();
    // Hover text is the Sandbox Mode sentence (raw posture stays in the
    // aria-label); the toggle hint still rides for the live control.
    expect(strip.getAttribute("title")).toContain("Sandbox Mode: enabled (worker, bwrap)");
    expect(strip.getAttribute("title")).toContain("click to toggle this session's fence");
  });

  it("probe -> off: the first click ARMS (no wire), the second commits for the ATTACHED session only", async () => {
    stubConfirm(true);
    fenceArmAtom(false);
    ws.sent.length = 0;
    el("#tool-exec-status").click();
    // Armed: zero wire traffic, and confirm never called. The repaint rides
    // render()'s microtask, so the class check lands after a tick.
    expect(fenceConfirmCalls).toBe(0);
    expect(fenceMsgs()).toEqual([]);
    await tick();
    expect(el("#tool-exec-status").getAttribute("class")).toContain("fence-armed");
    el("#tool-exec-status").click();
    expect(fenceConfirmCalls).toBe(0);
    expect(fenceMsgs()).toEqual([{ type: "execFence", sessionId: LV_SID, policy: "off" }]);
    // The commit clears the arm: the strip never wears a stale armed state.
    await tick();
    expect(el("#tool-exec-status").getAttribute("class")).not.toContain("fence-armed");
  });

  it("probe -> off: a lone first click sends NOTHING (the arm is the whole first half)", async () => {
    stubConfirm(true);
    fenceArmAtom(false);
    ws.sent.length = 0;
    el("#tool-exec-status").click();
    expect(fenceConfirmCalls).toBe(0);
    expect(fenceMsgs()).toEqual([]);
    await tick();
    expect(el("#tool-exec-status").getAttribute("class")).toContain("fence-armed");
  });

  it("the armed chip states plainly that the next click runs UNFENCED", async () => {
    stubConfirm(true);
    fenceArmAtom(false);
    el("#tool-exec-status").click();
    await tick();
    expect(el("#tool-exec-status").getAttribute("title")).toContain("UNFENCED");
    expect(fenceConfirmCalls).toBe(0); // the wording rides the chip, not a dialog
  });

  it("server-pushed posture update repaints the strip; off -> probe flips back WITHOUT confirm", async () => {
    stubConfirm(true);
    ws.fireMessage({
      type: "sessionState",
      sessionId: LV_SID,
      key: "toolExec",
      value: "worker (fence: off)",
    });
    await tick();
    // The repaint's truth rides the aria-label + the no-symbol identity
    // (deliberate off, error-tinted -- never a silent shield-check).
    expect(el("#tool-exec-status").getAttribute("aria-label")).toContain("fence: off");
    expect(el("#tool-exec-status").getAttribute("title")).toContain("Sandbox Mode: partial (worker, fence off)");
    expect(el("#tool-exec-status").querySelector("svg.fence-off")).toBeTruthy();
    expect(el("#tool-exec-status").querySelector("svg.fence-on")).toBeNull();
    // Still the clickable worker shape: clicking now proposes the tighten.
    ws.sent.length = 0;
    el("#tool-exec-status").click();
    expect(fenceConfirmCalls).toBe(0); // off -> probe is never confirm-gated
    expect(fenceMsgs()).toEqual([{ type: "execFence", sessionId: LV_SID, policy: "probe" }]);
  });

  it("a push for ANOTHER session never repaints this strip (per-session posture)", async () => {
    stubConfirm(false);
    ws.fireMessage({
      type: "sessionState",
      sessionId: "s-some-other-session",
      key: "toolExec",
      value: "worker (fence: seatbelt)",
    });
    await tick();
    // The strip still carries OUR last server-pushed posture (the aria-label
    // carries it now).
    expect(el("#tool-exec-status").getAttribute("aria-label")).toContain("fence: off");
    expect(el("#tool-exec-status").getAttribute("aria-label")).not.toContain("seatbelt");
  });

  it("inline posture: inert strip, no class, no click effect", async () => {
    stubConfirm(true);
    await attachWithPosture("inline (unfenced)");
    const strip = el("#tool-exec-status");
    expect(strip.getAttribute("class") ?? "").not.toContain("toggleable");
    expect(strip.getAttribute("style")).toBeNull();
    // Inert inline posture: muted NEUTRAL shield, never a no-symbol and
    // never shield-check (nothing about confinement can be claimed here).
    expect(strip.querySelector("svg.fence-neutral")).toBeTruthy();
    expect(strip.getAttribute("title")).toBe("Sandbox Mode: off (inline)");
    ws.sent.length = 0;
    strip.click();
    expect(fenceMsgs()).toEqual([]);
    expect(fenceConfirmCalls).toBe(0);
  });

  it("log view (activeLogId set): inert, tooltip says live sessions only", async () => {
    stubConfirm(true);
    await attachWithPosture("worker (fence: bwrap)"); // clickable when live
    lvViewLog(LV_L1, "fence log line");
    await tick();
    expect(el("#log-view-label")).toBeTruthy();
    const strip = el("#tool-exec-status");
    expect(strip.getAttribute("class") ?? "").not.toContain("toggleable");
    expect(strip.getAttribute("title")).toContain("Sandbox Mode: enabled (worker, bwrap)");
    expect(strip.getAttribute("title")).toContain("live sessions only");
    ws.sent.length = 0;
    strip.click();
    expect(fenceMsgs()).toEqual([]);
    expect(fenceConfirmCalls).toBe(0);
    // Leave log view for the next scenario.
    el("#close-log-view-btn").click();
    lvAttachBurst("back live");
    await tick();
  });

  it("degraded posture: the chip's error chrome + a plain CHECKLESS shield (never shield-check)", async () => {
    await attachWithPosture("worker (fence: bwrap) [degraded: broker respawn cap]");
    const strip = el("#tool-exec-status");
    expect(strip.getAttribute("class")).toContain("tool-exec-degraded");
    expect(strip.getAttribute("class") ?? "").not.toContain("toggleable"); // degraded stays inert
    expect(strip.querySelector("svg.fence-degraded")).toBeTruthy();
    expect(strip.querySelector("svg.fence-on")).toBeNull();
    expect(strip.getAttribute("aria-label")).toContain("degraded");
    expect(strip.getAttribute("title")).toContain("-- degraded: broker respawn cap");
  });

  it("an unrecognized posture falls back to the neutral shield, never a lie", async () => {
    await attachWithPosture("worker (no plane)"); // outside the bwrap|seatbelt|off|probe-failed vocabulary
    const strip = el("#tool-exec-status");
    expect(strip.querySelector("svg.fence-neutral")).toBeTruthy();
    expect(strip.querySelector("svg.fence-on")).toBeNull();
    expect(strip.getAttribute("title")).toContain("Sandbox Mode: unknown posture");
    expect(strip.getAttribute("class") ?? "").not.toContain("toggleable");
  });

  it("a failed probe reads as the no-symbol on WARNING, not the deliberate-off error tint", async () => {
    await attachWithPosture("worker (fence: none -- probe failed)");
    const strip = el("#tool-exec-status");
    expect(strip.querySelector("svg.fence-probe-failed")).toBeTruthy();
    expect(strip.querySelector("svg.fence-off")).toBeNull();
    expect(strip.getAttribute("aria-label")).toContain("fence: none -- probe failed");
    expect(strip.getAttribute("title")).toContain("Sandbox Mode: partial (worker, fence failed)");
  });
});

// ── Client plug on live cards (bottom-right, from the sessions payload) ─────
// The count renders as the card's trailing plug icon (see sessions.test.tsx
// for the row grammar); through real app wiring that means every live row's
// figure comes straight from the payload's connectedClients. Render rules:
// 0/unattested renders nothing; 1 is icon-only (the plug is the inline svg
// idiom, so textContent stays empty); 2+ appends the number; native title is
// the tooltip, singular for one; aria-hidden decoration, not a tab stop.

describe("client plug on live cards", () => {
  async function fireSessions(rows: Record<string, unknown>[]): Promise<void> {
    ws.fireMessage({ type: "sessions", sessions: rows });
    await tick();
  }

  it("one client: icon-only (no number), singular tooltip, decoration", async () => {
    await fireSessions([{ ...lvSessionRow, connectedClients: 1 }]);
    const plug = el(".session-item .row-clients");
    expect(plug.textContent).toBe("");
    expect(plug.getAttribute("title")).toBe("1 client connected");
    expect(plug.getAttribute("tabindex")).toBeNull();
    expect(plug.getAttribute("aria-hidden")).toBe("true");
  });

  it("2+ clients: icon plus the number, plural tooltip", async () => {
    await fireSessions([{ ...lvSessionRow, connectedClients: 3 }]);
    expect(el(".session-item .row-clients").textContent).toBe("3");
    expect(el(".session-item .row-clients").getAttribute("title")).toBe("3 clients connected");
  });

  it("zero or unattested: no plug at all", async () => {
    await fireSessions([{ ...lvSessionRow, connectedClients: 0 }]);
    expect(document.querySelector(".session-item .row-clients")).toBeNull();
    const { connectedClients: _gone, ...bareRow } = lvSessionRow;
    await fireSessions([bareRow]);
    expect(document.querySelector(".session-item .row-clients")).toBeNull();
  });

  it("per-card counts never mix; no card text ever reads 'client'", async () => {
    await fireSessions([
      { ...lvSessionRow, connectedClients: 7 },
      { ...lvSessionRow, id: "s-other-0001", connectedClients: 1 },
    ]);
    // Position-independent: pin marks could re-sort the list, so key the
    // cards off the ACTIVE highlight (LV_SID is the attached session).
    const attached = activeRows(".session-item")[0]!;
    expect(attached.querySelector(".row-clients")!.textContent).toBe("7");
    expect(attached.querySelector(".row-clients")!.getAttribute("title")).toBe("7 clients connected");
    const other = els(".session-item").find((r) => r !== attached)!;
    expect(other.querySelector(".row-clients")!.textContent).toBe("");
    expect(other.querySelector(".row-clients")!.getAttribute("title")).toBe("1 client connected");
    for (const row of els(".session-item")) expect(row.textContent).not.toContain("client");
  });

  afterAll(async () => {
    await fireSessions([lvSessionRow]); // restore the fixture list for later consumers
  });
});

// ── Header reasoning-visibility chip (per-browser view preference) ──────────
// The chip sits immediately LEFT of the tool-exec chip and drives
// chat.toggleHideThinking: the value lands in the shared `store` localStorage
// stub and message-list sweeps every .thinking-block (committed + in-flight).
// It is a VIEW setting: nothing goes out on the wire, and the server's
// sessionState(hideThinking) (a CLI /thinking toggle) must not repaint it.
// Stays attached to LV_SID -- the suites after this one key their sidebar rows
// off "LV_SID is the attached session".

describe("header reasoning-visibility chip", () => {
  async function attachWithChip(): Promise<void> {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: LV_SID,
      profile: "manager",
      title: null,
      currentModel: "m1",
      models: ["m1"],
      toolExec: "worker (fence: probe)",
    });
    ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "cursor", value: 4 });
    lvSidebarReplies();
    await tick();
  }

  const hiddenFlags = (): boolean[] => els(".thinking-block").map((b) => b.classList.contains("hidden"));

  it("renders left of the tool-exec chip, states its state, and explains itself", async () => {
    await attachWithChip();
    const chip = el("#thinking-toggle");
    expect(chip.localName).toBe("button");
    // Glyph-only chrome (the .file-reload-btn / #settings-btn idiom): zero text
    // node, a decorative aria-hidden svg carries the picture, and the STATE --
    // once read from the words -- now rides the aria-label + title. Shown reads
    // the FILLED thought bubble (thinking-on, text lines and all); the empty
    // thinking-off bubble must not be present.
    expect(chip.textContent).toBe("");
    expect(chip.querySelector("svg[aria-hidden='true']")).toBeTruthy();
    expect(chip.querySelector("svg.thinking-on")).toBeTruthy();
    expect(chip.querySelector("svg.thinking-off")).toBeNull();
    expect(chip.getAttribute("aria-label")).toContain("Reasoning shown");
    expect(chip.getAttribute("title")).toContain("Reasoning shown");
    expect(chip.getAttribute("title")).toContain("view setting only");
    expect(chip.getAttribute("title")).toContain("/thinking");
    const group = els(".header-status-group");
    expect(group).toHaveLength(2);
    // The pane's own toggles ride #chat-header: reasoning first, then the
    // fence posture (the fixture attaches a toolExec state).
    const chatGroup = el("#chat-header").querySelector(".header-status-group")!;
    expect(chatGroup.children[0]!.getAttribute("id")).toBe("thinking-toggle");
    expect(chatGroup.children[1]!.getAttribute("id")).toBe("tool-exec-status");
    // The top band's group ENDS with the workbench toggle: the connection
    // indicator left for the composer, so the dock's own control owns the
    // absolute edge.
    const kids = el("#session-info .header-status-group")!.children;
    expect(kids[kids.length - 1]!.getAttribute("id")).toBe("workbench-toggle");
  });

  it("click sweeps committed AND in-flight blocks, persists, and sends nothing", async () => {
    await attachWithChip();
    // One committed block (closed by the assistant row) and one still in flight.
    ws.fireMessage({ type: "thinking", content: "old thought" });
    ws.fireMessage({ type: "assistantMessage", content: "committed answer" });
    ws.fireMessage({ type: "thinking", content: "live thought" });
    await tick();
    expect(hiddenFlags()).toEqual([false, false]);

    const before = ws.sent.length;
    el("#thinking-toggle").click();
    await tick();
    expect(hiddenFlags()).toEqual([true, true]);
    // Hidden state: the SAME bubble with its text lines gone (thinking-off
    // present, thinking-on gone) and the aria-label names the state -- the
    // old text-label pin's truth, re-homed onto the glyph + accessible name.
    expect(el("#thinking-toggle").getAttribute("aria-label")).toContain("Reasoning hidden");
    expect(el("#thinking-toggle").querySelector("svg.thinking-off")).toBeTruthy();
    expect(el("#thinking-toggle").querySelector("svg.thinking-on")).toBeNull();
    expect(store.get(HIDE_THINKING_STORAGE_KEY)).toBe("1");

    el("#thinking-toggle").click();
    await tick();
    expect(hiddenFlags()).toEqual([false, false]);
    expect(el("#thinking-toggle").getAttribute("aria-label")).toContain("Reasoning shown");
    expect(el("#thinking-toggle").querySelector("svg.thinking-on")).toBeTruthy();
    expect(el("#thinking-toggle").querySelector("svg.thinking-off")).toBeNull();
    expect(store.get(HIDE_THINKING_STORAGE_KEY)).toBe("0");
    expect(ws.sent.length).toBe(before); // a view toggle never touches the wire
  });

  it("the server's sessionState(hideThinking) leaves this browser alone", async () => {
    await attachWithChip();
    ws.fireMessage({ type: "thinking", content: "the cli cannot hide me" });
    await tick();
    ws.fireMessage({ type: "sessionState", sessionId: LV_SID, key: "hideThinking", value: true });
    await tick();
    expect(hiddenFlags()).toEqual([false]);
    expect(el("#thinking-toggle").getAttribute("aria-label")).toContain("Reasoning shown");
    expect(el("#thinking-toggle").querySelector("svg.thinking-on")).toBeTruthy();
  });

  it("stays clickable in log view and sweeps the cold log's reasoning", async () => {
    await attachWithChip();
    ws.fireMessage({
      type: "logViewed",
      logId: LV_L1,
      entries: [{ source: "llm", content: "frozen answer", reasoning_content: "buried thought" }],
    });
    await tick();
    expect(el("#log-view-label")).toBeTruthy();
    expect(hiddenFlags()).toEqual([false]);

    el("#thinking-toggle").click(); // always clickable -- log view is the point
    await tick();
    expect(hiddenFlags()).toEqual([true]);
    expect(el("#thinking-toggle").getAttribute("aria-label")).toContain("Reasoning hidden");
    expect(el("#thinking-toggle").querySelector("svg.thinking-off")).toBeTruthy();

    // Leave cleanly for the suites that follow.
    el("#thinking-toggle").click();
    el("#close-log-view-btn").click();
    await tick();
    expect(el("#log-view-label")).toBeFalsy();
  });

  it("carries aria-pressed with the sibling search-chip idiom (audit 1.6)", async () => {
    await attachWithChip();
    // Same contract as #search-btn: the attribute rides only when pressed.
    // Pressed = the view deviation (reasoning hidden) is engaged; the
    // default shown state reads unpressed.
    expect(el("#thinking-toggle").getAttribute("aria-pressed")).toBeNull();
    el("#thinking-toggle").click();
    await tick();
    expect(el("#thinking-toggle").getAttribute("aria-pressed")).toBe("true");
    el("#thinking-toggle").click();
    await tick();
    expect(el("#thinking-toggle").getAttribute("aria-pressed")).toBeNull();
  });
});

// ── Header theme editor dialog (ui/theme-pref.ts + ui/theme-view.tsx) ──────
// Per-browser palettes: the header button OPENS the editor (it no longer
// cycles). The swatch strip applies themes (built-in + saved customs), color
// inputs preview live as inline custom properties on <html>, Save persists a
// NEW custom theme, and custom swatches delete in two steps. The default
// hotdog renders from the bare :root (attribute REMOVED) with NO inline
// vars; a custom theme sets its data-theme id AND writes its palette
// inline. index.html's inline script pre-paints a stored pref and boot
// re-applies the same value. init() ran once for this process, so the "boot
// with a stored pref" cases call applyStoredTheme()
// -- the exact line init() runs. Everything here stays off the wire.

describe("header theme editor dialog", () => {
  const root = document.documentElement;
  const rootStyle = root.style as unknown as { getPropertyValue(name: string): string };
  const btn = () => el("#theme-btn");
  const view = () => document.querySelector("#theme-view");
  const swatchLabels = () => els("#theme-view .theme-swatch-label").map((l) => l.textContent);
  const colorInput = (token: string) =>
    el(`#theme-view [data-token="${token}"]`) as unknown as HTMLElement & { value: string };
  function pickColor(token: string, hex: string): void {
    const input = colorInput(token);
    input.value = hex;
    input.dispatchEvent({ type: "input" } as unknown as Event);
  }
  function openEditor(): void {
    if (!view()) btn().click();
  }
  const FOREST: { id: string; label: string; builtIn: boolean; colors: Record<string, string> } = {
    id: "forest",
    label: "Forest",
    builtIn: false,
    colors: {
      ...THEME_REGISTRY[0]!.colors,
      "--bg-canvas": "#04120a",
      "--accent": "#00ff00",
      "--accent-ink": "#07120a",
    },
  };
  function clearThemeKeys(): void {
    store.delete(THEME_STORAGE_KEY);
    store.delete(THEME_CUSTOM_STORAGE_KEY);
    applyStoredTheme();
  }

  it("boots hotdog with no stored pref; the button opens the dialog, palette untouched", async () => {
    await attach();
    // init() ran with no THEME_STORAGE_KEY: the bare-:root default means NO
    // attribute, no inline vars, and boot writes nothing to storage.
    expect(root.getAttribute("data-theme")).toBeNull();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("");
    expect(store.get(THEME_STORAGE_KEY)).toBeUndefined();
    expect(btn().localName).toBe("button"); // native: Enter/Space activate
    const title = btn().getAttribute("title")!;
    expect(title).toContain("Hotdog");
    expect(btn().getAttribute("aria-label")).toBe(title);
    expect(btn().getAttribute("aria-haspopup")).toBe("dialog");
    expect(btn().getAttribute("aria-expanded")).toBe("false");
    const glyph = btn().querySelector("svg[aria-hidden='true']");
    expect(glyph).toBeTruthy(); // the inline palette glyph
    expect(glyph!.getAttribute("tabindex")).toBe("-1"); // no svg tab stops
    // Sits in the top band's group without disturbing the pinned slots.
    const group = el("#session-info .header-status-group")!;
    expect(Array.from(group.children).some((c) => c.getAttribute("id") === "theme-btn")).toBe(true);
    // Open: the dialog mounts, the button flips expanded, nothing else moves.
    const before = ws.sent.length;
    btn().click();
    await tick();
    expect(view()!.getAttribute("role")).toBe("dialog");
    expect(view()!.getAttribute("aria-modal")).toBe("true");
    // Clean state: no footer, no buttons, no stars -- just the palettes.
    expect(view()!.querySelector(".theme-editor-foot")).toBeNull();
    expect(els("#theme-view .theme-color-changed").length).toBe(0);
    expect(btn().getAttribute("aria-expanded")).toBe("true");
    expect(root.getAttribute("data-theme")).toBeNull(); // opening is not an edit
    expect(store.get(THEME_STORAGE_KEY)).toBeUndefined();
    expect(ws.sent.length).toBe(before); // a view toggle never touches the wire
  });

  it("the strip previews the shipped palettes; clicking a swatch applies it", async () => {
    openEditor();
    await tick();
    expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light"]);
    const swatches = els("#theme-view .theme-swatch");
    expect(swatches[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(swatches[1]!.getAttribute("aria-pressed")).toBe("false");
    expect(swatches[1]!.getAttribute("title")).toBe("Apply the Purple theme");
    swatches[1]!.click();
    await tick();
    expect(root.getAttribute("data-theme")).toBe("purple");
    expect(store.get(THEME_STORAGE_KEY)).toBe("purple"); // persisted, wire-silent
    expect(els("#theme-view .theme-swatch")[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(btn().getAttribute("title")).toContain("Purple");
    // Built-ins carry no delete affordance.
    expect(view()!.querySelectorAll(".theme-swatch-del").length).toBe(0);
    // And back to the default: attribute lifted again.
    els("#theme-view .theme-swatch")[0]!.click();
    await tick();
    expect(root.getAttribute("data-theme")).toBeNull();
    expect(store.get(THEME_STORAGE_KEY)).toBe("hotdog");
  });

  it("a color edit previews live; Save persists a NEW custom theme and switches to it", async () => {
    openEditor();
    await tick();
    const before = ws.sent.length;
    pickColor("--bg-canvas", "#001122");
    await tick();
    // Live: the inline custom property lands on <html> straight away...
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("#001122");
    // ...and the row's hex mirror follows.
    expect(el("#theme-view .theme-color-hex").textContent).toBe("#001122");
    // An accent pick auto-flips the ink to the readable side (the recipe's
    // rule) and re-derives the hover/soft slots.
    pickColor("--accent", "#e0a32e");
    await tick();
    expect(rootStyle.getPropertyValue("--accent-ink")).toBe("#161312");
    expect(rootStyle.getPropertyValue("--accent-hover")).toMatch(/^#[0-9a-f]{6}$/);
    expect(rootStyle.getPropertyValue("--accent-soft")).toBe("rgba(224, 163, 46, 0.12)");
    // Dirty: the footer rides up with the primary Save-as-new entry; the
    // name field only exists once that entry is clicked. Stars mark the
    // moved rows (just --bg-canvas: the accent pick equals hotdog's own).
    expect(view()!.querySelector(".theme-editor-foot")).toBeTruthy();
    expect(view()!.querySelector(".theme-revert")).toBeTruthy();
    expect(els("#theme-view .theme-color-changed").length).toBe(1);
    expect(view()!.querySelector(".theme-name")).toBeNull();
    els("#theme-view .theme-save-new")[0]!.click();
    await tick();
    expect(document.activeElement).toBe(el("#theme-view .theme-name")); // focus follows the entry
    const save = el("#theme-view .theme-save");
    expect(save.getAttribute("disabled")).not.toBeNull(); // a name is still owed
    const name = el("#theme-view .theme-name") as unknown as HTMLElement & { value: string };
    name.value = "Midnight Blue";
    name.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    expect(el("#theme-view .theme-save").getAttribute("disabled")).toBeNull();
    els("#theme-view .theme-save")[0]!.click();
    await tick();
    const customs = JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY)!);
    expect(customs.length).toBe(1);
    expect(customs[0].id).toBe("midnight-blue"); // slug of the label
    expect(customs[0].label).toBe("Midnight Blue");
    expect(customs[0].colors["--bg-canvas"]).toBe("#001122");
    expect(store.get(THEME_STORAGE_KEY)).toBe("midnight-blue");
    expect(root.getAttribute("data-theme")).toBe("midnight-blue");
    expect(rootStyle.getPropertyValue("--accent")).toBe("#e0a32e");
    // A fifth swatch, marked active; the name entry collapsed with the save;
    // the clean draft drops the whole footer (stars included).
    expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light", "Midnight Blue"]);
    expect(els("#theme-view .theme-swatch")[4]!.getAttribute("aria-pressed")).toBe("true");
    expect(view()!.querySelector(".theme-name")).toBeNull();
    expect(view()!.querySelector(".theme-editor-foot")).toBeNull();
    expect(els("#theme-view .theme-color-changed").length).toBe(0);
    expect(ws.sent.length).toBe(before); // still zero wire
  });

  it("a saved custom theme's swatch re-applies it after visiting another", async () => {
    openEditor();
    await tick();
    els("#theme-view .theme-swatch")[0]!.click(); // back to hotdog
    await tick();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe(""); // inline lifted
    els("#theme-view .theme-swatch")[4]!.click(); // onto Midnight Blue
    await tick();
    expect(root.getAttribute("data-theme")).toBe("midnight-blue");
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("#001122"); // rewritten inline
    // The header label reads the CUSTOM name from storage.
    expect(btn().getAttribute("title")).toContain("Midnight Blue");
  });

  it("edits over a custom base update it IN PLACE (same id, same swatch); built-ins offer only Save-as-new", async () => {
    openEditor();
    await tick();
    // Built-in base: a dirty draft gets no Update button (styles.css owns
    // those palettes; Save-as-new is the only path).
    els("#theme-view .theme-swatch")[0]!.click(); // hotdog
    await tick();
    pickColor("--bg-canvas", "#001122");
    await tick();
    expect(view()!.querySelector(".theme-save-new")).toBeTruthy(); // primary entry
    expect(view()!.querySelector(".theme-update")).toBeNull();
    expect(view()!.querySelector(".theme-revert")).toBeTruthy();
    key(el("#theme-view"), "Escape"); // revert; the dialog stays open
    await tick();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("");
    // Custom base: Update writes the draft onto the SAME theme, riding
    // alongside the Save-as-new entry.
    els("#theme-view .theme-swatch")[4]!.click(); // onto Midnight Blue
    await tick();
    expect(view()!.querySelector(".theme-update")).toBeNull(); // clean on adopt
    pickColor("--text-primary", "#39ff14");
    await tick();
    expect(view()!.querySelector(".theme-save-new")).toBeTruthy(); // BOTH affordances
    expect(els("#theme-view .theme-color-changed").length).toBe(1); // the one moved row
    const update = el("#theme-view .theme-update");
    expect(update.textContent).toContain("Midnight Blue");
    const before = ws.sent.length;
    update.click();
    await tick();
    const customs = JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY)!);
    expect(customs.length).toBe(1); // the same entry updated, NOT a neon-2
    expect(customs[0].id).toBe("midnight-blue");
    expect(customs[0].label).toBe("Midnight Blue");
    expect(customs[0].colors["--text-primary"]).toBe("#39ff14");
    expect(store.get(THEME_STORAGE_KEY)).toBe("midnight-blue");
    expect(rootStyle.getPropertyValue("--text-primary")).toBe("#39ff14"); // still on screen
    // Clean now: the whole footer (entry, Update, Revert, stars) is gone.
    // Wire silent.
    expect(view()!.querySelector(".theme-editor-foot")).toBeNull();
    expect(els("#theme-view .theme-color-changed").length).toBe(0);
    expect(ws.sent.length).toBe(before);
  });

  it("custom swatches delete in two steps; the active theme falls back to default", async () => {
    openEditor();
    await tick();
    const dels = els("#theme-view .theme-swatch-del");
    expect(dels.length).toBe(1); // customs only, midnight-blue
    const del = dels[0]!;
    expect(del.getAttribute("aria-label")).toContain("Delete Midnight Blue");
    del.click();
    await tick();
    // Armed, not deleted: the button asks, storage keeps the entry.
    expect(del.textContent).toBe("Sure?");
    expect(del.classList.contains("armed")).toBe(true);
    expect((JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY)!) as unknown[]).length).toBe(1);
    // Escape disarms (step one of the ladder).
    key(el("#theme-view"), "Escape");
    await tick();
    expect(els("#theme-view .theme-swatch-del")[0]!.textContent).toBe("✕");
    expect((JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY)!) as unknown[]).length).toBe(1);
    // Click-away disarms too...
    els("#theme-view .theme-swatch-del")[0]!.click();
    await tick();
    el("#theme-view").dispatchEvent({
      type: "mousedown",
      target: els("#theme-view .theme-swatch")[0]!,
    } as unknown as Event);
    await tick();
    expect(els("#theme-view .theme-swatch-del")[0]!.textContent).toBe("✕");
    // ...but arming and pressing the delete itself CONFIRMS: the entry
    // leaves storage and the screen falls back to the default palette
    // (attribute AND inline vars lifted).
    els("#theme-view .theme-swatch-del")[0]!.click();
    await tick();
    els("#theme-view .theme-swatch-del")[0]!.click();
    await tick();
    expect(store.get(THEME_CUSTOM_STORAGE_KEY)).toBe("[]");
    expect(store.get(THEME_STORAGE_KEY)).toBe("hotdog");
    expect(root.getAttribute("data-theme")).toBeNull();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("");
    expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light"]);
    expect(btn().getAttribute("title")).toContain("Hotdog");
    // The swatch button itself is gone (re-render unmounted the wrap).
    expect(els("#theme-view .theme-swatch-del").length).toBe(0);
  });

  it("Escape steps: collapse the name entry, revert the draft, then close onto the palette button", async () => {
    openEditor();
    await tick();
    pickColor("--bg-surface-1", "#102030");
    await tick();
    els("#theme-view .theme-save-new")[0]!.click(); // open the name entry
    await tick();
    key(el("#theme-view"), "Escape");
    await tick();
    // Step one: the name entry collapses; the dirty preview is untouched.
    expect(view()!.querySelector(".theme-name")).toBeNull();
    expect(rootStyle.getPropertyValue("--bg-surface-1")).toBe("#102030");
    key(el("#theme-view"), "Escape");
    await tick();
    // Step two: the preview reverts to the base palette; the dialog stays.
    expect(rootStyle.getPropertyValue("--bg-surface-1")).toBe("");
    expect(view()).toBeTruthy();
    key(el("#theme-view"), "Escape");
    await tick();
    // Step three: clean state closes; focus lands back on the opener.
    expect(view()).toBeNull();
    expect(document.activeElement).toBe(el("#theme-btn"));
    // Closing discards: nothing was ever stored for a throwaway edit.
    expect(store.get(THEME_STORAGE_KEY)).toBe("hotdog");
    expect((JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY) ?? "[]") as unknown[]).length).toBe(0);
  });

  it("Enter in the name field saves the new theme (no click needed)", async () => {
    openEditor();
    await tick();
    expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light"]);
    pickColor("--accent", "#39ff14");
    await tick();
    // The name field exists only while the save-as-new entry is open.
    expect(view()!.querySelector(".theme-name")).toBeNull();
    els("#theme-view .theme-save-new")[0]!.click();
    await tick();
    const name = el("#theme-view .theme-name") as unknown as HTMLElement & { value: string };
    name.value = "Sunbeam";
    name.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    name.dispatchEvent({ type: "keydown", key: "Enter" } as unknown as Event);
    await tick();
    const customs = JSON.parse(store.get(THEME_CUSTOM_STORAGE_KEY)!);
    expect(customs.length).toBe(1);
    expect(customs[0].id).toBe("sunbeam");
    expect(store.get(THEME_STORAGE_KEY)).toBe("sunbeam");
    expect(rootStyle.getPropertyValue("--accent")).toBe("#39ff14");
    expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light", "Sunbeam"]);
    // The entry collapsed with the save: a clean draft carries no footer.
    expect(view()!.querySelector(".theme-name")).toBeNull();
    expect(view()!.querySelector(".theme-editor-foot")).toBeNull();
    clearThemeKeys();
    expect(store.get(THEME_STORAGE_KEY)).toBeUndefined();
  });

  it("a boot with a stored custom pref applies it (init's exact line)", () => {
    store.set(THEME_CUSTOM_STORAGE_KEY, JSON.stringify([FOREST]));
    store.set(THEME_STORAGE_KEY, "forest");
    expect(applyStoredTheme()).toBe("forest");
    expect(root.getAttribute("data-theme")).toBe("forest");
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("#04120a");
    expect(rootStyle.getPropertyValue("--accent-soft")).toBe("rgba(0, 255, 0, 0.12)");
    // A garbage custom list: the stored id resolves to nothing and degrades
    // to the default -- attribute AND inline palette both lifted.
    store.set(THEME_CUSTOM_STORAGE_KEY, "{nope");
    expect(applyStoredTheme()).toBe(DEFAULT_THEME_ID);
    expect(root.getAttribute("data-theme")).toBeNull();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("");
    clearThemeKeys();
  });

  it("throwing storage degrades everywhere and never breaks anything", async () => {
    const win = window as unknown as { localStorage: unknown };
    const prev = win.localStorage;
    try {
      win.localStorage = {
        getItem() {
          throw new Error("SecurityError: storage access denied");
        },
        setItem() {
          throw new Error("SecurityError: storage access denied");
        },
        removeItem() {
          throw new Error("SecurityError: storage access denied");
        },
      };
      expect(() => applyStoredTheme()).not.toThrow();
      expect(root.getAttribute("data-theme")).toBeNull();
      // The editor opens and operates; failed saves only cost the reload.
      expect(() => btn().click()).not.toThrow();
      await tick();
      expect(view()).toBeTruthy();
      expect(swatchLabels()).toEqual(["Hotdog", "Purple", "Solarized Dark", "Solarized Light"]); // customs read empty
      expect(() => pickColor("--bg-canvas", "#001122")).not.toThrow();
      await tick();
      expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("#001122"); // preview still live
      // The dirty draft raises the primary entry; opening it cannot throw.
      expect(() => els("#theme-view .theme-save-new")[0]!.click()).not.toThrow();
      await tick();
      const name = el("#theme-view .theme-name") as unknown as HTMLElement & { value: string };
      name.value = "Doomed";
      name.dispatchEvent({ type: "input" } as unknown as Event);
      await tick();
      // Saving cannot persist; the apply path resolves the new id against
      // the (throwing) storage, gets nothing, and renders the default.
      expect(() => els("#theme-view .theme-save")[0]!.click()).not.toThrow();
      await tick();
      expect(store.get(THEME_CUSTOM_STORAGE_KEY)).toBeUndefined(); // nothing got through
      expect(root.getAttribute("data-theme")).toBeNull();
    } finally {
      win.localStorage = prev;
      clearThemeKeys();
    }
    expect(root.getAttribute("data-theme")).toBeNull();
    expect(rootStyle.getPropertyValue("--bg-canvas")).toBe("");
  });
});

