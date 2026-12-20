/// <reference lib="dom" />
// App boot, sidebar disclosure and the fingerprint badge.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { TEXTAREA_LINE_PX } from "./index.ts";
import { ATTACHMENTS_STORAGE_KEY } from "@extensions/webui/ui/composer/attachment-store.ts";
import {
  SEEDED_DRAFT,
  SID,
  attach,
  clearSent,
  el,
  els,
  restoreGlobals,
  sent,
  sessionRow,
  store,
  tick,
  ws,
} from "./app-harness.ts";

afterAll(restoreGlobals);

// ── Boot & attach ───────────────────────────────────────────────────────────

describe("app boot (stored token)", () => {
  beforeAll(async () => {
    ws.fireOpen();
    // cron: true attests the cron service is registered, so the header's
    // gated clock button renders (the gate pin lives in the band test below).
    ws.fireMessage({ type: "authOk", cron: true });
    await tick();
  });

  it("the header band spans the top of the app, panes ride the row below it", () => {
    // Layout contract (2026-11-14): #session-info is a direct child of
    // #main-ui, full width, with #workspace-row (sidebar + chat + workbench)
    // as the next sibling. The workbench can open/close without pushing the
    // header, and the sidebar sits under the band, not beside it. The band
    // carries ONLY the global controls; the per-pane identity + toggles
    // (#chat-header) open the chat column.
    const main = el("#main-ui");
    const header = el("#session-info");
    const row = el("#workspace-row");
    expect(header.parentElement).toBe(main);
    expect(row.parentElement).toBe(main);
    expect(el("#chat-area").querySelector("#session-info")).toBeNull();
    const kids = (main as unknown as { children: Element[] }).children;
    expect(kids.indexOf(row)).toBe(kids.indexOf(header) + 1);
    expect(row.querySelector("#sidebar")).not.toBeNull();
    expect(row.querySelector("#chat-area")).not.toBeNull();
    // The band holds the five global controls only (settings/cron/theme/mode/
    // workbench).
    const bandBtns = Array.from(el("#session-info").querySelectorAll("button"));
    expect(bandBtns.map((b) => b.getAttribute("id"))).toEqual([
      "settings-btn",
      "cron-btn",
      "theme-btn",
      "editor-mode-toggle",
      "workbench-toggle",
    ]);
    // #chat-header opens the chat column and owns the moved controls.
    // (The fence chip is conditional on a toolExec posture; the reasoning
    // toggle always renders. Pin the fence's home in the toggle test, which
    // attaches a posture.) The sidebar disclosure belongs to this header
    // too, never the band.
    const chatHeader = el("#chat-header")!;
    expect(chatHeader.parentElement).toBe(el("#chat-area"));
    for (const id of ["sidebar-toggle", "session-label", "thinking-toggle"]) {
      expect(el("#chat-header").querySelector(`#${id}`)).not.toBeNull();
    }
    expect(el("#session-info").querySelector("#thinking-toggle")).toBeNull();
    expect(el("#session-info").querySelector("#sidebar-toggle")).toBeNull();
  });

  it("auto-login opens main-ui with the composer draft restored", () => {
    expect(el("#main-ui").getAttribute("class")).not.toContain("hidden");
    expect(el("#login-screen").getAttribute("class")).toContain("hidden");
    // The connection indicator left the header and renders ONLY while
    // disconnected: connected means zero DOM, not a hidden span.
    expect(document.querySelector("#connection-status")).toBeNull();
    // chatInputRef brought the stored draft back, and the SAME autoResize the
    // input handler runs has ALREADY re-measured the connected node: a
    // restored multi-line draft is expanded at boot, before any key event.
    const box = el("#chat-input") as unknown as {
      value: string;
      style: { height: string };
      selectionStart: number | null;
      selectionEnd: number | null;
    };
    expect(box.value).toBe(SEEDED_DRAFT);
    expect(box.style.height).toBe(`${SEEDED_DRAFT.split("\n").length * TEXTAREA_LINE_PX}px`);
    // The seeded caret record hydrates with the text (the reload lands where
    // the typing left off), and the CLEARED focus marker means the composer
    // took the selection but NOT the focus.
    expect(box.selectionStart).toBe(5);
    expect(box.selectionEnd).toBe(9);
    expect(document.activeElement as unknown as HTMLElement).not.toBe(el("#chat-input"));
    // The steer switch is gone; nothing may resurrect it (steering-on is the
    // default; see the send pin below).
    expect(document.querySelector("#steer-checkbox")).toBeNull();
    expect(document.querySelector("#steer-label")).toBeNull();
  });

  it("attachments staged before the reload come back as chips; dismissing clears the key", async () => {
    const chips = els(".attachment-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.querySelector(".attachment-name")!.textContent).toBe("kept.png");
    expect(chips[0]!.querySelector(".attachment-size")!.textContent).toBe("4 B");
    // Dismiss it here; prepare() clears the seed for every other family.
    els(".attachment-remove")[0]!.click();
    await tick();
    expect(els(".attachment-chip")).toHaveLength(0);
    expect(store.has(ATTACHMENTS_STORAGE_KEY)).toBe(false);
  });

  it("attach fills the header, selects, and sidebar", async () => {
    await attach();
    expect(el("#current-session-id").textContent).toBe(SID.slice(0, 8));
    // The controls are searchable comboboxes now (the section below drives
    // them): the trigger BUTTON shows the current value as its text, and the
    // option list exists only inside the popup. Open once per control to
    // enumerate, then toggle-close the way a user would.
    expect(el("#profile-select").localName).toBe("button");
    expect(el("#profile-select").textContent).toBe("manager");
    el("#profile-select").click();
    await tick();
    expect(els("#profile-select-list [role=option]")).toHaveLength(2);
    el("#profile-select").click();
    await tick();
    expect(document.querySelector(".combobox-popup")).toBeNull();
    expect(el("#model-select").localName).toBe("button");
    expect(el("#model-select").textContent).toBe("m1");
    el("#model-select").click();
    await tick();
    expect(els("#model-select-list [role=option]")).toHaveLength(2);
    el("#model-select").click();
    await tick();
    expect(els(".session-item")).toHaveLength(1);
    expect(els(".log-item")).toHaveLength(1);
  });

  it("the boot deep link was spent on the first connected frame", () => {
    // Read at boot, applied once AUTH is up (nothing may ride the socket
    // before it), and spent: one position view, no second navigation.
    expect(sent("viewLog")).toEqual([{ type: "viewLog", logId: "boot-1", atIndex: 7 }]);
  });
});

// ── Sessions sidebar visibility (chat-header disclosure) ────────────────────
// ONE preference, two shapes (app.tsx sidebarCollapsedAtom): desktop drops
// #sidebar out of the #workspace-row flex row (.sidebar-hidden); mobile
// opens/closes the fixed drawer (.open, the rule that shipped with the
// drawer and had no writer until this button). The class flip is all the
// DOM shows (no CSS engine here); the rules' truth is the pair
// #sidebar.sidebar-hidden / #sidebar.open in styles.css. The suite seeded
// hotdog.sidebarCollapsed="1" before the import so the boot read is
// observable; this section verifies it, then reopens the panel and leaves
// it expanded (the canonical default); prepare() reopens it for the rest.

describe("sessions sidebar visibility (chat-header disclosure)", () => {
  it("boots from the stored pref: .sidebar-hidden, aria-expanded false, nothing rewritten", async () => {
    await attach();
    expect(store.get("hotdog.sidebarCollapsed")).toBe("1"); // read at boot, written only by a toggle
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(true);
    expect(el("#sidebar").classList.contains("open")).toBe(false);
    const btn = el("#sidebar-toggle");
    expect(btn.localName).toBe("button");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Toggle sessions sidebar");
    expect(btn.getAttribute("title")).toBe("Toggle Sessions sidebar"); // position-free: the rail docks left in chat mode, right (beside the chat) in the editor shape
    // First position in the header: the cluster leads with the disclosure,
    // the Session: chip rides right behind it, the status group stays last.
    const kids = el("#chat-header").children;
    expect(kids[0]!.getAttribute("class")).toBe("header-identity-group");
    expect(kids[0]!.children[0]!).toBe(btn);
    expect(kids[0]!.children[1]!.getAttribute("id")).toBe("session-label");
    expect(kids[kids.length - 1]!.getAttribute("class")).toBe("header-status-group");
  });

  it("the glyph is the workbench panel mirrored: fill LEFT (x=4), zero text node, tint inherited", () => {
    const btn = el("#sidebar-toggle");
    expect(btn.textContent).toBe(""); // glyph-only chrome, like its siblings
    expect(btn.querySelector("svg[aria-hidden='true']")).toBeTruthy();
    // Mirror geometry: the outline is the workbench's own, and the solid
    // column lands at x=4 -- the 15.4 fill mirrored about x=12.
    expect(btn.querySelector("rect[x='4']")).toBeTruthy();
    expect(btn.querySelector("rect[x='15.4']")).toBeNull();
    // The workbench toggle keeps its RIGHT fill; the flip is the sidebar's.
    expect(el("#workbench-toggle").querySelector("rect[x='15.4']")).toBeTruthy();
    expect(el("#workbench-toggle").querySelector("rect[x='4']")).toBeNull();
  });

  it("click reopens: .open replaces .sidebar-hidden, aria-expanded follows, the pref persists, the socket stays silent", async () => {
    const before = ws.sent.length;
    el("#sidebar-toggle").click();
    await tick();
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(false);
    expect(el("#sidebar").classList.contains("open")).toBe(true);
    expect(el("#sidebar-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(store.get("hotdog.sidebarCollapsed")).toBe("0");
    // A view preference: nothing goes to the server.
    expect(ws.sent.length).toBe(before);
    // Hiding is CSS-only -- the panel's DOM (and the drawer's state) rides
    // along, which is exactly what the offsetParent-guarded handle expects.
    expect(document.querySelector("#sidebar")).not.toBeNull();
    expect(el("#sidebar").querySelector("#new-session-btn")).toBeTruthy();
  });

  it("the round trip closes and reopens, leaving the app on the default-expanded side", async () => {
    el("#sidebar-toggle").click(); // close
    await tick();
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(true);
    expect(el("#sidebar-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(store.get("hotdog.sidebarCollapsed")).toBe("1");
    el("#sidebar-toggle").click(); // open again: the canonical shape behind us
    await tick();
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(false);
    expect(el("#sidebar-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(store.get("hotdog.sidebarCollapsed")).toBe("0");
  });
});

// ── Header fingerprint badge (whole badge = full-id copy button) ───────────

describe("header fingerprint badge", () => {
  it("clicking the badge copies the FULL session id and flashes the confirmed state", async () => {
    await attach();
    const copied: string[] = [];
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: async (t: string) => {
            copied.push(t);
          },
        },
      },
      configurable: true,
    });
    try {
      clearSent();
      const badge = el("#current-session-id");
      badge.click();
      await tick();
      // The FULL id, not the 8-char text printed on the badge.
      expect(copied).toEqual([SID]);
      expect(badge.classList.contains("copied")).toBe(true);
      // Badge text stays the short display form (the copy/check glyph is a
      // CSS ::after affordance, not DOM text).
      expect(badge.textContent).toBe(SID.slice(0, 8));
      // Copying is inert on the wire.
      expect(ws.sent).toHaveLength(0);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("stays the fingerprint even when the session carries a title", async () => {
    await attach();
    // The bug class: derived titles now ride every title channel the header
    // used to read (rename push + authoritative list), turning the copy
    // button into a headline. The badge text is always the 8-char id.
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "title", value: "Some fine headline" });
    ws.fireMessage({ type: "sessions", sessions: [{ ...sessionRow, title: "Some fine headline" }] });
    await tick();
    expect(el("#current-session-id").textContent).toBe(SID.slice(0, 8));
  });
});


// ── The header's cron gate ──────────────────────────────────────────────────
// The clock button renders only while the daemon's authOk attests cron: a
// daemon without the extension must never show a dead button, and the flag
// is re-read on every authOk (a re-attestation can take it back).

describe("header cron capability gate", () => {
  it("an authOk without the cron flag hides the clock button; with it, shows", async () => {
    expect(el("#cron-btn")).not.toBeNull(); // boot fired authOk cron: true
    ws.fireMessage({ type: "authOk" });
    await tick();
    expect(el("#cron-btn")).toBeNull();
    ws.fireMessage({ type: "authOk", cron: true });
    await tick();
    expect(el("#cron-btn")).not.toBeNull();
  });
});
