/// <reference lib="dom" />
// Live-region teardown, the auth lifecycle, caret restore and Ctrl+K.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { FakeWebSocket } from "./index.ts";

import {
  SID,
  app,
  attach,
  clearSent,
  composerModule,
  el,
  key,
  paletteModule,
  prepare,
  restoreGlobals,
  sent,
  setComposer,
  store,
  tick,
  ws,
} from "./app-harness.ts";
import {
  cronAtom,
  cronAvailableAtom,
  initialCronPanelState,
} from "@extensions/webui/ui/cron/cron.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// Live region: the terminal matrix and the teardown. This section runs before
// the auth lifecycle -- its final test logs the app out, and the auth section
// begins by firing authError anyway.

describe("a11y: aria-live terminals and teardown", () => {
  it("the live region is a polite status role and mirrors the attached run", async () => {
    await attach();
    const region = el("#live-status");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.classList.contains("visually-hidden")).toBe(true);
    // Baseline the attached session to idle, then run a full turn.
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
    expect(el("#live-status").textContent).toBe("Reply complete");
  });

  it("other sessions' working flips never announce", async () => {
    await attach();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    ws.fireMessage({ type: "sessionState", sessionId: "s-noise-1", key: "working", value: true });
    ws.fireMessage({ type: "sessionState", sessionId: "s-noise-1", key: "working", value: false });
    await tick();
    expect(el("#live-status").textContent).toBe("Working"); // a side session says nothing here
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
    expect(el("#live-status").textContent).toBe("Reply complete");
  });

  it("a provider error announces Run failed; idle errors poison nothing", async () => {
    await attach();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    // The doctrine (message-list handleError): an errored turn is neither
    // completed nor stopped -- the region must not claim a completion.
    ws.fireMessage({ type: "error", message: "provider exploded" });
    await tick();
    expect(el("#live-status").textContent).toBe("Run failed");
    // A stray error frame with no run in flight announces nothing and must
    // not label the NEXT completion as failed.
    ws.fireMessage({ type: "error", message: "stray command error" });
    await tick();
    expect(el("#live-status").textContent).toBe("Run failed"); // unchanged
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: false });
    await tick();
    expect(el("#live-status").textContent).toBe("Reply complete"); // honest again
  });

  it("a local Stop announces Work stopped, not a completion", async () => {
    await attach();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    clearSent();
    el("#cancel-btn").click();
    await tick();
    expect(sent("cancel")).toHaveLength(1);
    expect(el("#live-status").textContent).toBe("Work stopped");
  });

  it("a socket drop mid-run announces Connection lost", async () => {
    await attach();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    // The double's plain onclose handler property -- exactly what a real
    // dropped connection fires (chat then flips working with connected=false).
    ws.onclose?.();
    await tick();
    expect(el("#live-status").textContent).toBe("Connection lost");
    // The indicator left the header: it renders ONLY now, inside
    // #composer-actions immediately LEFT of the Stop/Send cluster (the
    // non-focusable span is a DOM-order sibling, never a tab stop).
    const indicator = el("#connection-status");
    expect(indicator.textContent).toBe("Disconnected");
    expect(indicator.getAttribute("class")).toContain("status-disconnected");
    const ids = Array.from(el("#composer-actions").children).map((c) => c.getAttribute("id"));
    const at = ids.indexOf("connection-status");
    expect(at).toBeGreaterThanOrEqual(0);
    // The drop itself flipped working(false) (chat's connected=false path),
    // so Stop is already gone; the indicator's next sibling is Send --
    // immediately LEFT of the Stop/Send cluster either way.
    expect(ids[at + 1]).toBe("send-btn");
  });

  it("logout unsubscribes the announce effect: teardown flips never announce", async () => {
    await attach();
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "working", value: true });
    await tick();
    expect(el("#live-status").textContent).toBe("Working");
    // handleAuthFailure stops the chat effects BEFORE chat.disconnect(): a
    // leaked announce effect would fire on that working(false) and announce
    // ("Connection lost") mid-teardown, on a screen the user is leaving.
    // The boot socket's handlers stay attached to the instance, so the
    // leaked mutant is observable here exactly.
    ws.fireMessage({ type: "authError", message: "revoked" });
    await tick();
    expect(el("#main-ui").getAttribute("class")).toContain("hidden"); // logged out
    expect(el("#live-status").textContent).toBe("Working"); // nothing announced on the way down
  });
});

// ── Auth lifecycle: socket authError teardown, login form, Ctrl+Shift+L ─────
// Runs last: the teardown drops the chat and the login screen takes the stage
// back; the successful re-login opens a NEW FakeWebSocket, so the live-region
// section above must already have finished with the boot socket.

describe("auth lifecycle", () => {
  const loginHidden = () => el("#login-screen").getAttribute("class")?.includes("hidden") ?? false;
  function fillLogin(key: string): void {
    const input = el("#api-key-input");
    (input as unknown as { value: string }).value = key;
    el("#login-form").dispatchEvent(new Event("submit"));
  }

  it("auth failure resets the cron panel state and its capability flag", async () => {
    // The panel and the header button both belong to the dead daemon: the
    // same teardown that drops the chat must drop both (the settings
    // precedent), and the next authOk re-attests the button.
    cronAvailableAtom(true);
    cronAtom({
      ...initialCronPanelState,
      open: true,
      tasks: [{ id: "nightly", expr: "0 9 * * *", prompt: "p", recurring: true, nextFire: "x", lastDispatch: "never" }],
      adding: true,
      reqId: 4,
    });
    await tick();
    expect(el("#cron-btn")).not.toBeNull();
    ws.fireMessage({ type: "authError", message: "token revoked" });
    await tick();
    expect(cronAtom().open).toBe(false);
    expect(cronAtom().tasks).toBeNull();
    expect(cronAtom().adding).toBe(false);
    expect(cronAvailableAtom()).toBe(false);
    expect(el("#cron-btn")).toBeNull();
  });

  it("socket authError tears the chat down: token cleared, login re-shown, transcript emptied", async () => {
    ws.fireMessage({ type: "authError", message: "token revoked" });
    await tick();
    expect(store.has("hotdog-webui-token")).toBe(false);
    expect(loginHidden()).toBe(false);
    expect(el("#message-list").textContent).not.toContain("cold line");
  });

  it("failed login keeps the screen up with the server's error text", async () => {
    app.loginReply = { status: 401, ok: false, json: async () => ({ error: "nope" }) };
    fillLogin("bad-key");
    await tick();
    expect(el(".error-message").textContent).toBe("nope");
    expect(loginHidden()).toBe(false);
  });

  it("successful login persists the token, swaps screens, and re-wires the socket", async () => {
    app.loginReply = { status: 200, ok: true, json: async () => ({ token: "fresh-tok" }) };
    fillLogin(" good-key ");
    await tick();
    expect(app.fetchLog.at(-1)?.url).toBe("/login");
    expect(JSON.parse(String(app.fetchLog.at(-1)!.init?.body))).toEqual({ apiKey: "good-key" });
    expect(store.get("hotdog-webui-token")).toBe("fresh-tok");
    expect(loginHidden()).toBe(true);

    const fresh = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    expect(fresh).not.toBe(ws);
    fresh.fireOpen();
    expect(JSON.parse(fresh.sent[0]!).token).toBe("fresh-tok");
    fresh.fireMessage({ type: "authOk" });
    fresh.fireMessage({
      type: "sessionCreated", sessionId: "s-after-auth", profile: "manager",
      title: null, currentModel: "m1", models: ["m1"],
    });
    await tick();
    // Re-connected through a fresh socket: still zero indicator DOM (the
    // composer never saw it come or go -- the buttons own the auto margin).
    expect(document.querySelector("#connection-status")).toBeNull();

    // Ctrl+Shift+L logs out through the same teardown.
    document.dispatchEvent({ type: "keydown", ctrlKey: true, shiftKey: true, key: "L", preventDefault: () => {} } as unknown as Event);
    await tick();
    expect(loginHidden()).toBe(false);
    expect(store.has("hotdog-webui-token")).toBe(false);
    // Idempotent: a second logout (lower-case key) changes nothing.
    document.dispatchEvent({ type: "keydown", ctrlKey: true, shiftKey: true, key: "l", preventDefault: () => {} } as unknown as Event);
    await tick();
    expect(loginHidden()).toBe(false);
  });
});

// ── Composer caret restore seam: the no-steal matrix ────────────────────────
// The boot pin above drove the mount-time hydrate end-to-end (seeded text +
// caret record landed; the CLEARED marker took the selection but no focus).
// main-ui is only class-hidden, so there is no in-file remount route -- the
// matrix runs the SAME exported seam the mount ref calls
// (seedWorkbenchStoreFromStorage precedent: the test calls the exact routine).

describe("composer caret restore seam (no-steal matrix)", () => {
  const restoreComposerCaret = composerModule.restoreComposerCaret as (
    el: HTMLElement,
    caret: { start: number; end: number; focused: boolean },
  ) => void;
  const composer = () =>
    el("#chat-input") as unknown as {
      value: string;
      selectionStart: number | null;
      selectionEnd: number | null;
    };
  const active = () => document.activeElement as unknown as HTMLElement | null;
  const unfocus = () => {
    (active() as { blur?: () => void } | null)?.blur?.();
  };

  it("marker set + nobody owns focus: selection AND focus land", () => {
    unfocus();
    composer().value = "focus me please";
    restoreComposerCaret(el("#chat-input"), { start: 2, end: 6, focused: true });
    expect(composer().selectionStart).toBe(2);
    expect(composer().selectionEnd).toBe(6);
    expect(active()).toBe(el("#chat-input"));
  });

  it("marker clear: the selection lands, focus stays put", () => {
    unfocus();
    composer().value = "selection only";
    restoreComposerCaret(el("#chat-input"), { start: 4, end: 4, focused: false });
    expect(composer().selectionStart).toBe(4);
    expect(active()).not.toBe(el("#chat-input"));
  });

  it("no steal: an element holding focus keeps it, marker or not", () => {
    unfocus();
    composer().value = "stay away";
    el("#search-btn").focus();
    restoreComposerCaret(el("#chat-input"), { start: 1, end: 1, focused: true });
    expect(composer().selectionStart).toBe(1); // the selection still lands
    expect(active()).toBe(el("#search-btn"));
  });

  it("no steal while the SEARCH panel owns focus (openSearch focuses deliberately)", async () => {
    unfocus();
    composer().value = "search guard";
    el("#search-btn").click();
    await tick();
    expect(active()).toBe(el("#search-input")); // the a11y batch's own handoff
    restoreComposerCaret(el("#chat-input"), { start: 3, end: 3, focused: true });
    expect(composer().selectionStart).toBe(3);
    expect(active()).toBe(el("#search-input"));
    key(el("#search-input"), "Escape");
    await tick();
    expect(document.querySelector("#search-panel")).toBeNull();
  });

  it("no steal while the SETTINGS dialog owns focus (openSettings focuses deliberately)", async () => {
    unfocus();
    composer().value = "settings guard";
    el("#settings-btn").click();
    await tick();
    expect(active()).toBe(el("#settings-view"));
    restoreComposerCaret(el("#chat-input"), { start: 3, end: 3, focused: true });
    expect(composer().selectionStart).toBe(3);
    expect(active()).toBe(el("#settings-view"));
    key(el("#settings-view"), "Escape");
    await tick();
    expect(document.querySelector("#settings-view")).toBeNull();
    unfocus();
  });

  it("a caret past the text clamps into the value (record vs. drifted draft)", () => {
    unfocus();
    composer().value = "short";
    restoreComposerCaret(el("#chat-input"), { start: 40, end: 50, focused: false });
    expect(composer().selectionStart).toBe(5);
    expect(composer().selectionEnd).toBe(5);
  });

  it("a reversed record clamps to a sane range (e < s can never happen live)", () => {
    unfocus();
    composer().value = "abcdef";
    restoreComposerCaret(el("#chat-input"), { start: 4, end: 2, focused: false });
    expect(composer().selectionStart).toBe(4);
    expect(composer().selectionEnd).toBe(4);
  });
});

// ── Ctrl+K command-palette chord (app wiring) ───────────────────────────────
// palette.test.ts drives the palette seam directly (no App boot); these pins
// cover the CHORD: the app's one document keydown handler that owns both
// Ctrl+Shift+L and Ctrl+K.

describe("Ctrl+K command-palette chord (app wiring)", () => {
  const loginHidden = () => el("#login-screen").getAttribute("class")?.includes("hidden") ?? false;
  const palette = () => document.querySelector("#command-palette");
  let prevented = 0;
  function chord(over: Record<string, unknown> = {}): void {
    prevented = 0;
    document.dispatchEvent({
      type: "keydown", ctrlKey: true, key: "k",
      preventDefault: () => { prevented++; },
      ...over,
    } as unknown as Event);
  }
  let fresh: FakeWebSocket;
  const completeFrames = () =>
    fresh.sent.map((s) => JSON.parse(s) as Record<string, unknown>).filter((m) => m.type === "complete");

  it("Ctrl+K is inert on the login screen (no composer to swap with)", async () => {
    chord();
    await tick();
    expect(palette()).toBeNull();
    // Pin the atom too: the refusal is the chord's, the render gate's is
    // only DOM absence.
    expect(paletteModule.paletteAtom()).toBeNull();
    expect(loginHidden()).toBe(false);
  });

  it("re-logged in, Ctrl+K opens the aria-modal dialog over the composer", async () => {
    // The auth lifecycle's route: re-login opens a NEW socket; the palette's
    // names ride it.
    const input = el("#api-key-input");
    (input as unknown as { value: string }).value = "palette-key";
    el("#login-form").dispatchEvent(new Event("submit"));
    await tick();
    expect(loginHidden()).toBe(true);
    fresh = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    fresh.fireOpen();
    fresh.fireMessage({ type: "authOk" });
    fresh.fireMessage({
      type: "sessionCreated", sessionId: "s-palette", profile: "manager",
      title: null, currentModel: "m1", models: ["m1"],
    });
    await tick();

    chord();
    await tick();
    const overlay = palette();
    expect(overlay).not.toBeNull();
    expect(overlay!.getAttribute("role")).toBe("dialog");
    expect(overlay!.getAttribute("aria-modal")).toBe("true");
    expect(prevented).toBe(1); // the browser's own Ctrl+K is killed
    // The names ride the C2S complete the composer's Tab popup already uses.
    const reqs = completeFrames();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.line).toBe("/");
    expect(reqs[0]!.sessionId).toBe("s-palette");
  });

  it("the same chord closes; a repeat keydown while closed stays closed", async () => {
    chord(); // toggle: the one chord closes what it opened
    await tick();
    expect(palette()).toBeNull();
    // e.repeat must not flip-flop the overlay open.
    chord({ repeat: true });
    await tick();
    expect(palette()).toBeNull();
  });

  it("a completion reply that lands under the open palette renders nothing", async () => {
    chord();
    await tick();
    expect(palette()).not.toBeNull();
    // The composer asks on Tab; the reply lands while the palette owns the
    // overlay: dropped at the callback, backed up by the render gate.
    setComposer("/mod");
    const box = el("#chat-input");
    (box as unknown as { selectionStart: number | null }).selectionStart = 4;
    key(box, "Tab");
    await tick();
    const req = completeFrames().at(-1)!;
    expect(req.line).toBe("/mod");
    fresh.fireMessage({
      type: "completions", requestId: req.requestId, prefix: "/mod",
      options: [{ value: "/model" }],
    });
    await tick();
    expect(document.querySelector("#completion-menu")).toBeNull();
    expect(palette()).not.toBeNull();
  });

  it("Ctrl+Shift+L logs out with the palette open (both chords, one boot)", async () => {
    expect(palette()).not.toBeNull(); // left open above
    document.dispatchEvent({ type: "keydown", ctrlKey: true, shiftKey: true, key: "L", preventDefault: () => {} } as unknown as Event);
    await tick();
    expect(loginHidden()).toBe(false);
    expect(store.has("hotdog-webui-token")).toBe(false);
    // The chat-scoped teardown closes the palette with the search panel:
    // no overlay rides onto the login screen.
    expect(paletteModule.paletteAtom()).toBeNull();
    expect(palette()).toBeNull();
  });
});
