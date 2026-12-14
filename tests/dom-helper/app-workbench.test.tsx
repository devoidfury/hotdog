/// <reference lib="dom" />
// Workbench pane, settings dialogs and the chat/editor mode swap.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { workbenchStore } from "@extensions/webui/ui/files/workbench.tsx";
import {
  attach,
  clearSent,
  el,
  els,
  key,
  prepare,
  restoreGlobals,
  sent,
  sentTypes,
  settingsRefresh,
  store,
  tick,
  win,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── Workbench pane (real app wiring) ────────────────────────────────────────────────
// The header chip opens the right-docked pane; the app's own createPanelResize
// instance persists the seam keys hotdog.workbenchWidth /
// hotdog.workbenchCollapsed; the tab strip paints from the workbench-state
// store through the app's subscription. Leaves the pane collapsed, exactly as
// a first visit would.

describe("workbench pane (real app wiring)", () => {
  const wbHandle = (): HTMLElement => {
    const h = el("#workbench-resize");
    const any = h as unknown as Record<string, unknown>;
    any.offsetParent ??= {};
    any.setPointerCapture ??= () => {};
    return h;
  };
  const wbPointer = (type: string, over: Record<string, unknown> = {}): void => {
    const h = wbHandle();
    h.dispatchEvent({ type, currentTarget: h, ...over } as unknown as Event);
  };

  it("boots first-run collapsed: the seed persisted, no pane DOM at all", async () => {
    await attach();
    expect(store.get("hotdog.workbenchCollapsed")).toBe("1"); // init()'s first-run seed
    expect(el("#workbench-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("#workbench-panel")).toBeNull();
  });

  it("the chip opens the pane, aria-expanded follows, and the handle carries the seam's aria", async () => {
    el("#workbench-toggle").click();
    await tick();
    expect(el("#workbench-panel")).toBeTruthy();
    expect(el("#workbench-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(el("#workbench-toggle").getAttribute("title")).toBe("Toggle Workbench (right pane sidebar)");
    expect(store.get("hotdog.workbenchCollapsed")).toBe("0");
    const h = wbHandle();
    expect(h.getAttribute("role")).toBe("separator");
    expect(h.getAttribute("aria-orientation")).toBe("vertical");
    // Stubbed viewport 1200: max = max(320, min(1680, 1200*0.6)) = 720.
    expect(h.getAttribute("aria-valuenow")).toBe("420");
    expect(h.getAttribute("aria-valuemin")).toBe("320");
    expect(h.getAttribute("aria-valuemax")).toBe("720");
  });

  it("dragging RIGHT shrinks (nearEdge) and release writes hotdog.workbenchWidth", () => {
    wbPointer("pointerdown", { pointerId: 1, clientX: 900 });
    wbPointer("pointermove", { pointerId: 1, clientX: 960 });
    const docStyle = (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style;
    expect(docStyle.getPropertyValue("--workbench-width")).toBe("360px");
    wbPointer("pointerup", { pointerId: 1, clientX: 960 });
    expect(store.get("hotdog.workbenchWidth")).toBe("360");
  });

  it("End on a wide viewport lifts the pane to the new static max", () => {
    // 0.6*3000 = 1800 sits above the static 1680: the px max now binds, so a
    // wide screen really can hand the workbench most of its width.
    win.innerWidth = 3000;
    key(wbHandle(), "End", { currentTarget: wbHandle() });
    expect(wbHandle().getAttribute("aria-valuenow")).toBe("1680");
    expect(store.get("hotdog.workbenchWidth")).toBe("1680");
    // Back to the stubbed viewport; double-click restores the default width
    // and forgets the key, leaving the suite state clean.
    win.innerWidth = 1200;
    wbPointer("dblclick");
    expect(wbHandle().getAttribute("aria-valuenow")).toBe("420");
    expect(store.has("hotdog.workbenchWidth")).toBe(false);
  });

  it("tabs injected through the state module paint the strip; emptying it leaves the sticky tree seat", async () => {
    workbenchStore.open({ id: "w1", kind: "placeholder", label: "a.ts", dirty: false });
    await tick();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toEqual(["Files", "a.ts"]);
    workbenchStore.close("w1");
    await tick();
    // The sticky tree seat keeps the strip; the body keeps the honest line.
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toEqual(["Files"]);
    expect(el("#workbench-empty").textContent).toBe("Files will open here");
  });

  it("the second toggle closes the pane and leaves the app collapsed", async () => {
    el("#workbench-toggle").click();
    await tick();
    expect(document.querySelector("#workbench-panel")).toBeNull();
    expect(store.get("hotdog.workbenchCollapsed")).toBe("1");
  });
});

// ── Workbench workspace-tree dock pin (the tree header's disclosure) ───────
// ONE stored preference (hotdog.workbenchTreePinned) + the pane-width gate
// (>= WORKBENCH_TREE_PIN_MIN_WIDTH = the default 420): pinning docks the
// workspace tree as a fixed left column inside the dock and seats the
// "files" tab nowhere; releasing restores every seat. Below the min the
// pin auto-releases and the button hides while the preference survives
// for the next wide pane. The projection combos live in workbench.test.tsx
// (shell); this section pins the app wiring, the gate and the storage. The
// key boots UNWRITTEN (default tab mode) -- pinned below before anything
// can write it. The section leaves no trace: key back at "0", width key
// forgotten, tabs closed, pane collapsed.

describe("workbench workspace-tree dock pin (real app wiring)", () => {
  const treePinBtn = (): HTMLElement | null =>
    els("#workbench-panel .file-reload-btn").find(
      (b) => b.getAttribute("aria-label") === "Toggle workspace tree dock",
    ) ?? null;
  const handle = (): HTMLElement => {
    const h = el("#workbench-resize");
    const any = h as unknown as Record<string, unknown>;
    any.offsetParent ??= {};
    any.setPointerCapture ??= () => {};
    return h;
  };
  const seamPointer = (type: string, over: Record<string, unknown> = {}): void => {
    const h = handle();
    h.dispatchEvent({ type, currentTarget: h, ...over } as unknown as Event);
  };

  it("opens at default width: the button rides right of Refresh, unpressed, the key never written", async () => {
    await attach();
    expect(store.has("hotdog.workbenchTreePinned")).toBe(false); // read at boot; a toggle is the only writer
    el("#workbench-toggle").click();
    await tick();
    workbenchStore.open({ id: "files", kind: "files", label: "Files", dirty: false });
    await tick();
    const btn = treePinBtn();
    expect(btn).toBeTruthy();
    expect(btn!.getAttribute("aria-expanded")).toBe("false");
    expect(btn!.textContent).toBe(""); // glyph-only, like the whole chip family
    expect(btn!.querySelectorAll("rect[height='3.2']")).toHaveLength(3); // the lined dock
    // Right of Refresh in the tree header's actions group.
    const kids = el(".ft-header-actions").children;
    expect(kids[0]!.getAttribute("aria-label")).toBe("Refresh");
    expect(kids[1]!).toBe(btn!);
    // Flat life: the tree is the active tab's body, not a column.
    expect(document.querySelector(".workbench-tree-col")).toBeNull();
    expect(el("#wtab-files").getAttribute("aria-selected")).toBe("true");
  });

  it("the click docks: class, column, unseated files tab, honest empty body, pref written; the socket stays silent", async () => {
    const before = ws.sent.length;
    treePinBtn()!.click();
    await tick();
    expect(el("#workbench-panel").getAttribute("class")).toContain("workbench-tree-pinned");
    expect(document.querySelector(".workbench-tree-col .file-tree")).toBeTruthy();
    expect(document.querySelector("#workbench-body .file-tree")).toBeNull(); // not doubled
    expect(document.querySelector("#wtab-files")).toBeNull(); // no seat while docked
    expect(document.querySelector("#workbench-tabs")).toBeNull(); // nothing selectable: no tablist
    expect(document.querySelector("#workbench-open-files")).toBeNull(); // docked already: no entry into a seatless tab
    expect(el("#workbench-empty").textContent).toBe("Files will open here");
    expect(el(".workbench-tree-col #workbench-tree-pin").getAttribute("aria-expanded")).toBe("true");
    // The docked column carries its OWN handle at its right border (the tree
    // <> file-viewer line) in THIS shape too: the seam is wired in both modes,
    // so the docked tree is resizable and can never starve the viewer side.
    // Stubbed viewport 1200: the 0.3 fraction says 360, but the dock's own 420
    // minus the 200 viewer floor binds first -- and the reported value is
    // shape-clamped like the CSS cap (the tree's 260 default renders 220 here
    // and grows back to 260 with the wide editor pane), so the handle never
    // claims a width the dock cannot show.
    const seam = el("#tree-col-resize");
    expect(seam.getAttribute("role")).toBe("separator");
    expect(seam.getAttribute("aria-orientation")).toBe("vertical");
    expect(seam.getAttribute("aria-label")).toBe("Resize workspace tree width");
    expect(seam.getAttribute("aria-valuenow")).toBe("220"); // 260 default, dock-capped
    expect(seam.getAttribute("aria-valuemin")).toBe("150");
    expect(seam.getAttribute("aria-valuemax")).toBe("220");
    expect(store.has("hotdog.treeColWidth")).toBe(false); // a mount writes nothing
    expect(store.get("hotdog.workbenchTreePinned")).toBe("1");
    expect(ws.sent.length).toBe(before); // a view preference speaks no wire
  });

  it("file tabs ride beside the docked tree", async () => {
    workbenchStore.open({ id: "/x.ts", kind: "file", label: "x.ts", dirty: false });
    await tick();
    expect(els("#workbench-tabs .workbench-tab")).toHaveLength(1); // only the file keeps a seat
    expect(document.querySelector("#workbench-empty")).toBeNull();
    expect(el("#workbench-body .workbench-tab-body")).toBeTruthy();
    expect(document.querySelector(".workbench-tree-col .file-tree")).toBeTruthy();
  });

  it("drag below 420 RELEASES the pin (button hides, files tab reseats, the pref survives); dragging back re-applies", async () => {
    // nearEdge: drag RIGHT by 60 shrinks 420 -> 360 (the seam's own pin).
    seamPointer("pointerdown", { pointerId: 1, clientX: 900 });
    seamPointer("pointermove", { pointerId: 1, clientX: 960 });
    seamPointer("pointerup", { pointerId: 1, clientX: 960 });
    await tick();
    expect(treePinBtn()).toBeNull(); // a narrow pane pins nothing
    expect(el("#workbench-panel").getAttribute("class") ?? "").not.toContain("workbench-tree-pinned");
    expect(document.querySelector(".workbench-tree-col")).toBeNull();
    expect(el("#wtab-files")).toBeTruthy(); // back in its seat
    expect(store.get("hotdog.workbenchTreePinned")).toBe("1"); // the want survives the refused can
    // And wide again: the preference re-applies itself, no re-click.
    seamPointer("pointerdown", { pointerId: 1, clientX: 960 });
    seamPointer("pointermove", { pointerId: 1, clientX: 900 });
    seamPointer("pointerup", { pointerId: 1, clientX: 900 });
    await tick();
    expect(el("#workbench-panel").getAttribute("class")).toContain("workbench-tree-pinned");
    expect(treePinBtn()!.getAttribute("aria-expanded")).toBe("true");
  });

  it("the release click, the width reset, and the teardown leave the app exactly as it was", async () => {
    treePinBtn()!.click();
    await tick();
    expect(el("#workbench-panel").getAttribute("class") ?? "").not.toContain("workbench-tree-pinned");
    expect(store.get("hotdog.workbenchTreePinned")).toBe("0");
    expect(el("#wtab-files")).toBeTruthy();
    expect(document.querySelector(".workbench-tree-col")).toBeNull();
    // Suite hygiene: double-click resets the seam width AND forgets the key;
    // close every injected tab; collapse the pane -- first-visit shape.
    seamPointer("dblclick");
    expect(store.has("hotdog.workbenchWidth")).toBe(false);
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
    el("#workbench-toggle").click();
    await tick();
    expect(document.querySelector("#workbench-panel")).toBeNull();
  });
});

// ── Chat/Editor mode (top-band swap; the dock flag keeps its meaning) ──────
// One class on #workspace-row is the whole structural story the DOM can
// show (no CSS engine here -- the layout's truth is the CHAT/EDITOR MODE
// block in styles.css): the mode swaps what the slots WEAR, never re-parents
// anything, and the collapse flag keeps meaning "the right dock is closed"
// whichever tenant the dock carries, and the SESSIONS SIDEBAR travels to
// the right dock beside the chat -- it never disappears, so neither does
// its disclosure. Entering the mode PINS the tree through
// the pref's own path (the default is [tree | viewer]) but the pin button
// stays live: one release frees the viewer to the full workspace -- the
// focus shape -- and the tree rides as a tab again. The dock is TWO numbers
// and each border carries the handle that owns it: #dock-resize (mounted on
// #workspace-row) sizes the sessions+chat BLOCK at its left border, the
// sidebar's own handle sizes the RAIL at the sessions<->chat line, and
// #tree-col-resize stays the tree rail's own seam. The suite
// starts from the shape the dock-pin teardown left (chat mode, dock
// collapsed, tree unpinned) and leaves exactly that shape behind it.

describe("chat/editor mode (top-band toggle)", () => {
  const wireSeam = (id: string): HTMLElement => {
    const h = el(id);
    const any = h as unknown as Record<string, unknown>;
    any.offsetParent ??= {};
    any.setPointerCapture ??= () => {};
    return h;
  };
  const dragSeam = (id: string, type: string, over: Record<string, unknown> = {}): void => {
    const h = wireSeam(id);
    h.dispatchEvent({ type, currentTarget: h, ...over } as unknown as Event);
  };
  const treePinBtn = (): HTMLElement | null =>
    els("#workbench-panel .file-reload-btn").find(
      (b) => b.getAttribute("aria-label") === "Toggle workspace tree dock",
    ) ?? null;

  it("boots in chat mode from the stored '0': no swap class, the key never rewritten", async () => {
    await attach();
    expect(store.get("hotdog.editorMode")).toBe("0");
    expect((el("#workspace-row").getAttribute("class") ?? "")).not.toContain("editor-mode");
    const btn = el("#editor-mode-toggle");
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Toggle chat/editor mode");
    expect(btn.getAttribute("title")).toContain("Editor mode off");
    expect(btn.textContent).toBe(""); // glyph-only chrome, like the whole band
    expect(btn.querySelector("svg[aria-hidden='true']")).toBeTruthy();
    expect(btn.querySelectorAll("path")).toHaveLength(4); // two mirrored arrow runs
    // Chat mode owns the labels: the dock's tenant is the workbench.
    expect(el("#workbench-toggle").getAttribute("aria-label")).toBe("Toggle workbench pane");
    expect(document.querySelector("#dock-resize")).toBeNull(); // the dock's seam is editor-only
    expect(document.querySelector("#tree-col-resize")).toBeNull(); // and the tree's follows the COLUMN (unpinned here)
  });

  it("enters with the dock CLOSED and leaves it closed: the panel mounts, tree PINNED by default (the button stays live), the chat hides without unmounting", async () => {
    expect(document.querySelector("#workbench-panel")).toBeNull(); // the resting shape
    const chatBefore = el("#chat-area");
    const listBefore = el("#message-list"); // the imperative transcript's home
    const sidebarPrefBefore = store.get("hotdog.sidebarCollapsed"); // whatever the suite left
    clearSent();
    el("#editor-mode-toggle").click();
    await tick();
    expect(el("#workspace-row").getAttribute("class")).toContain("editor-mode");
    expect(el("#editor-mode-toggle").getAttribute("aria-pressed")).toBe("true");
    expect(el("#editor-mode-toggle").getAttribute("title")).toContain("Editor mode on");
    expect(store.get("hotdog.editorMode")).toBe("1");
    // The workspace default: [tree | viewer]. The pin rides the SAME pref the
    // dock uses (entering the mode wrote it through the toggle's own path;
    // leaving takes it back -- one preference, two shapes, no shadow).
    expect(store.get("hotdog.workbenchTreePinned")).toBe("1");
    expect(el("#workbench-panel").getAttribute("class")).toContain("workbench-tree-pinned");
    expect(document.querySelector(".workbench-tree-col .file-tree")).toBeTruthy();
    expect(els("#workbench-panel .file-reload-btn").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Refresh",
      "Toggle workspace tree dock", // the release stays ONE CLICK away even here
    ]);
    expect(treePinBtn()!.getAttribute("aria-expanded")).toBe("true");
    // The tree column carries its own seam's handle (not the rail's).
    expect(el("#tree-col-resize").getAttribute("aria-label")).toBe("Resize workspace tree width");
    // Zero file tabs: the strip stays silent, the empty line speaks, and the
    // tree-entry button cannot re-activate a seatless tab.
    expect(document.querySelector("#workbench-tabs")).toBeNull();
    expect(el("#workbench-empty").textContent).toBe("Files will open here");
    expect(document.querySelector("#workbench-open-files")).toBeNull();
    // The chat is the docked thing, HIDDEN by the shared flag -- hidden,
    // never gone: the same live nodes ride under the hide.
    expect(el("#chat-area").getAttribute("class")).toContain("chat-dock-hidden");
    expect(el("#chat-area")).toBe(chatBefore);
    expect(el("#message-list")).toBe(listBefore);
    // The sessions rail travels with the dock: still mounted (while the dock
    // is CLOSED the CSS hides it -- owner ruling 2026-11-14, pinned in
    // webui-editor-dock-css.test.ts; the dom-helper has no CSSOM), still on
    // its own pref (mode flips never rewrite it), and its disclosure's
    // machinery stays live -- in this shape the rail sits right beside the
    // chat header.
    const disclosure = el("#sidebar-toggle");
    expect(disclosure.getAttribute("aria-expanded")).toBe(sidebarPrefBefore === "1" ? "false" : "true");
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(sidebarPrefBefore === "1");
    expect(store.get("hotdog.sidebarCollapsed")).toBe(sidebarPrefBefore);
    disclosure.click();
    await tick();
    expect(el("#sidebar").classList.contains("sidebar-hidden")).toBe(sidebarPrefBefore !== "1");
    expect(store.get("hotdog.sidebarCollapsed")).toBe(sidebarPrefBefore === "1" ? "0" : "1");
    disclosure.click(); // back where the suite found it
    await tick();
    expect(store.get("hotdog.sidebarCollapsed")).toBe(sidebarPrefBefore);
    // The dock toggle changes tenant honestly.
    expect(el("#workbench-toggle").getAttribute("aria-label")).toBe("Toggle chat dock");
    expect(el("#workbench-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(el("#dock-resize").getAttribute("aria-label")).toBe("Resize the right dock");
    // Entering the mode IS a tree open: exactly the roots listing goes out
    // (no path), so the rail never stares at a request nobody sent.
    expect(sent("listDir")).toHaveLength(1);
    expect("path" in sent<{ path?: unknown }>("listDir")[0]!).toBe(false);
  });

  it("one pin release frees the FULLSCREEN viewer: the tree drops to a tab, its handle goes; re-pinning docks it back", async () => {
    treePinBtn()!.click();
    await tick();
    expect((el("#workbench-panel").getAttribute("class") ?? "")).not.toContain("workbench-tree-pinned");
    expect(document.querySelector(".workbench-tree-col")).toBeNull();
    expect(store.get("hotdog.workbenchTreePinned")).toBe("0");
    // No column, no handle for a column that is not there.
    expect(document.querySelector("#tree-col-resize")).toBeNull();
    // The store never learned the tab in this suite, so the freed workspace
    // shows the honest empty line -- and the strip's sticky tree seat is
    // the entry back (the store's seat arrives on the click).
    expect(el("#workbench-empty").textContent).toBe("Files will open here");
    clearSent();
    el("#wtab-files").click();
    await tick();
    expect(sent("listDir")).toHaveLength(1); // opening the tree re-requests (doctrine)
    expect(el("#wtab-files").getAttribute("aria-selected")).toBe("true");
    expect(el("#workbench-body .file-tree")).toBeTruthy(); // the tree as a TAB
    // And the pin button rides the tab body's header too (same FileTree).
    expect(treePinBtn()!.getAttribute("aria-expanded")).toBe("false");
    treePinBtn()!.click();
    await tick();
    expect(document.querySelector(".workbench-tree-col .file-tree")).toBeTruthy();
    expect(document.querySelector("#wtab-files")).toBeNull(); // back off its seat
    expect(el("#tree-col-resize")).toBeTruthy(); // the handle follows the column
    expect(store.get("hotdog.workbenchTreePinned")).toBe("1");
  });

  it("the shared flag now steers the CHAT: the disclosure opens the dock; each handle sizes the border it owns", async () => {
    el("#workbench-toggle").click();
    await tick();
    expect((el("#chat-area").getAttribute("class") ?? "")).not.toContain("chat-dock-hidden");
    expect(el("#workbench-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(el("#workbench-panel").getAttribute("class")).toContain("workbench-tree-pinned");
    expect(store.get("hotdog.workbenchCollapsed")).toBe("0");
    // THE BLOCK (D). #dock-resize rides the dock's LEFT edge (the
    // viewer<->sessions line) on its own seam: nearEdge, so dragging LEFT by
    // 60 grows the whole sessions+chat block, and the RAIL's number is none
    // of its business. Stubbed viewport 1200 caps D at 0.6*1200 = 720 --
    // exactly the default -- so the drag lifts the window first and puts it
    // back (the workbench suite's wide-End idiom). Starts read live, never
    // hardcoded: the seam is shared module state.
    const dockStart = Number(el("#dock-resize").getAttribute("aria-valuenow"));
    const railStart = Number(el("#sidebar-resize").getAttribute("aria-valuenow"));
    const railKeyBefore = store.get("hotdog.sidebarWidth");
    win.innerWidth = 2000;
    dragSeam("#dock-resize", "pointerdown", { pointerId: 7, clientX: 900 });
    dragSeam("#dock-resize", "pointermove", { pointerId: 7, clientX: 840 });
    dragSeam("#dock-resize", "pointerup", { pointerId: 7, clientX: 840 });
    win.innerWidth = 1200;
    await tick();
    expect(el("#dock-resize").getAttribute("aria-valuenow")).toBe(String(dockStart + 60));
    expect(store.get("hotdog.editorDockWidth")).toBe(String(dockStart + 60));
    expect(store.get("hotdog.sidebarWidth")).toBe(railKeyBefore); // the rail did not move
    // The tree rail's OWN seam sizes it through #tree-col-resize (the
    // column flexes to --tree-col-width): far-edge grammar, drag RIGHT by
    // 60 grows it by 60. It never touches --sidebar-width (that stays the
    // docked sessions rail's number).
    const treeStart = Number(el("#tree-col-resize").getAttribute("aria-valuenow"));
    dragSeam("#tree-col-resize", "pointerdown", { pointerId: 8, clientX: 200 });
    dragSeam("#tree-col-resize", "pointermove", { pointerId: 8, clientX: 260 });
    dragSeam("#tree-col-resize", "pointerup", { pointerId: 8, clientX: 260 });
    await tick();
    expect(el("#tree-col-resize").getAttribute("aria-valuenow")).toBe(String(treeStart + 60));
    expect(store.get("hotdog.treeColWidth")).toBe(String(treeStart + 60));
    expect(store.get("hotdog.sidebarWidth")).not.toBe(String(treeStart + 60));
    // THE RAIL (S). The sidebar's own handle stays live in this shape -- its
    // border IS the sessions<->chat line -- and it drags the RAIL only:
    // far-edge grammar (drag RIGHT by 60 widens the rail), the chat column
    // absorbs the difference, so D and the block's outer edges hold. The
    // seam caps the rail at D - CHAT_DOCK_MIN_WIDTH (280) in editor mode
    // and 0.6*1200 = 720 on the stub, both far above a +60 step.
    dragSeam("#sidebar-resize", "pointerdown", { pointerId: 9, clientX: 600 });
    dragSeam("#sidebar-resize", "pointermove", { pointerId: 9, clientX: 660 });
    dragSeam("#sidebar-resize", "pointerup", { pointerId: 9, clientX: 660 });
    await tick();
    expect(el("#sidebar-resize").getAttribute("aria-valuenow")).toBe(String(railStart + 60));
    expect(store.get("hotdog.sidebarWidth")).toBe(String(railStart + 60));
    expect(el("#dock-resize").getAttribute("aria-valuenow")).toBe(String(dockStart + 60));
    expect(store.get("hotdog.editorDockWidth")).toBe(String(dockStart + 60));
  });

  it("leaving the mode hands the layout back with both flags intact; the teardown restores the first-visit shape", async () => {
    // Forget every width the drags wrote (each seam forgets its own key on
    // reset). The rail's pref must end UNWRITTEN like the rest of the suite
    // left it -- later sections never saw a stored sidebarWidth.
    dragSeam("#dock-resize", "dblclick");
    dragSeam("#tree-col-resize", "dblclick");
    dragSeam("#sidebar-resize", "dblclick");
    await tick();
    expect(store.has("hotdog.editorDockWidth")).toBe(false);
    expect(store.has("hotdog.treeColWidth")).toBe(false);
    expect(store.has("hotdog.sidebarWidth")).toBe(false);
    el("#editor-mode-toggle").click(); // back to chat -- the dock is OPEN, so the pane returns open
    await tick();
    expect((el("#workspace-row").getAttribute("class") ?? "")).not.toContain("editor-mode");
    expect((el("#chat-area").getAttribute("class") ?? "")).not.toContain("chat-dock-hidden");
    expect(el("#workbench-panel")).toBeTruthy(); // the shared flag: dock open means the pane shows
    // The pin pref rode along into the dock (420 passes the gate): one
    // preference means the same column question in either shape.
    expect(el("#workbench-panel").getAttribute("class")).toContain("workbench-tree-pinned");
    expect(el("#sidebar-toggle").localName).toBe("button"); // the disclosure never left
    expect(el("#sidebar")).toBeTruthy(); // and neither did the rail
    expect(el("#workbench-toggle").getAttribute("aria-label")).toBe("Toggle workbench pane");
    expect(document.querySelector("#dock-resize")).toBeNull(); // the editor dock's seam leaves with the mode
    // The tree column's handle does NOT: it follows the COLUMN, and the pin
    // rode along into the dock, so the chat-mode tree <> viewer border keeps
    // its seam (which is exactly where it lives in the docked shape).
    expect(el("#tree-col-resize").getAttribute("aria-label")).toBe("Resize workspace tree width");
    expect(store.get("hotdog.editorMode")).toBe("0");
    // Suite hygiene: release the pin (the dock-pin section's shape), close
    // the injected tab, collapse the dock -- first-visit shape.
    treePinBtn()!.click();
    await tick();
    expect(store.get("hotdog.workbenchTreePinned")).toBe("0");
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
    el("#workbench-toggle").click();
    await tick();
    expect(document.querySelector("#workbench-panel")).toBeNull();
    expect(store.get("hotdog.workbenchCollapsed")).toBe("1");
  });
});

// The shared editor snapshot the settings suites paint (module scope: both
// the viewer rail-filter test and the editor suite ride it).
const editPayload = (requestId: number): Record<string, unknown> => ({
  type: "configSnapshotResult",
  requestId,
  ts: 1700000000000,
  configDir: "/cfg",
  files: [{ path: "/cfg/defaults.json", inUse: true, status: "ok" }],
  findings: [],
  sections: [
    {
      name: "webui",
      rows: [
        { key: "webui.port", description: "WebUI server port", default: 3000, file: 3000, resolved: 3000, edit: { type: "number" } },
        { key: "webui.host", description: "WebUI server host", default: "127.0.0.1", resolved: "127.0.0.1" },
        { key: "webui.apiKey", description: "API key for login authentication.", default: null, resolved: null, leafSecret: true, redacted: true },
        { key: "webui.enabled", description: "Enable the WebUI", default: true, resolved: true, edit: { type: "boolean" } },
      ],
    },
    {
      name: "providers",
      // Card-shaped snapshot (server groundwork 2026-11-11): the top `providers`
      // chrome (section heading), then per element a chrome HEADER row (NO edit
      // stamp -- the card header owns it; a wholesale container write is refused
      // as provider-list chrome) followed by the element's field rows.
      rows: [
        { key: "providers", description: "Model providers", file: [{ name: "p1" }, { name: "p2" }] },
        { key: "providers[0]", description: "Provider entry", file: { name: "p1", url: "http://127.0.0.1:8000/v1" } },
        { key: "providers[0].url", description: "Provider base URL", file: "http://127.0.0.1:8000/v1", edit: { type: "string" } },
        { key: "providers[0].apiKey", description: "Provider API key.", leafSecret: true, file: null, redacted: true, edit: { type: "string", writeOnly: true } },
        { key: "providers[1]", description: "Provider entry", file: { name: "p2", url: "http://127.0.0.1:8100/v1" } },
        { key: "providers[1].url", description: "Provider base URL", file: "http://127.0.0.1:8100/v1", edit: { type: "string" } },
      ],
    },
    {
      name: "workspace",
      rows: [
        { key: "workspace.paths", description: "Workspace roots", file: ["/home/u/proj"], edit: { type: "json" } },
      ],
    },
    {
      name: "loop-detect",
      rows: [
        { key: "loopDetect.repeatThreshold", description: "Identical repeats before the first nudge", default: 3, resolved: 3, edit: { type: "integer", minimum: 2, maximum: 12 } },
      ],
    },
  ],
});

// ── Settings viewer (settings button -> dialog, real app wiring) ───────────

describe("settings viewer (real app wiring)", () => {
  const snapshotPayload = (requestId: number): Record<string, unknown> => ({
    type: "configSnapshotResult",
    requestId,
    ts: 1700000000000,
    configDir: "/cfg",
    files: [{ path: "/cfg/defaults.json", inUse: true, status: "ok" }],
    findings: [],
    sections: [
      {
        name: "core",
        rows: [
          { key: "theme", description: "Theme", default: "dark", file: "light", resolved: "light" },
          { key: "apiKey", leafSecret: true, redacted: true, resolved: null },
        ],
      },
    ],
  });

  it("the settings button opens the dialog and re-fetches; matching reply paints; Escape returns focus", async () => {
    await attach();
    clearSent();
    // Chip chrome (the .toggleable fill, not the browser-default grey) +
    // the pressed state mirrors the dialog (owner 2026-11-09).
    expect(el("#settings-btn").getAttribute("class")).toContain("toggleable");
    expect(el("#settings-btn").getAttribute("title")).toBe("Settings Menu");
    expect(el("#settings-btn").textContent).toBe("");
    expect(el("#settings-btn").getAttribute("aria-expanded")).toBe("false");
    el("#settings-btn").click();
    await tick();
    expect(el("#settings-btn").getAttribute("aria-expanded")).toBe("true");
    const reqs = sent<{ requestId: number }>("configSnapshot");
    expect(reqs).toHaveLength(1);
    const dialog = el("#settings-view");
    expect(dialog.getAttribute("role")).toBe("dialog");
    // openSettings focuses the dialog root (queueMicrotask idiom).
    expect(document.activeElement).toBe(dialog);
    ws.fireMessage(snapshotPayload(reqs[0]!.requestId));
    await tick();
    // The Zed row renders the DERIVED label; the redaction wording survives.
    expect(el(".settings-row").getAttribute("data-key")).toBe("theme");
    expect(el(".settings-row .settings-row-label").textContent).toBe("Theme");
    expect(el("#settings-view").textContent).toContain("set (redacted)");
    // The rail: search input + the category list with counts.
    expect(el(".settings-search")).toBeTruthy();
    expect(el(".settings-cat .settings-cat-title").textContent).toBe("All settings");
    key(el("#settings-view"), "Escape");
    await tick();
    expect(document.querySelector("#settings-view")).toBeNull();
    expect(document.activeElement).toBe(el("#settings-btn"));
    expect(el("#settings-btn").getAttribute("aria-expanded")).toBe("false");
  });

  it("every open re-fetches with a fresh id and stale replies drop", async () => {
    await attach();
    clearSent();
    el("#settings-btn").click();
    await tick();
    // Live-at-open: one open issues exactly one configSnapshot request.
    expect(sent("configSnapshot").length).toBe(1);
    const first = sent<{ requestId: number }>("configSnapshot").pop()!;
    // A stale reply (older id) must not paint anything.
    ws.fireMessage(snapshotPayload(first.requestId - 1));
    await tick();
    expect(document.querySelector(".settings-row")).toBeNull();
    // Close + reopen: a NEW request id goes out (config may have changed).
    key(el("#settings-view"), "Escape");
    await tick();
    clearSent();
    el("#settings-btn").click();
    await tick();
    const second = sent<{ requestId: number }>("configSnapshot").pop()!;
    expect(second.requestId).toBeGreaterThan(first.requestId);
    ws.fireMessage(snapshotPayload(second.requestId));
    await tick();
    expect(els(".settings-row").length).toBe(2);
  });

  it("Refresh re-issues with a fresh id; the ✕ button hands focus back to the settings button", async () => {
    await attach();
    clearSent();
    el("#settings-btn").click();
    await tick();
    const first = sent<{ requestId: number }>("configSnapshot").pop()!;
    const refresh = settingsRefresh();
    // The glyph-button standard: zero text; the aria-label (above) + the
    // glyph carry the button.
    expect(refresh.textContent).toBe("");
    expect(refresh.querySelector(".file-reload-glyph[aria-hidden='true']")).toBeTruthy();
    // Opened snapshot still in flight: Refresh is busy-disabled, so this
    // scripted dispatch (not a trusted click) models the pre-repaint race
    // and drives the superseded-id drop below.
    refresh.dispatchEvent(new Event("click"));
    await tick();
    const second = sent<{ requestId: number }>("configSnapshot").pop()!;
    expect(second.requestId).toBeGreaterThan(first.requestId);
    // An in-flight reply for the superseded id drops even though it lands after.
    ws.fireMessage(snapshotPayload(first.requestId));
    await tick();
    expect(document.querySelector(".settings-row")).toBeNull();
    ws.fireMessage(snapshotPayload(second.requestId));
    await tick();
    expect(els(".settings-row").length).toBe(2);
    els(".settings-close")[0]!.click();
    await tick();
    expect(document.querySelector("#settings-view")).toBeNull();
    expect(document.activeElement).toBe(el("#settings-btn"));
  });

  it("the rail filters: a category click filters the pane, the search flattens, closing resets both", async () => {
    await attach();
    el("#settings-btn").click();
    await tick();
    const req = sent<{ requestId: number }>("configSnapshot").pop()!;
    ws.fireMessage(editPayload(req.requestId));
    await tick();
    clearSent();
    // Click the Providers category: the card layout paints (one card per
    // element; the chrome heading + header rows are card chrome, NOT flat
    // .settings-row dumps; the field rows live inside their card body).
    const provCat = els(".settings-cat").find((c) => c.querySelector(".settings-cat-title")!.textContent === "Providers")!;
    provCat.click();
    await tick();
    expect(els(".settings-provider-card").map((c) => c.getAttribute("data-key"))).toEqual(["providers[0]", "providers[1]"]);
    expect(els(".settings-row").map((r) => r.getAttribute("data-key"))).toEqual([
      "providers[0].url",
      "providers[0].apiKey",
      "providers[1].url",
    ]);
    // The search box (live, client-side): matches keyPath AND description,
    // flattening across categories with a chip naming each row's home. The
    // RAIL filters too: only Providers holds a match, count at match level.
    const search = el(".settings-search");
    (search as unknown as { value: string }).value = "base url";
    search.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    expect(els(".settings-row").map((r) => r.getAttribute("data-key"))).toEqual(["providers[0].url", "providers[1].url"]);
    expect(el(".settings-row .settings-cat-chip")!.textContent).toBe("Providers");
    expect(els(".settings-cat").map((c) => c.querySelector(".settings-cat-title")!.textContent)).toEqual(["All settings", "Providers"]);
    expect(els(".settings-cat").map((c) => c.querySelector(".settings-cat-count")!.textContent)).toEqual(["2", "2"]);
    // Escape inside a non-empty box clears the search FIRST and does NOT close
    // (owner 2026-11-11, mirroring the JSON-collapse precedent). The rail
    // returns to snapshot truth; the surviving Providers selection narrows
    // the restored pane -- the field's live value goes down with the query.
    key(el("#settings-view"), "Escape");
    await tick();
    expect(el("#settings-view")).toBeTruthy();
    expect(els(".settings-search")[0]!.getAttribute("value") ?? "").toBe("");
    expect((els(".settings-search")[0] as unknown as { value: string }).value).toBe("");
    expect(els(".settings-row").map((r) => r.getAttribute("data-key"))).toEqual([
      "providers[0].url",
      "providers[0].apiKey",
      "providers[1].url",
    ]);
    expect(els(".settings-cat").map((c) => c.querySelector(".settings-cat-title")!.textContent)).toEqual([
      "All settings",
      "WebUI",
      "Providers",
      "Loop Detect",
      "Workspace",
    ]);
    expect(els(".settings-cat").map((c) => c.querySelector(".settings-cat-count")!.textContent)).toEqual(["8", "4", "2", "1", "1"]);
    // Escape with the box empty now closes. Closing retires the filter state:
    // the next visit is the full sweep.
    key(el("#settings-view"), "Escape");
    await tick();
    expect(document.querySelector("#settings-view")).toBeNull();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(editPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
    expect(els(".settings-row").length).toBe(9);
    expect(els(".settings-search")[0]!.getAttribute("value") ?? "").toBe("");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("the search x button clears the query, restores the unfiltered pane and the full rail, and keeps focus in the box", async () => {
    await attach();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(editPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
    const search = el(".settings-search");
    expect(el(".settings-search-clear")).toBeNull(); // empty box: no affordance at all
    (search as unknown as { value: string }).value = "port";
    search.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    expect(els(".settings-row").map((r) => r.getAttribute("data-key"))).toEqual(["webui.port"]);
    expect(els(".settings-search-clear")).toHaveLength(1);
    search.focus();
    els(".settings-search-clear")[0]!.click();
    await tick();
    expect(els(".settings-search-clear")).toHaveLength(0); // the x retires with the query
    expect(document.activeElement).toBe(search); // focus stayed in the search field
    expect((els(".settings-search")[0] as unknown as { value: string }).value).toBe("");
    // Unfiltered group list + full snapshot-truth rail are back.
    expect(els(".settings-row").length).toBe(9);
    expect(els(".settings-cat").map((c) => c.querySelector(".settings-cat-count")!.textContent)).toEqual(["8", "4", "2", "1", "1"]);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("click-outside does NOT close (config values get selected)", async () => {
    await attach();
    el("#settings-btn").click();
    await tick();
    document.body.dispatchEvent({ type: "mousedown", currentTarget: document.body } as unknown as Event);
    await tick();
    expect(el("#settings-view")).toBeTruthy();
    key(el("#settings-view"), "Escape");
    await tick();
  });
});

// ── Settings focus: the JSON reveal + the armed provider Remove ─────────────
// Both interactions REPLACE the focused control (the reveal swaps the Edit
// JSON button for the textarea; arming swaps Remove for the confirm pair), so
// without an explicit handoff focus drops to <body> and the next Tab restarts
// from the top of the document (owner bug report 2026-11-11). The reveal must
// land the caret in THAT row's textarea; the collapse must hand focus back.
// FOCUS OBSERVABILITY: the dom-helper already tracks document.activeElement
// through focus()/blur() (the a11y affordance seam, the same seam the
// provider-card focus pin below uses) -- no helper extension was needed.

describe("settings focus: JSON reveal + armed Remove (real app wiring)", () => {
  // THREE json-stamped rows plus a live scalar FIRST in document order: an
  // implementation that grabs the first .settings-edit-input in the pane (the
  // old document-wide selector) or the first textarea is caught cold.
  const jsonPayload = (requestId: number): Record<string, unknown> => ({
    type: "configSnapshotResult",
    requestId,
    ts: 1700000000000,
    configDir: "/cfg",
    files: [{ path: "/cfg/defaults.json", inUse: true, status: "ok" }],
    findings: [],
    sections: [
      {
        name: "webui",
        rows: [{ key: "webui.port", description: "WebUI server port", default: 3000, file: 3000, resolved: 3000, edit: { type: "number" } }],
      },
      {
        name: "prompts",
        rows: [
          { key: "prompts.displayPrompt", description: "Rendered system prompt", file: "one", resolved: "one", edit: { type: "json" } },
          { key: "prompts.batonNotice", description: "Baton notice prose", file: "two", resolved: "two", edit: { type: "json" } },
        ],
      },
      {
        name: "workspace",
        rows: [{ key: "workspace.paths", description: "Workspace roots", file: ["/srv"], resolved: ["/srv"], edit: { type: "json" } }],
      },
    ],
  });

  /** Open the dialog against the three-json-row snapshot. */
  async function openJson(): Promise<void> {
    await attach();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(jsonPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
  }
  const rowOf = (key: string): HTMLElement =>
    els(".settings-row").find((r) => r.getAttribute("data-key") === key)!;

  it("Edit JSON focuses THAT row's textarea, not the first editable control or textarea", async () => {
    await openJson();
    const row = rowOf("prompts.batonNotice"); // the SECOND json row (document order)
    (row.querySelector(".settings-json-open") as unknown as HTMLElement).click();
    await tick();
    const area = row.querySelector(".settings-edit-json");
    expect(area).toBeTruthy();
    expect(document.activeElement).toBe(area);
    // The row was brought into view (the dom-helper records the call).
    expect((area as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls.length).toBeGreaterThan(0);
    // Exactly one textarea exists and the other rows keep their buttons.
    expect(els(".settings-edit-json")).toHaveLength(1);
    expect(rowOf("prompts.displayPrompt").querySelector(".settings-json-open")).toBeTruthy();
    // The old selector's victim: the first .settings-edit-input in the pane
    // (the webui.port stepper value) is NOT what took focus.
    expect(document.activeElement).not.toBe(rowOf("webui.port").querySelector(".settings-edit-input"));
    key(el("#settings-view"), "Escape"); // collapse (staged ladder)...
    await tick();
    key(el("#settings-view"), "Escape"); // ...then close
    await tick();
  });

  it("Cancel collapses and hands focus back to THAT row's Edit JSON button", async () => {
    await openJson();
    const row = rowOf("workspace.paths");
    (row.querySelector(".settings-json-open") as unknown as HTMLElement).click();
    await tick();
    expect(document.activeElement).toBe(row.querySelector(".settings-edit-json"));
    (row.querySelector(".settings-cancel") as unknown as HTMLElement).click();
    await tick();
    expect(row.querySelector(".settings-edit-json")).toBeNull();
    expect(document.activeElement).toBe(row.querySelector(".settings-json-open"));
    expect(el("#settings-view")).toBeTruthy(); // collapsing never closes
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("Escape inside the textarea collapses it (never closes) and returns focus to the button", async () => {
    await openJson();
    const row = rowOf("workspace.paths");
    (row.querySelector(".settings-json-open") as unknown as HTMLElement).click();
    await tick();
    key(row.querySelector(".settings-edit-json") as Element, "Escape");
    await tick();
    expect(el("#settings-view")).toBeTruthy(); // the textarea owns the first Escape
    expect(row.querySelector(".settings-edit-json")).toBeNull();
    expect(document.activeElement).toBe(row.querySelector(".settings-json-open"));
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("arming Remove moves focus to the Confirm control; Cancel and Escape hand it back to Remove", async () => {
    await attach();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(editPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
    const card = els(".settings-provider-card").find((c) => c.getAttribute("data-key") === "providers[0]")!;
    (card.querySelector(".settings-provider-remove") as unknown as HTMLElement).click();
    await tick();
    const yes = card.querySelector(".settings-provider-remove-yes");
    expect(yes).toBeTruthy();
    // The focused Remove was replaced -- the confirm pair takes the focus.
    expect(document.activeElement).toBe(yes);
    // Cancel disarms and returns to the row's Remove control.
    const cancelBtn = (Array.from(card.querySelectorAll(".settings-btn")) as unknown as HTMLElement[]).find(
      (b) => b.textContent === "Cancel",
    )!;
    cancelBtn.click();
    await tick();
    expect(card.querySelector(".settings-provider-remove-yes")).toBeNull();
    expect(document.activeElement).toBe(card.querySelector(".settings-provider-remove"));
    // Escape disarms the same way (staged ladder, dialog stays open).
    (card.querySelector(".settings-provider-remove") as unknown as HTMLElement).click();
    await tick();
    key(el("#settings-view"), "Escape");
    await tick();
    expect(el("#settings-view")).toBeTruthy();
    expect(card.querySelector(".settings-provider-remove-yes")).toBeNull();
    expect(document.activeElement).toBe(card.querySelector(".settings-provider-remove"));
    key(el("#settings-view"), "Escape");
    await tick();
  });
});
// ── Settings editor (immediate-save controls -> setConfigKey on the wire) ───
// The socket half of the editor (redesign C6: NO Edit click for scalars):
// the app parses the control's text, mints a WRITE id from its own sequence
// (independent of the snapshot id), serializes writes through one in-flight
// slot with a last-write-wins queue, and settles rows only from the reply
// carrying that id. Rejections render verbatim and REVERT the control; the
// restart marker follows the reply's needsRestart field. The pure state
// doctrine + widgets are pinned in settings-editor.test.tsx.

describe("settings editor (real app wiring)", () => {
  /** Open the dialog against the editor snapshot; returns the snapshot id. */
  async function openSnapshot(): Promise<number> {
    await attach();
    clearSent();
    el("#settings-btn").click();
    await tick();
    const req = sent<{ requestId: number }>("configSnapshot").pop()!;
    ws.fireMessage(editPayload(req.requestId));
    await tick();
    return req.requestId;
  }

  const rowFor = (keyName: string): HTMLElement =>
    els(".settings-row").find((r) => r.getAttribute("data-key") === keyName)!;
  const labeled = (scope: HTMLElement, label: string): HTMLElement | undefined =>
    Array.from(scope.querySelectorAll("button")).find((b) => b.textContent === label) as unknown as HTMLElement | undefined;
  const ariaBtn = (scope: HTMLElement, aria: string): HTMLElement | undefined =>
    Array.from(scope.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === aria) as unknown as HTMLElement | undefined;
  const fieldOf = (keyName: string): HTMLElement & { value: string } =>
    rowFor(keyName).querySelector(".settings-edit-input") as unknown as HTMLElement & { value: string };
  const blur = (node: Element): void => {
    node.dispatchEvent({ type: "blur" } as unknown as Event);
  };
  const settleLast = async (result: Record<string, unknown>): Promise<void> => {
    const frame = sent<{ requestId: number }>("setConfigKey").pop()!;
    ws.fireMessage({ type: "setConfigKeyResult", requestId: frame.requestId, ...result });
    await tick();
  };

  it("stamped rows carry live controls; the rest stay inert (value + honest hint)", async () => {
    await openSnapshot();
    expect(rowFor("webui.port").querySelector(".settings-edit-input")).toBeTruthy();
    expect(rowFor("webui.enabled").querySelector('[role="switch"]')).toBeTruthy();
    expect(rowFor("webui.host").querySelector(".settings-edit-input")).toBeNull();
    expect(rowFor("webui.host").querySelector(".settings-file-hint")!.textContent).toContain("edit in file");
    // A redacted row without a stamp (ancient reply) gets no affordance but
    // does get the honest edit-in-file hint (judge finding #3, 2026-11-09).
    expect(rowFor("webui.apiKey").querySelector("input")).toBeNull();
    expect(rowFor("webui.apiKey").querySelector(".settings-file-hint")!.textContent).toContain("edit in file");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("an unchanged blur is ZERO wire traffic; a typed blur sends setConfigKey with its own write id; id crossings drop; the matching reply paints the echo + banner", async () => {
    const snapId = await openSnapshot();
    const field = fieldOf("webui.port");
    expect(field.getAttribute("value")).toBe("3000");
    // An honest unchanged blur (the field holds what the panel seeded): no frame.
    field.value = "3000";
    blur(field);
    await tick();
    expect(sent("setConfigKey")).toHaveLength(0);
    field.value = "4399";
    clearSent();
    blur(field);
    await tick();
    const frames = sent<{ requestId: number; keyPath: string; value: unknown }>("setConfigKey");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("webui.port");
    expect(frames[0]!.value).toBe(4399); // parsed to a NUMBER before the wire
    const saveId = frames[0]!.requestId!;
    expect(typeof saveId).toBe("number");
    // The row says "saving" while the reply is out.
    expect(rowFor("webui.port").className).toContain("settings-row-pending");

    // A snapshot refresh rides the OTHER sequence: the in-flight save survives
    // it, and a write reply carrying the SNAPSHOT id is not the reply this row
    // waits for.
    settingsRefresh().click();
    await tick();
    const refreshed = sent<{ requestId: number }>("configSnapshot").pop()!.requestId;
    expect(refreshed).toBeGreaterThan(snapId);
    ws.fireMessage({ type: "setConfigKeyResult", requestId: refreshed, ok: true, value: 777, needsRestart: true });
    await tick();
    expect(document.querySelector(".settings-restart")).toBeNull();
    expect(rowFor("webui.port").className).toContain("settings-row-pending"); // still in flight
    expect(rowFor("webui.port").textContent).not.toContain("restart pending");

    // The matching reply: row from the SERVER echo, banner up, pending gone.
    ws.fireMessage({ type: "setConfigKeyResult", requestId: saveId, ok: true, value: 4399, needsRestart: true });
    await tick();
    expect(fieldOf("webui.port").getAttribute("value")).toBe("4399");
    expect(rowFor("webui.port").className).not.toContain("settings-row-pending");
    const banner = el(".settings-restart");
    expect(banner.textContent).toContain("Restart required");
    expect(banner.getAttribute("role")).toBe("status");

    // Settled: that id is spent, so a late/duplicate reply is inert.
    ws.fireMessage({ type: "setConfigKeyResult", requestId: saveId, ok: true, value: 999, needsRestart: true });
    await tick();
    expect(fieldOf("webui.port").getAttribute("value")).toBe("4399");

    // The next save gets a STRICTLY FRESHER write id, and the banner survives it.
    clearSent();
    fieldOf("webui.port").value = "4400";
    blur(fieldOf("webui.port"));
    await tick();
    expect(sent<{ requestId: number }>("setConfigKey").pop()!.requestId).toBeGreaterThan(saveId);
    expect(document.querySelector(".settings-restart")).toBeTruthy();

    // Closing retires the banner: the next visit is honest against its own snapshot.
    key(el("#settings-view"), "Escape");
    await tick();
    clearSent();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(editPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
    expect(document.querySelector(".settings-restart")).toBeNull();
    expect(fieldOf("webui.port").getAttribute("value")).toBe("3000");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("a toggle flip rides value as a BOOLEAN; a second flip while pending QUEUES (no parallel second save) and drains freshest-first", async () => {
    await openSnapshot();
    clearSent();
    const toggle = () => rowFor("webui.enabled").querySelector('[role="switch"]') as unknown as HTMLElement;
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    toggle().click();
    await tick();
    let frames = sent<{ requestId: number; value?: unknown }>("setConfigKey");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.value).toBe(false); // the flip is the save, boolean on `value`
    expect(toggle().getAttribute("aria-checked")).toBe("false"); // optimistic while pending

    // Flip AGAIN while the first is in flight: NO parallel frame -- the queue
    // holds the newest intent instead.
    toggle().click();
    await tick();
    expect(sent("setConfigKey")).toHaveLength(1);
    expect(toggle().getAttribute("aria-checked")).toBe("true"); // the queued intent shows

    // Settle the first: the queued write goes out with a fresher id.
    ws.fireMessage({ type: "setConfigKeyResult", requestId: frames[0]!.requestId, ok: true, value: false, needsRestart: true });
    await tick();
    frames = sent<{ requestId: number; value?: unknown }>("setConfigKey");
    expect(frames).toHaveLength(2);
    expect(frames[1]!.value).toBe(true);
    expect(frames[1]!.requestId).toBeGreaterThan(frames[0]!.requestId);

    // Settle the queue too (the row lands on true, the reply echo attests).
    ws.fireMessage({ type: "setConfigKeyResult", requestId: frames[1]!.requestId, ok: true, value: true, needsRestart: true });
    await tick();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("the stepper: plus/minus steps a BOUNDED integer on `value` and clamps at the bounds without wire traffic", async () => {
    await openSnapshot();
    clearSent();
    const row = () => rowFor("loopDetect.repeatThreshold");
    ariaBtn(row(), "Increase loopDetect.repeatThreshold")!.click();
    await tick();
    let frames = sent<{ keyPath: string; value?: unknown }>("setConfigKey");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("loopDetect.repeatThreshold");
    expect(frames[0]!.value).toBe(4);
    await settleLast({ ok: true, value: 4, needsRestart: true });
    expect(fieldOf("loopDetect.repeatThreshold").getAttribute("value")).toBe("4");
    ariaBtn(row(), "Decrease loopDetect.repeatThreshold")!.click();
    await tick();
    expect(sent("setConfigKey").pop()!.value).toBe(3);
    await settleLast({ ok: true, value: 3, needsRestart: true });
    // Clamp: hold the field at the floor (2) -- minus has nothing to save.
    fieldOf("loopDetect.repeatThreshold").value = "2";
    clearSent();
    ariaBtn(row(), "Decrease loopDetect.repeatThreshold")!.click();
    await tick();
    expect(sent("setConfigKey")).toHaveLength(0);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("the ALL-the-settings channels: scalars ride value, json and writeOnly ride valueText", async () => {
    await openSnapshot();
    // A string scalar with an INDEXED keyPath goes out verbatim on `value`.
    fieldOf("providers[0].url").value = "http://127.0.0.1:9100/v1";
    clearSent();
    blur(fieldOf("providers[0].url"));
    await tick();
    let frame = sent<{ keyPath: string; value?: unknown; valueText?: unknown }>("setConfigKey").pop()!;
    expect(frame.keyPath).toBe("providers[0].url");
    expect(frame.value).toBe("http://127.0.0.1:9100/v1");
    expect("valueText" in frame).toBe(false);
    // Settle it (a save in flight queues anything further).
    await settleLast({ ok: true, value: "http://127.0.0.1:9100/v1", needsRestart: true });

    // A json container: Edit JSON reveals the textarea; the RAW textarea text
    // rides valueText, never value. (workspace.paths -- a provider element is
    // chrome now: the whole-element JSON editor is retired, the card + the
    // list ops own it, and the server refuses a container write there.)
    labeled(rowFor("workspace.paths"), "Edit JSON")!.click();
    await tick();
    const area = rowFor("workspace.paths").querySelector("textarea.settings-edit-input") as unknown as { value: string };
    area.value = '["/srv/new"]';
    clearSent();
    labeled(rowFor("workspace.paths"), "Save")!.click();
    await tick();
    frame = sent<{ keyPath: string; value?: unknown; valueText?: unknown }>("setConfigKey").pop()!;
    expect(frame.keyPath).toBe("workspace.paths");
    expect(frame.valueText).toBe('["/srv/new"]');
    expect("value" in frame).toBe(false);
    // Its ok reply updates the row from the ECHOED text (re-parsed), collapses
    // the textarea, and the cell shows the persisted value.
    await settleLast({ ok: true, valueText: '["/srv/new"]', needsRestart: true });
    expect(rowFor("workspace.paths").querySelector(".settings-value")!.textContent).toContain("/srv/new");

    // A writeOnly secret: empty Set refuses CLIENT-side (no frame, honest
    // hint); a typed Set rides valueText; its reply patches the row to the
    // "set (redacted)" display plus the pending marker -- value:null echoes.
    clearSent();
    labeled(rowFor("providers[0].apiKey"), "Set")!.click();
    await tick();
    expect(sent("setConfigKey")).toHaveLength(0);
    expect(rowFor("providers[0].apiKey").querySelector(".settings-edit-error")!.textContent).toContain("no new value entered");
    (rowFor("providers[0].apiKey").querySelector(".settings-edit-secret") as unknown as { value: string }).value = "FRESH-SECRET";
    labeled(rowFor("providers[0].apiKey"), "Set")!.click();
    await tick();
    frame = sent<{ keyPath: string; value?: unknown; valueText?: unknown }>("setConfigKey").pop()!;
    expect(frame.valueText).toBe("FRESH-SECRET");
    expect("value" in frame).toBe(false);
    await settleLast({ ok: true, value: null, redacted: true, needsRestart: true });
    expect(rowFor("providers[0].apiKey").querySelector(".settings-value")!.textContent).toBe("set (redacted)");
    expect(rowFor("providers[0].apiKey").textContent).toContain("restart pending");
    // The REPLACE box never shows anything: cleared on Set, still empty after.
    expect((rowFor("providers[0].apiKey").querySelector(".settings-edit-secret") as unknown as { value: string }).value).toBe("");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("a refusal renders the server text VERBATIM, reverts the control, and never claims a save", async () => {
    await openSnapshot();
    const field = fieldOf("webui.port");
    field.value = "0";
    clearSent();
    blur(field);
    await tick();
    const id = sent<{ requestId: number }>("setConfigKey").pop()!.requestId;
    const message = '"webui.port" must be >= 1 (got 0)';
    ws.fireMessage({ type: "setConfigKeyResult", requestId: id, ok: false, error: message });
    await tick();
    const err = rowFor("webui.port").querySelector(".settings-edit-error")!;
    expect(err.textContent).toBe(message);
    expect(err.getAttribute("role")).toBe("alert");
    // REVERT: the control re-seeds from the last server-known value (3000)
    // and the row is no longer pending.
    expect(fieldOf("webui.port").getAttribute("value")).toBe("3000");
    expect(rowFor("webui.port").className).not.toContain("settings-row-pending");
    expect(document.querySelector(".settings-restart")).toBeNull(); // a refusal never claims a save
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("the restart marker is DRIVEN by the reply: ok WITHOUT needsRestart persists but raises no banner/badge", async () => {
    await openSnapshot();
    clearSent();
    const toggle = () => rowFor("webui.enabled").querySelector('[role="switch"]') as unknown as HTMLElement;
    toggle().click();
    await tick();
    await settleLast({ ok: true, value: false }); // Phase 9 shape: no needsRestart on this key
    expect(document.querySelector(".settings-restart")).toBeNull();
    expect(rowFor("webui.enabled").textContent).not.toContain("restart pending");
    // The write itself still persisted honestly (no queue churn).
    expect(sent("setConfigKey")).toHaveLength(1);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("a parse miss never reaches the socket", async () => {
    await openSnapshot();
    const field = fieldOf("webui.port");
    field.value = "banana";
    clearSent();
    blur(field);
    await tick();
    expect(sent("setConfigKey")).toHaveLength(0);
    expect(rowFor("webui.port").querySelector(".settings-edit-error")!.textContent).toContain('"banana" is not a number');
    // No edit mode to retreat from: Escape closes the dialog (the control
    // stays live with the hint until a good save replaces it).
    key(el("#settings-view"), "Escape");
    await tick();
    expect(document.querySelector("#settings-view")).toBeNull();
  });

  // ── Provider list ops (additive editConfigList pair, one op in flight) ────
  // Add / two-step Remove ride their OWN id sequence (listReqId), separate
  // from the snapshot and write counters; the reply envelope mirrors
  // setConfigKeyResult (ok / error / needsRestart, NO value echo). Success
  // RE-READS the snapshot (the file is the truth); refusals render verbatim.

  const provCard = (keyName: string): HTMLElement =>
    els(".settings-provider-card").find((c) => c.getAttribute("data-key") === keyName)!;
  const listFrames = (): Array<{ requestId: number; keyPath: string; op: string; name?: string; index?: number }> =>
    sent("editConfigList");
  const addBtn = (): HTMLElement => els(".settings-provider-add-btn")[0]!;
  const addField = (): HTMLElement & { value: string } => el(".settings-provider-add-input") as unknown as HTMLElement & { value: string };
  const addCommitBtn = (): HTMLElement =>
    els(".settings-provider-add-go")[0]!;
  /** Settle the LAST list frame with a reply (the server echoes the id). */
  const settleList = async (result: Record<string, unknown>): Promise<void> => {
    const frame = listFrames().pop()!;
    ws.fireMessage({ type: "editConfigListResult", requestId: frame.requestId, ...result });
    await tick();
  };
  /** The editPayload shape plus a third provider (what the re-read after a
   *  successful append ships: the card list follows the file). */
  const payloadWithThird = (requestId: number): Record<string, unknown> => {
    const base = editPayload(requestId) as { sections: Array<{ name: string; rows: Record<string, unknown>[] }> };
    return {
      ...base,
      sections: base.sections.map((sec) =>
        sec.name === "providers"
          ? {
              ...sec,
              rows: [
                ...sec.rows,
                { key: "providers[2]", description: "Provider entry", file: { name: "p3" } },
                { key: "providers[2].url", description: "Provider base URL", file: "http://127.0.0.1:8200/v1", edit: { type: "string" } },
              ],
            }
          : sec,
      ),
    };
  };

  it("provider Add: opening is zero traffic; an empty name is refused LOCALLY; a commit sends exactly ONE declared frame; ok re-reads and the new card appears", async () => {
    await openSnapshot();
    clearSent();
    addBtn().click();
    await tick();
    expect(addField()).toBeTruthy();
    expect(listFrames()).toHaveLength(0);
    // Empty commit: the local refusal, no frame, honest text under the field.
    addCommitBtn().click();
    await tick();
    expect(listFrames()).toHaveLength(0);
    expect(el(".settings-provider-list-error")!.textContent).toContain("can't be empty");
    // A real commit: ONE editConfigList frame, the declared append shape
    // (keyPath "providers", the name, NO index, no value bytes of any kind).
    addField().value = "p3";
    addCommitBtn().click();
    await tick();
    const frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("providers");
    expect(frames[0]!.op).toBe("append");
    expect(frames[0]!.name).toBe("p3");
    expect("index" in frames[0]!).toBe(false);
    expect(Object.keys(frames[0]!).sort()).toEqual(["keyPath", "name", "op", "requestId", "type"]);
    // ok -> the snapshot is RE-READ (fresh id), and the refreshed payload
    // brings the new card in; needsRestart followed the REPLY field.
    await settleList({ ok: true, needsRestart: true });
    const reRead = sent<{ requestId: number }>("configSnapshot").pop()!;
    ws.fireMessage(payloadWithThird(reRead.requestId));
    await tick();
    expect(els(".settings-provider-card").map((c) => c.getAttribute("data-key"))).toEqual([
      "providers[0]",
      "providers[1]",
      "providers[2]",
    ]);
    expect(provCard("providers[2]").getAttribute("data-name")).toBe("p3");
    expect(el(".settings-restart")).toBeTruthy();
    key(el("#settings-view"), "Escape");
    await tick();
  });

  // Audit finding 6 (2026-11-11): provider names are USER data. A `"` in the
  // name must not break the post-add focus pass -- the interpolated CSS
  // selector used to throw inside queueMicrotask, and the stranded focus
  // marker then re-threw on every later snapshot.
  it("provider Add with a quote in the name: the focus pass completes and the marker clears", async () => {
    await openSnapshot();
    clearSent();
    addBtn().click();
    await tick();
    addField().value = 'p"3';
    addCommitBtn().click();
    await tick();
    expect(listFrames().pop()!.name).toBe('p"3');
    await settleList({ ok: true });
    const reRead = sent<{ requestId: number }>("configSnapshot").pop()!;
    const base = editPayload(reRead.requestId) as unknown as { sections: Array<{ name: string; rows: Record<string, unknown>[] }> };
    ws.fireMessage({
      ...base,
      sections: base.sections.map((sec) =>
        sec.name === "providers"
          ? {
              ...sec,
              rows: [
                ...sec.rows,
                { key: "providers[2]", description: "Provider entry", file: { name: 'p"3' } },
                { key: "providers[2].url", description: "Provider base URL", file: "http://127.0.0.1:8200/v1", edit: { type: "string" } },
              ],
            }
          : sec,
      ),
    });
    await tick();
    // The quoted card rendered, got the focus (the attribute walk found it --
    // no selector was ever built from the name), and the marker was consumed.
    const card = els(".settings-provider-card").find((c) => c.getAttribute("data-key") === "providers[2]")!;
    expect(card.getAttribute("data-name")).toBe('p"3');
    expect(document.activeElement).toBe(card as unknown as Element);
    expect(card.getAttribute("data-focus")).toBeNull();
    // A LATER snapshot still applies cleanly (the stranded-marker re-throw
    // loop is gone): Refresh repaints the three cards.
    clearSent();
    const refreshBtn = settingsRefresh();
    refreshBtn.click();
    await tick();
    ws.fireMessage(editPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
    expect(els(".settings-provider-card").map((c) => c.getAttribute("data-key"))).toEqual([
      "providers[0]",
      "providers[1]",
    ]);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("provider Remove: the FIRST click is zero traffic; Confirm sends the remove; Escape cancels with zero traffic", async () => {
    await openSnapshot();
    clearSent();
    (provCard("providers[1]").querySelector(".settings-provider-remove") as unknown as HTMLElement).click();
    await tick();
    expect(listFrames()).toHaveLength(0); // nothing left the client on the first click
    expect(provCard("providers[1]").querySelector(".settings-provider-remove-yes")).toBeTruthy(); // armed
    // Escape dismisses the armed confirm -- pure client state, zero wire.
    key(el("#settings-view"), "Escape");
    await tick();
    expect(listFrames()).toHaveLength(0);
    expect(provCard("providers[1]").querySelector(".settings-provider-remove-yes")).toBeNull();
    // Arm again + Confirm: exactly ONE frame, keyed by the element path, the
    // index echo agreeing with the keyPath (the server demands it).
    (provCard("providers[1]").querySelector(".settings-provider-remove") as unknown as HTMLElement).click();
    await tick();
    (provCard("providers[1]").querySelector(".settings-provider-remove-yes") as unknown as HTMLElement).click();
    await tick();
    const frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("providers[1]");
    expect(frames[0]!.op).toBe("remove");
    expect(frames[0]!.index).toBe(1);
    expect("name" in frames[0]!).toBe(false);
    // A refusal keeps the SERVER text verbatim (a referenced provider names
    // the referrer) and never claims the removal.
    ws.fireMessage({
      type: "editConfigListResult",
      requestId: frames[0]!.requestId,
      ok: false,
      error: '"p2" is still referenced by defaultProvider',
    });
    await tick();
    expect(el(".settings-provider-list-error")!.textContent).toBe('"p2" is still referenced by defaultProvider');
    expect(document.querySelector(".settings-restart")).toBeNull();
    expect(els(".settings-provider-card").length).toBe(2);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("a second list op while one is in flight QUEUES (no parallel frame) and drains after the reply", async () => {
    await openSnapshot();
    clearSent();
    // Op 1: append p3 goes out immediately.
    addBtn().click();
    await tick();
    addField().value = "p3";
    addCommitBtn().click();
    await tick();
    expect(listFrames()).toHaveLength(1);
    // Mid-flight the affordances are busy-disabled. A real trusted click
    // cannot land on a disabled control (DOM spec click() returns early),
    // but a scripted dispatchEvent still fires -- it stands in for the
    // double-click window before the repaint applies disabled, and the
    // STATE queue is the belt that keeps the wire serial either way.
    const remove2 = provCard("providers[1]").querySelector(".settings-provider-remove") as unknown as HTMLElement;
    expect(addBtn().hasAttribute("disabled")).toBe(true);
    expect(remove2.hasAttribute("disabled")).toBe(true);
    remove2.dispatchEvent(new Event("click"));
    await tick();
    (provCard("providers[1]").querySelector(".settings-provider-remove-yes") as unknown as HTMLElement).dispatchEvent(new Event("click"));
    await tick();
    expect(listFrames()).toHaveLength(1); // the remove QUEUED; no parallel frame
    // The append reply settles: the queued remove drains (second frame), then
    // the success re-read follows; the remove's own ok re-reads again.
    await settleList({ ok: true, needsRestart: true });
    const afterAppend = listFrames();
    expect(afterAppend).toHaveLength(2);
    expect(afterAppend[1]!.op).toBe("remove");
    expect(sentTypes()).toEqual(["editConfigList", "editConfigList", "configSnapshot"]);
    await settleList({ ok: true, needsRestart: true });
    expect(sentTypes()).toEqual(["editConfigList", "editConfigList", "configSnapshot", "configSnapshot"]);
    key(el("#settings-view"), "Escape");
    await tick();
  });
});

// ── Generic array list ops (editConfigList for arrayChrome fields) ──────────
// The same additive pair every provider op rides now serves EVERY chrome'd
// array: x removes "<array>[i]" (index IN the keyPath, no separate field --
// duplicates address by occurrence), + appends {keyPath, op:"append", value}
// with the TYPED scalar (number for an integer stamp, real boolean, enum pick,
// string default). Local refusals (empty/whitespace, unparseable number) send
// ZERO frames; one op in flight (second QUEUES, stale replies drop); ok
// re-reads the snapshot, refusal renders the server text verbatim and does
// NOT. Provider frames stay byte-identical (no value key leaks onto them).

describe("array list ops (generic editConfigList, real app wiring)", () => {
  const listPayload = (requestId: number): Record<string, unknown> => ({
    type: "configSnapshotResult",
    requestId,
    ts: 1700000000000,
    configDir: "/cfg",
    files: [{ path: "/cfg/defaults.json", inUse: true, status: "ok" }],
    findings: [],
    sections: [
      {
        name: "workspace",
        rows: [
          // Two identical values FIRST: the x on the first row must address
          // deny[0] (occurrence, not value).
          { key: "workspace.deny", description: "Denied path globs", arrayChrome: true, file: ["dup", "dup", "dist"] },
          { key: "workspace.deny[0]", file: "dup", edit: { type: "string" } },
          { key: "workspace.deny[1]", file: "dup", edit: { type: "string" } },
          { key: "workspace.deny[2]", file: "dist", edit: { type: "string" } },
          { key: "workspace.ports", description: "Allowed ports", arrayChrome: true, file: [8080] },
          { key: "workspace.ports[0]", file: 8080, edit: { type: "integer", minimum: 1, maximum: 65535 } },
          { key: "workspace.modes", description: "Active modes", arrayChrome: true, file: ["fast"] },
          { key: "workspace.modes[0]", file: "fast", edit: { type: "string", enum: ["fast", "balanced", "thorough"] } },
          { key: "workspace.flags", description: "Feature booleans", arrayChrome: true, file: [true] },
          { key: "workspace.flags[0]", file: true, edit: { type: "boolean" } },
          { key: "workspace.tokens", description: "Rotate these tokens", arrayChrome: true, leafSecret: true, file: null, redacted: true },
          { key: "workspace.tokens[0]", leafSecret: true, file: null, redacted: true, edit: { type: "string", writeOnly: true } },
        ],
      },
      {
        name: "providers",
        rows: [
          { key: "providers", description: "Model providers", file: [{ name: "p1" }] },
          { key: "providers[0]", description: "Provider entry", file: { name: "p1", url: "http://a/v1" } },
          { key: "providers[0].url", description: "Provider base URL", file: "http://a/v1", edit: { type: "string" } },
        ],
      },
    ],
  });

  async function openLists(): Promise<void> {
    await attach();
    el("#settings-btn").click();
    await tick();
    ws.fireMessage(listPayload(sent<{ requestId: number }>("configSnapshot").pop()!.requestId));
    await tick();
  }
  const blockFor = (key: string): HTMLElement =>
    els(".settings-list-block").find((b) => b.getAttribute("data-key") === key)!;
  const rowOf = (key: string): HTMLElement =>
    els(".settings-row").find((r) => r.getAttribute("data-key") === key)!;
  const removeBtn = (row: HTMLElement): HTMLElement => row.querySelector(".settings-list-remove") as unknown as HTMLElement;
  const addBtnIn = (block: HTMLElement): HTMLElement | undefined =>
    (Array.from(block.querySelectorAll(".settings-list-add-btn")) as unknown as HTMLElement[])[0];
  const addGoIn = (block: HTMLElement): HTMLElement | undefined =>
    (Array.from(block.querySelectorAll(".settings-list-add-go")) as unknown as HTMLElement[])[0];
  const listFrames = (): Array<{ requestId: number; keyPath: string; op: string; name?: string; index?: number; value?: unknown }> =>
    sent("editConfigList");
  const settleList = async (result: Record<string, unknown>, frameIndex = -1): Promise<void> => {
    const frames = listFrames();
    const frame = frameIndex < 0 ? frames[frames.length + frameIndex]! : frames[frameIndex]!;
    ws.fireMessage({ type: "editConfigListResult", requestId: frame.requestId, ...result });
    await tick();
  };

  it("x sends EXACTLY the declared remove frame (no index field); ok re-reads, refusal does not", async () => {
    await openLists();
    clearSent();
    removeBtn(rowOf("workspace.deny[1]")).click();
    await tick();
    const frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("workspace.deny[1]");
    expect(frames[0]!.op).toBe("remove");
    expect(Object.keys(frames[0]!).sort()).toEqual(["keyPath", "op", "requestId", "type"]); // no index, no value
    // A REFUSAL: verbatim under the owning block, and NO snapshot re-read.
    ws.fireMessage({ type: "editConfigListResult", requestId: frames[0]!.requestId, ok: false, error: '"workspace.deny[9]" no longer exists -- the array shifted' });
    await tick();
    expect(blockFor("workspace.deny").querySelector(".settings-list-error")!.textContent).toContain("the array shifted");
    expect(sent("configSnapshot")).toHaveLength(0);
    // A second x settles FREE (the refusal released the in-flight slot); its
    // OK reply re-reads with a FRESH id (rows refresh from the snapshot,
    // never from a local patch) and folds needsRestart from the REPLY field.
    removeBtn(rowOf("workspace.deny[2]")).click();
    await tick();
    expect(listFrames()).toHaveLength(2);
    ws.fireMessage({ type: "editConfigListResult", requestId: listFrames()[1]!.requestId, ok: true, needsRestart: true });
    await tick();
    expect(sentTypes()).toEqual(["editConfigList", "editConfigList", "configSnapshot"]);
    expect(el(".settings-restart")).toBeTruthy();
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("duplicate values: x on the FIRST dup addresses deny[0]", async () => {
    await openLists();
    clearSent();
    // Both rows DISPLAY "dup" -- the rows are distinct by index, and the
    // clicked row's own keyPath is what rides.
    expect((rowOf("workspace.deny[0]").querySelector(".settings-edit-input") as unknown as HTMLElement).getAttribute("value")).toBe("dup");
    expect((rowOf("workspace.deny[1]").querySelector(".settings-edit-input") as unknown as HTMLElement).getAttribute("value")).toBe("dup");
    removeBtn(rowOf("workspace.deny[0]")).click();
    await tick();
    const frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("workspace.deny[0]");
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("+ commits TYPED values: number, real boolean, enum pick, string; wrong kind refused locally", async () => {
    await openLists();
    clearSent();
    // String stamp -> string (and the input receives focus, the provider-add
    // precedent: the field is ready to type in).
    addBtnIn(blockFor("workspace.deny"))!.click();
    await tick();
    const input = blockFor("workspace.deny").querySelector(".settings-list-add-input") as unknown as HTMLElement & { value: string };
    expect(document.activeElement).toBe(input as Element);
    input.value = "node_modules";
    addGoIn(blockFor("workspace.deny"))!.click();
    await tick();
    let frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("workspace.deny");
    expect(frames[0]!.op).toBe("append");
    expect(frames[0]!.value).toBe("node_modules");
    expect(Object.keys(frames[0]!).sort()).toEqual(["keyPath", "op", "requestId", "type", "value"]);
    await settleList({ ok: true }); // settle + re-read so the slot frees

    // Integer stamp -> a real NUMBER on the wire; an unparseable input is
    // refused LOCALLY (never sent as a string) with the honest hint.
    clearSent();
    addBtnIn(blockFor("workspace.ports"))!.click();
    await tick();
    const num = blockFor("workspace.ports").querySelector(".settings-list-add-input") as unknown as HTMLElement & { value: string };
    expect(num.getAttribute("type")).toBe("number");
    num.value = "banana";
    addGoIn(blockFor("workspace.ports"))!.click();
    await tick();
    expect(listFrames()).toHaveLength(0); // the bad value never reached the wire
    expect(blockFor("workspace.ports").querySelector(".settings-list-error")!.textContent).toContain('"banana" is not a number');
    // The field stays open for the fix (local refusal is pure state).
    const num2 = blockFor("workspace.ports").querySelector(".settings-list-add-input") as unknown as HTMLElement & { value: string };
    expect(num2).toBeTruthy();
    num2.value = "42";
    addGoIn(blockFor("workspace.ports"))!.click();
    await tick();
    frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.value).toBe(42);
    expect(typeof frames[0]!.value).toBe("number");
    await settleList({ ok: true });

    // Boolean stamp -> a real JSON boolean.
    clearSent();
    addBtnIn(blockFor("workspace.flags"))!.click();
    await tick();
    const bsel = blockFor("workspace.flags").querySelector("select.settings-list-add-input") as unknown as HTMLElement & { value: string };
    bsel.value = "false";
    addGoIn(blockFor("workspace.flags"))!.click();
    await tick();
    frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.value).toBe(false);
    expect(typeof frames[0]!.value).toBe("boolean");
    await settleList({ ok: true });

    // Enum stamp -> the pick, verbatim, as a string.
    clearSent();
    addBtnIn(blockFor("workspace.modes"))!.click();
    await tick();
    const esel = blockFor("workspace.modes").querySelector("select.settings-list-add-input") as unknown as HTMLElement & { value: string };
    esel.value = "balanced";
    addGoIn(blockFor("workspace.modes"))!.click();
    await tick();
    frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.value).toBe("balanced");
    await settleList({ ok: true });

    // Empty and whitespace commits: ZERO frames, honest local text.
    clearSent();
    addBtnIn(blockFor("workspace.deny"))!.click();
    await tick();
    const denyInput = blockFor("workspace.deny").querySelector(".settings-list-add-input") as unknown as HTMLElement & { value: string };
    denyInput.value = "   ";
    addGoIn(blockFor("workspace.deny"))!.click();
    await tick();
    expect(listFrames()).toHaveLength(0);
    expect(blockFor("workspace.deny").querySelector(".settings-list-error")!.textContent).toContain("required");
    // Escape closes the open field with ZERO wire traffic.
    key(el("#settings-view"), "Escape");
    await tick();
    expect(listFrames()).toHaveLength(0);
    expect(blockFor("workspace.deny").querySelector(".settings-list-add-input")).toBeNull();
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("one op in flight: a second x QUEUES (no parallel frame); a STALE reply drops; the queue drains after the real reply", async () => {
    await openLists();
    clearSent();
    removeBtn(rowOf("workspace.deny[0]")).click();
    await tick();
    expect(listFrames()).toHaveLength(1);
    // Second x mid-flight: a trusted click cannot reach a disabled control;
    // scripted dispatch stands in for the pre-repaint race window (see the
    // provider queue test) -- the STATE queue must keep the wire serial.
    removeBtn(rowOf("workspace.deny[1]")).dispatchEvent(new Event("click"));
    await tick();
    expect(listFrames()).toHaveLength(1); // queued, not parallel
    // A reply with the WRONG id drops (stale): the queue NEVER drains on it
    // (the in-flight slot stays held by f1). An ok:true stale reply may still
    // fire the harmless snapshot re-read the app issues on any ok -- rows
    // refresh from truth either way; what must NOT happen is a parallel frame.
    const f1 = listFrames()[0]!;
    ws.fireMessage({ type: "editConfigListResult", requestId: f1.requestId + 999, ok: true });
    await tick();
    expect(listFrames()).toHaveLength(1); // queued, not drained by a stale id
    // The real reply settles f1 and the queued remove drains (fresh id).
    await settleList({ ok: true, needsRestart: true }, 0);
    const frames = listFrames();
    expect(frames).toHaveLength(2);
    expect(frames[1]!.keyPath).toBe("workspace.deny[1]");
    // (The stale ok's redundant re-read sits between -- a refresh, not a drain.)
    expect(sentTypes()).toEqual(["editConfigList", "configSnapshot", "editConfigList", "configSnapshot"]);
    await settleList({ ok: true });
    expect(sentTypes()).toEqual(["editConfigList", "configSnapshot", "editConfigList", "configSnapshot", "configSnapshot"]);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("writeOnly element: REPLACE box (zero bytes) and x removes by keyPath; provider frames stay byte-identical", async () => {
    await openLists();
    clearSent();
    const tokenRow = rowOf("workspace.tokens[0]");
    const box = tokenRow.querySelector(".settings-edit-secret") as unknown as HTMLElement;
    expect(box.getAttribute("type")).toBe("password");
    expect(box.getAttribute("value")).toBe("");
    removeBtn(tokenRow).click();
    await tick();
    let frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("workspace.tokens[0]");
    expect(frames[0]!.op).toBe("remove");
    expect(Object.keys(frames[0]!).sort()).toEqual(["keyPath", "op", "requestId", "type"]);
    await settleList({ ok: true }); // free the slot before the provider op
    clearSent();
    // Provider ops ride the SAME machinery with their historic byte shape:
    // append = name, NO value key; two-step remove = index echo, NO value key.
    (els(".settings-provider-add-btn")[0] as unknown as HTMLElement).click();
    await tick();
    const field = el(".settings-provider-add-input") as unknown as HTMLElement & { value: string };
    field.value = "p2";
    (els(".settings-provider-add-go")[0] as unknown as HTMLElement).click();
    await tick();
    frames = listFrames();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.keyPath).toBe("providers");
    expect(frames[0]!.name).toBe("p2");
    expect(Object.keys(frames[0]!).sort()).toEqual(["keyPath", "name", "op", "requestId", "type"]);
    expect("value" in frames[0]!).toBe(false);
    key(el("#settings-view"), "Escape");
    await tick();
  });

  it("add cancel hands focus back to the + it replaced (generic block and provider affordance); zero wire", async () => {
    await openLists();
    clearSent();
    // Generic list: the Cancel button destroys the focused field; focus must
    // land on the + the re-render just created, not drop to body
    // (cancelSettingsEditRow doctrine; the judge's finding, 2026-11-11).
    addBtnIn(blockFor("workspace.deny"))!.click();
    await tick();
    const input = blockFor("workspace.deny").querySelector(".settings-list-add-input") as unknown as HTMLElement;
    expect(document.activeElement).toBe(input as Element); // open focuses the field
    const addRow = blockFor("workspace.deny").querySelector(".settings-list-add-row")!;
    const cancelBtn = (Array.from(addRow.querySelectorAll(".settings-btn")) as unknown as HTMLElement[]).find(
      (b) => b.textContent === "Cancel",
    )!;
    cancelBtn.click();
    await tick();
    expect(blockFor("workspace.deny").querySelector(".settings-list-add-input")).toBeNull();
    expect(document.activeElement).toBe(addBtnIn(blockFor("workspace.deny")) as Element);
    expect(listFrames()).toHaveLength(0); // cancel is pure client state
    // The Escape ladder (dialog-level, staged above close) hands off the same way.
    addBtnIn(blockFor("workspace.modes"))!.click();
    await tick();
    key(el("#settings-view"), "Escape");
    await tick();
    expect(blockFor("workspace.modes").querySelector(".settings-list-add-input")).toBeNull();
    expect(document.activeElement).toBe(addBtnIn(blockFor("workspace.modes")) as Element);
    // Provider add (same seam, different affordance): Cancel returns to
    // "+ Add provider".
    (els(".settings-provider-add-btn")[0] as unknown as HTMLElement).click();
    await tick();
    const pRow = els(".settings-provider-add-row")[0]!;
    const pCancel = (Array.from(pRow.querySelectorAll(".settings-btn")) as unknown as HTMLElement[]).find(
      (b) => b.textContent === "Cancel",
    )!;
    pCancel.click();
    await tick();
    expect(el(".settings-provider-add-input")).toBeNull();
    expect(document.activeElement).toBe(els(".settings-provider-add-btn")[0] as Element);
    expect(listFrames()).toHaveLength(0);
    key(el("#settings-view"), "Escape");
    await tick();
  });
});

