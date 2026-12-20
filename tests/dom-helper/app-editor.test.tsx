/// <reference lib="dom" />
// The workbench editor (buffer, find, wrap, stash) on the real app.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { workbenchStore } from "@extensions/webui/ui/files/workbench.tsx";
import { STASH_KEY_PREFIX, STASH_TAB_ID_KEY } from "@extensions/webui/ui/files/editor/editor-stash.ts";
import {
  app,
  attach,
  clearSent,
  el,
  els,
  prepare,
  restoreGlobals,
  sent,
  store,
  tick,
  winListeners,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── workbench EDITOR (editor-core, real app wiring) ────────────────────────
// The hidden-textarea capture drives the buffer and the rendered layer;
// Ctrl+S speaks saveFile with the recorded BASE and clears the tab dot; the
// conflict refusal opens the honest Overwrite/Reload pair; close gates on
// unsaved work; the whitespace pref persists and repaints; the read cap
// keeps its files in the viewer with the honest note.

describe("workbench editor (real app wiring)", () => {
  const EDIT_PATH = "/rootA/wedit.txt";
  const CONFLICT_PATH = "/rootA/wconf.txt";
  const CLOSE_PATH = "/rootA/wclose.txt";
  const WS_PATH = "/rootA/wsview.txt";
  const CAP_PATH = "/rootA/wcap.txt";
  const TREE_PATH = "/rootA/wtree.txt";
  const KEEP_PATH = "/rootA/wkeep.txt";
  const CUT_PATH = "/rootA/wcut.txt";
  const WSTAB_PATH = "/rootA/wstab.txt";
  const DIR_FIXTURE = [{ name: "wtree.txt", path: TREE_PATH, isDir: false, size: 4 }];

  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };

  /** Open a file tab DIRECTLY (the tab-persistence producer idiom):
   *  activation owns the first read, which stays UNANSWERED for the test
   *  to reply to through answerRead. */
  async function openFile(path: string): Promise<void> {
    await attach();
    await openPane();
    clearSent();
    workbenchStore.open({ id: path, kind: "file", label: path.split("/").pop()!, dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number; path: string; offset: number }>("readFile").pop()!;
    expect(req.path).toBe(path);
    expect(req.offset).toBe(0);
  }

  /** Answer the OPEN read (or the seam's next auto-page) for a path. */
  async function answerRead(path: string, fields: Record<string, unknown>): Promise<void> {
    const req = sent<{ requestId: number }>("readFile").pop()!;
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path, ...fields });
    await tick();
  }
  const loadComplete = (path: string, content: string, mtimeMs = 1000): Promise<void> =>
    answerRead(path, { offset: 0, content, mtimeMs });

  /** Press a key on the hidden capture textarea; returns false when the
   *  handler preventDefault'd (dispatchEvent reports !defaultPrevented). */
  const key = (k: string, mods: Record<string, unknown> = {}): boolean =>
    el(".editor-input").dispatchEvent({ type: "keydown", key: k, ...mods } as unknown as Event);
  const taValue = (): string => (el(".editor-input") as unknown as { value: string }).value;
  /** The editor's first rendered row, as plain text (nbsp-empty lines
   *  normalize back to ""). */
  const codeText = (): string => (el(".editor-code").textContent ?? "").replace(/\u00a0/g, "");

  /** Fire the house leave event (pagehide / beforeunload) with a spy and
   *  report whether a listener vetoed it (the dirty-buffer unload guard). */
  const fireEditorLeave = (): boolean => {
    let prevented = false;
    const mk = (): Event =>
      ({ type: "beforeunload", preventDefault: () => (prevented = true), returnValue: undefined }) as unknown as Event;
    for (const type of ["pagehide", "beforeunload"]) {
      for (const cb of [...(winListeners.get(type) ?? [])]) cb(mk());
    }
    return prevented;
  };

  async function openTreeFixture(): Promise<void> {
    await attach();
    await openPane();
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
    clearSent();
    el("#wtab-files").click();
    await tick();
    for (const r of sent<{ requestId: number; path?: string }>("listDir")) {
      ws.fireMessage(
        r.path === undefined
          ? { type: "listDirResult", requestId: r.requestId, roots: [{ name: "rootA", path: "/rootA" }] }
          : { type: "listDirResult", requestId: r.requestId, path: r.path, entries: DIR_FIXTURE },
      );
    }
    await tick();
  }

  afterEach(async () => {
    // Close tabs through the REAL close buttons with the confirm accepted:
    // dirty buffers confirm and DROP exactly as they do for the user, so
    // nothing leaks into the next test (paths stay exclusive regardless).
    app.confirmAnswer = true;
    app.promptAnswer = "renamed";
    for (const b of [...els(".workbench-tab-close")]) {
      app.confirmAnswer = true;
      b.click();
      await tick();
    }
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  });

  it("typing edits buffer+layer; the tab dot lands; Ctrl+S saves with the read's mtime and clears dirty", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "ab\n");
    // EDITABLE posture: the editor is mounted, clean, and the data-line
    // seam carried into the editor's own layer.
    expect(el(".editor")).toBeTruthy();
    expect(els(".editor-line").map((r) => r.getAttribute("data-line"))).toEqual(["1"]);
    expect(codeText()).toBe("ab");
    expect(document.querySelector(".workbench-dirty")).toBeNull();

    // Type: keydown intercepted BEFORE default; the buffer owns the text
    // and the capture textarea STAYS EMPTY (the desync invariant).
    key("End");
    await tick();
    key("c");
    await tick();
    expect(codeText()).toBe("abc");
    expect(taValue()).toBe("");
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(el(".file-view-status").textContent).toContain("edited");

    // Ctrl+S: one saveFile frame, content rebuilt byte-exact (the trailing
    // newline the read carried), BASE = the mtime the read reported.
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; path: string; content: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.path).toBe(EDIT_PATH);
    expect(save.content).toBe("abc\n");
    expect(save.baseMtimeMs).toBe(1000);

    // Success: dot off, base moves to the file's NEW mtime -- the NEXT save
    // carries it (the conflict gate's chain stays honest).
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2000 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
    clearSent();
    key("!");
    await tick();
    key("s", { ctrlKey: true });
    await tick();
    const save2 = sent<{ requestId: number; baseMtimeMs: number; content: string }>("saveFile").pop()!;
    expect(save2.baseMtimeMs).toBe(2000);
    expect(save2.content).toBe("abc!\n");
    ws.fireMessage({ type: "fileOpResult", requestId: save2.requestId, path: EDIT_PATH, mtimeMs: 2500 });
    await tick();
  });

  it("the conflict refusal offers Overwrite (resend with the fresh mtime), which lands clean", async () => {
    await openFile(CONFLICT_PATH);
    await loadComplete(CONFLICT_PATH, "mine\n");
    key("End");
    await tick();
    key("X");
    await tick();
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    // The server wrote NOTHING: conflict + the CURRENT mtime + the honest
    // line. The dialog names BOTH doors.
    app.confirmSeen = [];
    app.confirmAnswer = true; // the Overwrite door
    ws.fireMessage({
      type: "fileOpResult",
      requestId: save.requestId,
      conflict: true,
      mtimeMs: 5555,
      error: "wconf.txt changed on disk since it was read -- reload or overwrite deliberately",
    });
    await tick();
    expect(app.confirmSeen.join()).toContain("changed on disk");
    expect(app.confirmSeen.join()).toContain("Overwrite");
    expect(app.confirmSeen.join()).toContain("DISCARDS");
    // Overwrite: the resend carries the FRESH mtime as its base (the
    // server's pinned flow) and success clears the dirty state.
    const again = sent<{ requestId: number; baseMtimeMs: number; content: string }>("saveFile").pop()!;
    expect(again.baseMtimeMs).toBe(5555);
    expect(again.content).toBe("mineX\n");
    ws.fireMessage({ type: "fileOpResult", requestId: again.requestId, path: CONFLICT_PATH, mtimeMs: 6000 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
  });

  it("conflict Cancel reloads from disk: the buffer rebuilds from the fresh bytes, dirty clears", async () => {
    await openFile(CONFLICT_PATH);
    await loadComplete(CONFLICT_PATH, "mine\n");
    key("End");
    await tick();
    key("Z");
    await tick();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    app.confirmSeen = [];
    app.confirmAnswer = false; // the Cancel door: reload, discard
    ws.fireMessage({
      type: "fileOpResult",
      requestId: save.requestId,
      conflict: true,
      mtimeMs: 5555,
      error: "wconf.txt changed on disk since it was read -- reload or overwrite deliberately",
    });
    await tick();
    expect(app.confirmSeen.join()).toContain("DISCARDS");
    // The Cancel door reloads SYNCHRONOUSLY inside the reply (one confirm
    // already said "DISCARDS", so onFileReload skips its own gate): the
    // reload frame is already on the wire -- no clearSent here, it would
    // eat the very request asserted below.
    const reload = sent<{ requestId: number; path: string; offset: number }>("readFile").pop()!;
    expect(reload.path).toBe(CONFLICT_PATH);
    expect(reload.offset).toBe(0);
    ws.fireMessage({
      type: "readFileResult",
      requestId: reload.requestId,
      path: CONFLICT_PATH,
      offset: 0,
      content: "from disk\n",
      mtimeMs: 5555,
    });
    await tick();
    expect(codeText()).toBe("from disk");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("closing a dirty tab confirms; refused the tab stays, accepted the reopen re-reads fresh", async () => {
    await openFile(CLOSE_PATH);
    await loadComplete(CLOSE_PATH, "keep me\n");
    key("End");
    await tick();
    key("d");
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();
    // Refused: the tab (and its unsaved text) survive.
    app.confirmSeen = [];
    app.confirmAnswer = false;
    el(".workbench-tab-close").click();
    await tick();
    expect(app.confirmSeen.join()).toContain("unsaved");
    expect(workbenchStore.get().tabs.some((t) => t.id === CLOSE_PATH)).toBe(true);
    expect(el(".editor")).toBeTruthy();
    // Confirmed: the tab closes; reopening RE-READS (the discarded buffer's
    // stale cache must not masquerade as the truth).
    app.confirmAnswer = true;
    el(".workbench-tab-close").click();
    await tick();
    expect(workbenchStore.get().tabs.some((t) => t.id === CLOSE_PATH)).toBe(false);
    clearSent();
    workbenchStore.open({ id: CLOSE_PATH, kind: "file", label: "wclose.txt", dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number }>("readFile").pop()!;
    expect(req).toBeTruthy();
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path: CLOSE_PATH, offset: 0, content: "keep me\n", mtimeMs: 1000 });
    await tick();
    expect(codeText()).toBe("keep me");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("the whitespace toggle marks the editor and persists per browser (localStorage)", async () => {
    await openFile(WS_PATH);
    await loadComplete(WS_PATH, "a b\tc\n  ");
    expect(els(".editor-line .ws").length).toBe(0);
    // Toggle ON: middle dots + the tab arrow appear; the pref persists.
    el(".editor-ws-btn").click();
    await tick();
    expect(store.get("hotdog-webui-show-ws")).toBe("1");
    expect(els(".editor-line .ws-space").length).toBeGreaterThan(0);
    expect(els(".editor-line .ws-tab").length).toBe(1);
    expect(els(".editor-line .ws-trail").length).toBeGreaterThan(0);
    expect(el(".editor-ws-btn").getAttribute("aria-pressed")).toBe("true");
    // Toggle OFF: marks vanish, the key goes away too (remove, not "0").
    el(".editor-ws-btn").click();
    await tick();
    expect(els(".editor-line .ws").length).toBe(0);
    expect(store.has("hotdog-webui-show-ws")).toBe(false);
  });

  it("an over-cap read STAYS read-only with the honest note and no further auto-paging", async () => {
    await openFile(CAP_PATH);
    await answerRead(CAP_PATH, { offset: 0, content: "y".repeat(300000) + "\n", truncated: true, mtimeMs: 1 });
    expect(document.querySelector(".editor")).toBeNull();
    expect(els(".file-view-note").map((n) => n.textContent).join()).toContain("Over the 256 KiB edit cap");
    // The seam STOPPED paging: the accumulation already proved the verdict.
    clearSent();
    await tick();
    expect(sent("readFile")).toHaveLength(0);
  });

  it("IME composition commits ONCE at compositionend (keydown inert mid-composition, textarea cleared)", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "");
    const ta = el(".editor-input") as unknown as HTMLTextAreaElement;
    ta.dispatchEvent({ type: "compositionstart" } as unknown as Event);
    ta.value = "\u306b"; // the IME owns the textarea between start and end
    key("x"); // inert while composing: nothing reaches the buffer
    await tick();
    expect(codeText()).toBe("");
    ta.dispatchEvent({ type: "compositionend", data: "\u306b\u307b" } as unknown as Event);
    await tick();
    expect(codeText()).toBe("\u306b\u307b");
    expect(taValue()).toBe("");
    expect(el(".workbench-dirty")).toBeTruthy();
  });

  it("paste inserts clipboardData text as one block; Ctrl+C writes the selection through the copyText seam", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "");
    const ta = el(".editor-input") as unknown as HTMLTextAreaElement;
    ta.dispatchEvent({
      type: "paste",
      clipboardData: { getData: () => "two\r\nlines" },
    } as unknown as Event);
    await tick();
    expect(els(".editor-line").length).toBe(2);
    expect(el(".editor-line").textContent).toContain("two");
    expect(taValue()).toBe("");
    // Select-all then Ctrl+C: the payload goes STRAIGHT to the clipboard
    // seam (copyText) and the keydown is preventDefault'd. The old
    // stage-the-textarea-and-let-the-native-copy-fire contract was a lie:
    // our own copy handler wiped the value before the default action read
    // it, and the fake DOM has no default action to see it. The textarea
    // must stay clean throughout.
    const copied: string[] = [];
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
      configurable: true,
    });
    try {
      key("a", { ctrlKey: true });
      await tick();
      // dispatchEvent returns !defaultPrevented, so false == claim accepted.
      expect(key("c", { ctrlKey: true })).toBe(false);
      await tick(); // copyText's writeText lands on the microtask queue
      expect(copied).toEqual(["two\nlines"]);
      expect(taValue()).toBe("");
      // With NO selection the caret's whole line is the payload, so the chord
      // is claimed here too (the line-clip rule) -- and the textarea stays clean.
      key("End");
      await tick();
      expect(key("c", { ctrlKey: true })).toBe(false);
      await tick();
      expect(copied).toEqual(["two\nlines", "\nlines"]);
      expect(codeText()).toBe("two");
      // onCopy survives as the residue cleaner it now actually is: a stray
      // copy event over composition residue still restores the invariant.
      ta.value = "\u306b";
      ta.dispatchEvent({ type: "copy" } as unknown as Event);
      expect(taValue()).toBe("");
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it("rename follows the dirty tab: same seat, dot survives, save targets the NEW path", async () => {
    await openTreeFixture();
    clearSent();
    workbenchStore.open({ id: TREE_PATH, kind: "file", label: "wtree.txt", dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path: TREE_PATH, offset: 0, content: "src\n", mtimeMs: 7000 });
    await tick();
    key("End");
    await tick();
    key("t");
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();
    // Back to the tree, rename the row (the prompt answers BEFORE the click:
    // the menu action reads it synchronously and ships the frame).
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
    app.promptAnswer = "wtree2.txt";
    const btn = els(".ft-row").find((r) => r.getAttribute("data-path") === TREE_PATH)?.querySelector(".ft-row-btn") as HTMLElement;
    btn!.dispatchEvent({ type: "contextmenu", currentTarget: btn, clientX: 20, clientY: 20 } as unknown as Event);
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Rename")!.click();
    await tick();
    const ren = sent<{ requestId: number; oldPath: string; newPath: string }>("renamePath").pop()!;
    expect(ren.oldPath).toBe(TREE_PATH);
    expect(ren.newPath).toBe("/rootA/wtree2.txt");
    ws.fireMessage({ type: "fileOpResult", requestId: ren.requestId, path: "/rootA/wtree2.txt" });
    await tick();
    // The tab followed the file: SAME strip seat (index 0 is the tree), the
    // file tab re-pointed, the dot STILL on (unsaved text survived), and
    // Ctrl+S targets the NEW path with the ORIGINAL base.
    expect(workbenchStore.get().tabs.some((t) => t.id === TREE_PATH)).toBe(false);
    expect(workbenchStore.get().tabs.some((t) => t.id === "/rootA/wtree2.txt")).toBe(true);
    expect(el(".workbench-dirty")).toBeTruthy();
    // Back onto the followed tab: the EDITED text is still in the layer.
    // (The label's textContent carries the dirty dot too -- match on the
    // name only.)
    els("#workbench-tabs [role=tab]").find((b) => (b.textContent ?? "").startsWith("wtree2.txt"))!.click();
    await tick();
    expect(el(".editor")).toBeTruthy();
    expect(codeText()).toBe("srct");
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; path: string; content: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.path).toBe("/rootA/wtree2.txt");
    expect(save.content).toBe("srct\n");
    expect(save.baseMtimeMs).toBe(7000);
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: "/rootA/wtree2.txt", mtimeMs: 8000 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("a clean close keeps the cache: zero-traffic reopen opens EDITABLE off the survived mtime; a save invalidates it", async () => {
    await openFile(KEEP_PATH);
    await loadComplete(KEEP_PATH, "stay\n", 4242);
    expect(el(".editor")).toBeTruthy();
    // CLEAN close: the discard gate never asks, and nothing goes on the wire.
    app.confirmSeen = [];
    els(".workbench-tab-close").at(-1)!.click();
    await tick();
    expect(app.confirmSeen).toHaveLength(0);
    clearSent();
    // Reopen: activation draws the cached view (the reopen-must-not-wipe
    // doctrine holds) AND the editor mounts anyway -- activation is the
    // cached ready view's "open editable" hook.
    workbenchStore.open({ id: KEEP_PATH, kind: "file", label: "wkeep.txt", dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    expect(sent("readFile")).toHaveLength(0);
    expect(el(".editor")).toBeTruthy();
    expect(codeText()).toBe("stay");
    // The BASE survived the close: the save carries the read's mtime.
    key("End");
    await tick();
    key("!");
    await tick();
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; content: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.content).toBe("stay!\n");
    expect(save.baseMtimeMs).toBe(4242);
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: KEEP_PATH, mtimeMs: 5000 });
    await tick();
    // A SUCCESSFUL SAVE invalidates the cached bytes (the disk is ahead now):
    // the next reopen pays a fresh read, so it can never edit off stale text.
    els(".workbench-tab-close").at(-1)!.click();
    await tick();
    clearSent();
    workbenchStore.open({ id: KEEP_PATH, kind: "file", label: "wkeep.txt", dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    expect(sent("readFile")).toHaveLength(1);
  });

  it("Ctrl+X with an EMPTY selection cuts the caret's whole line; a selection still cuts the selection", async () => {
    await openFile(CUT_PATH);
    await loadComplete(CUT_PATH, "ab\ncd"); // caret at (0,0); two lines, trailing NL
    key("End");
    await tick();
    expect(codeText()).toBe("ab");
    clearSent();
    key("x", { ctrlKey: true }); // caret at End of line 1, NOTHING selected
    await tick();
    // The line IS the selection: it goes whole -- NOT the character left of
    // the caret (the pre-fix caret-backspace leak), and the next line moves up.
    expect(codeText()).toBe("cd");
    expect(els(".editor-line").length).toBe(1);
    expect(document.querySelector(".workbench-dirty")).toBeTruthy();
    // ONE undo step puts the line back, and the buffer reads clean again.
    key("z", { ctrlKey: true });
    await tick();
    expect(els(".editor-line").map((r) => r.getAttribute("data-line"))).toEqual(["1", "2"]);
    expect(codeText()).toBe("ab");
    expect(document.querySelector(".workbench-dirty")).toBeNull();

    // Column 0 is no different: the line still goes, the tail still moves up.
    key("Home");
    await tick();
    key("x", { ctrlKey: true });
    await tick();
    expect(codeText()).toBe("cd");
    expect(els(".editor-line").length).toBe(1);
    key("z", { ctrlKey: true });
    await tick();
    expect(els(".editor-line").length).toBe(2);
    // A REAL selection still cuts the SELECTION: the line rule never takes
    // over. Select-all then Ctrl+X empties the buffer and dirties it.
    key("a", { ctrlKey: true });
    await tick();
    key("x", { ctrlKey: true });
    await tick();
    expect(codeText()).toBe("");
    expect(el(".workbench-dirty")).toBeTruthy();
  });

  it("an empty-area click below the content puts the caret at the buffer END", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "ab\ncd");
    // The full-height sheet paints empty space below the last row; a click
    // there is the viewport's own (no row handled it), and it maps to the
    // buffer's END -- the next typed character lands after "cd", not on a
    // phantom row. (The test DOM has no layout, so we hit the viewport, not
    // a phantom coordinate.)
    const viewport = el(".editor-viewport");
    viewport.dispatchEvent({ type: "mousedown", clientX: 40, clientY: 100000 } as unknown as Event);
    await tick();
    key("Z");
    await tick();
    expect(els(".editor-line").map((r) => r.textContent)).toEqual(["1ab", "2cdZ"]);
    expect(el(".workbench-dirty")).toBeTruthy();
  });

  it("a save in flight followed by a rename: the reply clears the saving gate on the moved session", async () => {
    await openTreeFixture();
    clearSent();
    workbenchStore.open({ id: TREE_PATH, kind: "file", label: "wtree.txt", dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path: TREE_PATH, offset: 0, content: "src\n", mtimeMs: 7000 });
    await tick();
    key("End");
    await tick();
    key("t"); // "srct", dirty
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();

    // Ctrl+S ships the save for the OLD path with the read's base; the reply
    // stays IN FLIGHT (do not answer it yet).
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; path: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.path).toBe(TREE_PATH);
    expect(save.baseMtimeMs).toBe(7000);
    expect(el(".file-view-status").textContent).toContain("saving...");

    // Rename the file WHILE the save is in flight, and let the rename reply
    // land FIRST (the session moves to the new spelling).
    els("#workbench-tabs [role=tab]")[0]!.click(); // back to the tree
    await tick();
    app.promptAnswer = "wtree2.txt";
    const btn = els(".ft-row").find((r) => r.getAttribute("data-path") === TREE_PATH)?.querySelector(".ft-row-btn") as HTMLElement;
    btn!.dispatchEvent({ type: "contextmenu", currentTarget: btn, clientX: 20, clientY: 20 } as unknown as Event);
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Rename")!.click();
    await tick();
    const ren = sent<{ requestId: number; oldPath: string; newPath: string }>("renamePath").pop()!;
    expect(ren.oldPath).toBe(TREE_PATH);
    ws.fireMessage({ type: "fileOpResult", requestId: ren.requestId, path: "/rootA/wtree2.txt" });
    await tick();

    // Now the save reply lands with an ERROR. Its pending record was
    // retargeted to the MOVED session, so it clears `saving` there (before
    // the retarget the OLD-path lookup missed and the gate stuck true
    // forever -- every later Ctrl+S was silently refused).
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, error: "read-only filesystem" });
    await tick();
    // Back onto the followed tab: still dirty, NOT stuck on "saving...".
    els("#workbench-tabs [role=tab]").find((b) => (b.textContent ?? "").startsWith("wtree2.txt"))!.click();
    await tick();
    expect(el(".editor")).toBeTruthy();
    expect(codeText()).toBe("srct");
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(el(".file-view-status").textContent).toContain("edited");

    // Ctrl+S works again and ships for the NEW path with the PRE-RENAME base.
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save2 = sent<{ requestId: number; path: string; content: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save2.path).toBe("/rootA/wtree2.txt");
    expect(save2.content).toBe("srct\n");
    expect(save2.baseMtimeMs).toBe(7000);
    // A successful save then lands it clean on the new path.
    ws.fireMessage({ type: "fileOpResult", requestId: save2.requestId, path: "/rootA/wtree2.txt", mtimeMs: 8000 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("a dirty buffer vetoes a page leave (the refresh would silently eat it); a clean one does not", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "abc\n");
    // Clean editor: the leave event is not vetoed (no nag).
    expect(fireEditorLeave()).toBe(false);
    // Type -> dirty: a refresh/close now shows the browser's prompt.
    key("End");
    await tick();
    key("!");
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(fireEditorLeave()).toBe(true);
    // Save it clean: the veto lifts.
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2000 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(fireEditorLeave()).toBe(false);
  });

  it("the veto guard ships on beforeunload, NOT the non-cancelable pagehide", async () => {
    // pagehide is NOT cancelable in modern browsers -- a veto registered
    // there is inert forever. The pin fires EACH event separately, so a
    // guard that rode the shared DRAFT_LEAVE_EVENT (which is pagehide in a
    // browser, where onpagehide exists) could not pass it.
    const fireOne = (type: string): boolean => {
      let prevented = false;
      for (const cb of [...(winListeners.get(type) ?? [])])
        cb({ type, preventDefault: () => (prevented = true), returnValue: undefined } as unknown as Event);
      return prevented;
    };
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "abc\n");
    key("End");
    await tick();
    key("!");
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(fireOne("beforeunload")).toBe(true); // the cancelable event carries the veto
    expect(fireOne("pagehide")).toBe(false); // nothing rides the inert one
    // Clean it for the rest of the suite (same save dance as the pin above).
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2000 });
    await tick();
  });

  it("mouse selection: row mousedown then drag across a line boundary selects", async () => {
    // The repro ("unable to select text at all") only bites with real
    // rects: the capture textarea sat one gutter LEFT of the caret and ate
    // the next press. This pin drives the geometry a real browser reports
    // (viewport at {left:100,top:50}, code at x=140 -- one gutter right)
    // and asserts a row-anchored drag extends the selection across rows.
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "ab\ncd");
    const viewport = el(".editor-viewport");
    const rows = els(".editor-line");
    const code0 = rows[0]!.querySelector(".editor-code")!;
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height });
    (viewport as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(100, 50, 600, 400);
    (code0 as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(140, 50, 600, 20);
    // Press inside row 0 at column 1.
    rows[0]!.dispatchEvent({
      type: "mousedown",
      currentTarget: rows[0],
      clientX: 140 + cw,
      clientY: 60,
    } as unknown as Event);
    await tick();
    // Drag to row 1, column 2 (buttons held).
    viewport.dispatchEvent({
      type: "mousemove",
      currentTarget: viewport,
      buttons: 1,
      clientX: 140 + 2 * cw,
      clientY: 80,
    } as unknown as Event);
    await tick();
    // Both rows carry selection rects (the overlay painted the range)...
    expect(els(".editor-line .editor-sel").length).toBe(2);
    // ...and the NEXT keystroke replaces the cross-line range, proving the
    // buffer's selection (not just the paint) moved: "b\ncd" -> "Z".
    key("Z");
    await tick();
    expect(els(".editor-line").map((r) => r.textContent)).toEqual(["1aZ"]);
    // Leave the buffer CLEAN for the pins that reuse this path (a dirty
    // session would short-circuit the next openFile's readFile request).
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2100 });
    await tick();
  });

  it("the FIRST gesture can be an empty-area drag: the drag x rides the LIVE code rect (real-Chromium repro)", async () => {
    // The drag's x origin must ride the LIVE code rect: one captured at
    // press time is 0 before the first-ever row
    // press, so a page's first gesture -- drag from the empty sheet --
    // lands a whole gutter RIGHT of the pointer. The pin injects the rects
    // a real browser reports and drives the fresh-page sequence: viewport
    // press (no row handler), one held move into row 2.
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "alpha\nbeta gamma\ndelta");
    const viewport = el(".editor-viewport");
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height });
    (viewport as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(100, 50, 600, 400);
    // Row 1's code origin sits at x=140 (one gutter right of the viewport).
    const code0 = els(".editor-line")[0]!.querySelector(".editor-code")!;
    (code0 as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(140, 50, 600, 20);
    viewport.dispatchEvent({ type: "mousedown", currentTarget: viewport, clientX: 400, clientY: 250 } as unknown as Event);
    await tick();
    // Held move to row 2 ("beta gamma") at column 3, x read off the LIVE rect.
    viewport.dispatchEvent({ type: "mousemove", currentTarget: viewport, buttons: 1, clientX: 140 + 3 * cw, clientY: 50 + 25 } as unknown as Event);
    await tick();
    viewport.dispatchEvent({ type: "mouseup", currentTarget: viewport } as unknown as Event);
    await tick();
    const caret = el(".editor-caret");
    // The head is at (1,3): the caret paints on row 2 at 3 cells... a stale
    // zero origin would instead land it past col 20 (x = clientX, no gutter).
    expect(caret.getAttribute("style")).toContain(`left:${3 * cw}px`);
    expect(caret.parentElement!.parentElement!.getAttribute("data-line")).toBe("2");
    // ...and the anchor stayed at the buffer's END (the empty-area rule):
    // the selection paints across rows 2 and 3.
    expect(els(".editor-line .editor-sel").length).toBe(2);
    key("Escape"); // collapse the range back to a caret for the pins below
    await tick();
    // Leave the read cache INVALIDATED for the pins that reuse this path:
    // content-based dirty makes a same-bytes space-then-backspace CLEAN and
    // Ctrl+S honestly a no-op, so the exit needs a REAL edit -- a
    // SUCCESSFUL save drops the cache (doctrine) so the next openFile pays
    // a fresh read instead of a zero-traffic cache reopen.
    key("x");
    await tick();
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2100 });
    await tick();
  });

  it("a wheel-scroll MID-DRAG does not shift the columns: the origin re-reads per move (real-Chromium repro)", async () => {
    // Press a row (capturing codeLeft), wheel horizontally, keep dragging:
    // with the captured origin every column
    // lands scrollLeft/cw cells off. Injecting the shifted live rect and
    // aiming at column 4 must land column 4, not column 0 (the stale x
    // clamps negative once the content slid 40px past the old origin).
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "alpha\nbeta gamma");
    const viewport = el(".editor-viewport");
    const rows = els(".editor-line");
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height });
    (viewport as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(100, 50, 600, 400);
    const code0 = rows[0]!.querySelector(".editor-code")!;
    (code0 as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(140, 50, 600, 20);
    // Press row 1 at column 2.
    rows[0]!.dispatchEvent({ type: "mousedown", currentTarget: rows[0], clientX: 140 + 2 * cw, clientY: 60 } as unknown as Event);
    await tick();
    // The wheel slides the content 40px left: the LIVE code origin is now
    // 100. The row-2 aim point for column 3 moves with it.
    (code0 as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(100, 50, 600, 20);
    viewport.dispatchEvent({ type: "mousemove", currentTarget: viewport, buttons: 1, clientX: 100 + 3 * cw, clientY: 80 } as unknown as Event);
    await tick();
    viewport.dispatchEvent({ type: "mouseup", currentTarget: viewport } as unknown as Event);
    await tick();
    const caret = el(".editor-caret");
    expect(caret.getAttribute("style")).toContain(`left:${3 * cw}px`);
    expect(caret.parentElement!.parentElement!.getAttribute("data-line")).toBe("2");
    // Anchor survives at the press point (row 1, column 2).
    expect(els(".editor-line .editor-sel").length).toBe(2);
    key("Escape");
    await tick();
    // Same real-edit-then-save exit as the pin above (same bytes are now
    // honestly CLEAN; the successful save drops the read cache).
    key("x");
    await tick();
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2200 });
    await tick();
  });

  it("marks ON: a drag extends and the anchor row's rect starts AT the anchor column", async () => {
    // The marks-on live repro ("it will not highlight or
    // select anything"): the drag DOES reach
    // the viewport and the buffer DOES extend -- the rects were painted ZERO PIXELS TALL
    // (the empty abs child has no vertical extent, pinned structurally in
    // webui-editor-layout-css), and the anchor row's rect painted from x=0
    // no matter where the press landed. This pin drives the marks-on gesture
    // with the real-browser rects injected: press to the RIGHT of a tab,
    // drag across a row; the anchor row's rect must start at
    // xForCol(anchor.col), and one keystroke must replace the range.
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "\tab\ncd");
    const wasOn = el(".editor-ws-btn").getAttribute("aria-pressed") === "true";
    if (!wasOn) {
      el(".editor-ws-btn").click();
      await tick();
    }
    const viewport = el(".editor-viewport");
    const rows = els(".editor-line");
    const code0 = rows[0]!.querySelector(".editor-code")!;
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height });
    (viewport as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(100, 50, 600, 400);
    (code0 as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(140, 50, 600, 20);
    // Press at visual column 5 (right of the tab: code column 2), drag to
    // row 2 column 2 with the button held.
    rows[0]!.dispatchEvent({ type: "mousedown", currentTarget: rows[0], clientX: 140 + 5 * cw, clientY: 60 } as unknown as Event);
    await tick();
    viewport.dispatchEvent({ type: "mousemove", currentTarget: viewport, buttons: 1, clientX: 140 + 2 * cw, clientY: 80 } as unknown as Event);
    await tick();
    viewport.dispatchEvent({ type: "mouseup", currentTarget: viewport } as unknown as Event);
    await tick();
    const sels = els(".editor-line .editor-sel");
    expect(sels.length).toBe(2);
    // Anchor row: starts at xForCol(code col 2) = the tab's 4 cells + one.
    expect(sels[0]!.getAttribute("style")).toContain(`left:${5 * cw}px`);
    // Head row: ends at xForCol(code col 2) of "cd".
    expect(sels[1]!.getAttribute("style")).toContain(`width:${2 * cw}px`);
    if (!wasOn) {
      el(".editor-ws-btn").click();
      await tick();
    }
    // The selection is REAL: one keystroke replaces the cross-row range.
    key("Z");
    await tick();
    expect(els(".editor-line").map((r) => r.textContent)).toEqual(["1\taZ"]);
    // Same cache-invalidation exit as the pins above.
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2300 });
    await tick();
  });

  it("alt+click adds carets and one keystroke edits at EVERY caret (DOM seam)", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "ab\ncd");
    const rows = els(".editor-line");
    // The shipped CLICK-POINT rule: alt+click adds a caret where clicked
    // (0,1) then (1,1); the base caret from the load rides along at (0,0).
    rows[0]!.dispatchEvent({ type: "mousedown", altKey: true, currentTarget: rows[0], clientX: 8, clientY: 60 } as unknown as Event);
    await tick();
    rows[1]!.dispatchEvent({ type: "mousedown", altKey: true, currentTarget: rows[1], clientX: 8, clientY: 75 } as unknown as Event);
    await tick();
    // Three painted carets' worth of selection state -> type once, edits land at all.
    key("X");
    await tick();
    expect(els(".editor-line").map((r) => r.textContent)).toEqual(["1XaXb", "2cXd"]);
    // Leave the buffer CLEAN for the pins that reuse this path (a dirty
    // session would short-circuit the next openFile's readFile request).
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2100 });
    await tick();
  });

  it("the matched-pair tint appears on bracket adjacency and vanishes on move", async () => {
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "( ) x");
    // Caret at (0,0) sits right of nothing but ADJACENT to "(" -> the pair
    // (0,0)-(0,2) is tinted (one cell each side).
    expect(els(".editor-match").length).toBe(2);
    key("End"); // caret to the line end -- nothing adjacent anymore
    await tick();
    expect(els(".editor-match").length).toBe(0);
    // Cleanup INLINE (the shared openFile helper needs the NEXT test's read
    // to actually ship). First the new doctrine, observed: a same-bytes
    // type-and-delete is CLEAN again (content-based dirty, the dot flips
    // off). Then the cache exit: a clean Ctrl+S is a no-op, so a REAL edit
    // goes in and its SUCCESSFUL save drops the read cache (doctrine) --
    // the next openFile re-reads instead of reopening zero-traffic off cache.
    key(" ");
    await tick();
    expect(el(".workbench-dirty")).toBeTruthy();
    key("Backspace");
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    key("q");
    await tick();
    clearSent();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number }>("saveFile").pop()!;
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: EDIT_PATH, mtimeMs: 2100 });
    await tick();
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("a tab's whitespace mark occupies EXACTLY its tab-stop cells (marks add no advance)", async () => {
    await openFile(WSTAB_PATH);
    await loadComplete(WSTAB_PATH, "x\ty\nz = 1\n"); // 'x'=1, tab at visual 1 -> 3 cells -> stop 4
    // Marks ON (then restore the per-browser pref for the rest of the suite).
    const wasOn = el(".editor-ws-btn").getAttribute("aria-pressed") === "true";
    if (!wasOn) {
      el(".editor-ws-btn").click();
      await tick();
    }
    // The marks are ZERO-IMPACT OVERLAYS: the
    // wrapper carries the REAL whitespace character -- the flow advance
    // equals the unmarked line's whatever face the browser paints (CSS
    // tab-size still expands the tab to its stop) -- and the glyph is a
    // separate aria-hidden span out of the flow. Arrow at the tab's cell
    // start, dot over the space, and the DOM text stays honest. (In-flow
    // mark glyphs ride raw fallback metrics -- the drift this shape makes
    // impossible.)
    const tabMark = els(".editor-line .ws-tab")[0]!;
    expect(tabMark.textContent).toBe("\u2192\t"); // overlay arrow + the REAL tab
    const spaceMark = els(".editor-line .ws-space")[0]!;
    expect(spaceMark.textContent).toBe("\u00b7 "); // overlay dot + the REAL space
    const glyphs = els(".editor-line .ws-glyph");
    expect(glyphs.length).toBeGreaterThan(0);
    for (const glyph of glyphs) expect(glyph.getAttribute("aria-hidden")).toBe("true");
    if (!wasOn) {
      el(".editor-ws-btn").click();
      await tick();
    }
  });

  it("the webfont settling re-measures the shared cell width and repaints the caret", async () => {
    const ed = await import("@extensions/webui/ui/files/editor/editor.tsx");
    await openFile(EDIT_PATH);
    await loadComplete(EDIT_PATH, "0123456789");
    key("End"); // caret at column 10
    await tick();
    const caretStyle = (): string => el(".editor-caret").getAttribute("style") ?? "";
    // No layout in the test DOM -> the deterministic fallback cell (8px).
    expect(ed.charWidth()).toBe(8);
    expect(caretStyle()).toContain("left:80px"); // 10 cells x 8
    // The webfont finishes: the probe now measures a wider mono advance (a
    // swapped-in Reddit Mono). document.fonts drives this in a real browser;
    // the injected reader stands in for the probe's offsetWidth here.
    expect(ed.remeasureCharWidth(() => 1200)).toBe(true); // 100 glyphs -> 12/cell
    expect(ed.charWidth()).toBe(12);
    await tick();
    // Mounted editors repainted: the caret re-placed onto the new advance, and
    // the click hit-test shares the SAME mapping (xForCol/colForX), so a click
    // and the caret it lands on stay glued together -- no column drift.
    expect(caretStyle()).toContain("left:120px"); // 10 cells x 12
    // The font-settled wiring: a FontFaceSet whose set is ready re-measures.
    let settled = false;
    await ed.installFontRemeasure(
      { ready: Promise.resolve(), load: () => (settled = true, Promise.resolve()) },
      () => 800, // back to the fallback advance on settle
    );
    await tick();
    expect(settled).toBe(true); // the exact code faces were requested
    await tick();
    expect(ed.charWidth()).toBe(8); // restored (ready re-measured to 8)
  });

  // ── the foot-bar caret readout + jump ────────────────────────────────────
  // Dedicated paths throughout: a read-only pin leaves its path's cache
  // WARM, so sharing EDIT_PATH (or itself) would silently short-circuit the
  // next openFile's read -- one path per pin keeps every openFile paying
  // (and answering) its own read, and afterEach's confirmed close drops
  // whatever dirt the typing pins leave behind.

  const GOTO_PATH = "/rootA/wgoto.txt";
  const GOTO2_PATH = "/rootA/wgoto2.txt";
  const GOTO3_PATH = "/rootA/wgoto3.txt";
  const GOTO4_PATH = "/rootA/wgoto4.txt";
  const GOTO5_PATH = "/rootA/wgoto5.txt";
  const GOTO6_PATH = "/rootA/wgoto6.txt";
  const GOTO7_PATH = "/rootA/wgoto7.txt";
  const GOTO8_PATH = "/rootA/wgoto8.txt";
  const GOTO9_PATH = "/rootA/wgoto9.txt";

  /** Write a spec into the open jump box and submit it with Enter. */
  async function gotoType(spec: string): Promise<void> {
    const box = el(".editor-goto-input") as unknown as HTMLElement & { value: string };
    box.value = spec;
    box.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    box.dispatchEvent({ type: "keydown", key: "Enter" } as unknown as Event);
    await tick();
  }

  it("the caret readout shows row:col, follows a click, and advances as you type", async () => {
    await openFile(GOTO_PATH);
    await loadComplete(GOTO_PATH, "hello world\nsecond line here");
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    expect(el(".editor-goto-btn").textContent).toBe("1:1");
    // A click places the caret (row mousedown; the zero-rect fallback keeps
    // x == the column's cell) and the readout rides the repaint for free.
    const rows = els(".editor-line");
    rows[1]!.dispatchEvent({ type: "mousedown", currentTarget: rows[1], clientX: 6 * cw, clientY: 75 } as unknown as Event);
    await tick();
    expect(el(".editor-goto-btn").textContent).toBe("2:7");
    // Typing advances the column one cell per character.
    key("z");
    await tick();
    expect(el(".editor-goto-btn").textContent).toBe("2:8");
    key("z");
    await tick();
    expect(el(".editor-goto-btn").textContent).toBe("2:9");
  });

  it("clicking the readout swaps in a focused input seeded with the caret position", async () => {
    await openFile(GOTO2_PATH);
    await loadComplete(GOTO2_PATH, "seed text\nmore");
    // SEAT: immediately LEFT of the whitespace toggle.
    const bar = el(".editor-bar") as unknown as { children: HTMLElement[] };
    const seats = bar.children.map((k) => k.className);
    const wsSeat = seats.indexOf("icon-btn file-reload-btn editor-ws-btn");
    expect(wsSeat).toBeGreaterThan(0);
    expect(seats[wsSeat - 1]).toBe("icon-btn file-reload-btn editor-goto-btn");
    el(".editor-goto-btn").click();
    await tick();
    // PINNED SHAPE: the readout becomes an INPUT carrying the caret value.
    expect(document.querySelector(".editor-goto-btn")).toBeNull();
    const box = el(".editor-goto-input") as unknown as HTMLElement & { value: string };
    expect(box).toBeTruthy();
    expect(box.value).toBe("1:1");
    expect(document.activeElement).toBe(box as unknown as Element);
  });

  it("Enter jumps to N:M, collapses a multi-caret list to one, and closes the box", async () => {
    const lines12 = Array.from({ length: 12 }, (_, i) => `line-${i + 1} padding`);
    await openFile(GOTO3_PATH);
    await loadComplete(GOTO3_PATH, lines12.join("\n") + "\n");
    // Seed TWO carets through the alt+click seam (base at 0:1, added at 2:2).
    els(".editor-line")[1]!.dispatchEvent({ type: "mousedown", altKey: true, currentTarget: els(".editor-line")[1], clientX: 8, clientY: 75 } as unknown as Event);
    await tick();
    el(".editor-goto-btn").click();
    await tick();
    await gotoType("10:5");
    expect(document.querySelector(".editor-goto-input")).toBeNull();
    expect(el(".editor-goto-btn").textContent).toBe("10:5");
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const caret = el(".editor-caret");
    expect(caret.parentElement!.parentElement!.getAttribute("data-line")).toBe("10");
    expect(caret.getAttribute("style")).toContain(`left:${4 * charWidth()}px`);
    // Focus returns to the capture textarea: the editor keeps the keystrokes.
    expect(document.activeElement).toBe(el(".editor-input") as unknown as Element);
    // SINGLE caret (pinned): one keystroke edits exactly ONE row -- the
    // alt+click caret on row 2 is gone, so no second "Q" appears anywhere.
    key("Q");
    await tick();
    const texts = els(".editor-line").map((r) => r.textContent);
    expect(texts[9]).toBe("10lineQ-10 padding");
    expect(texts.filter((t) => (t ?? "").includes("Q"))).toHaveLength(1);
  });

  it("bare N jumps to the line KEEPING the column, clamped to the target line's length", async () => {
    const content = ["x".repeat(60), "pad", "pad", "pad", "pad", "pad", "xyz", "pad", "pad"].join("\n") + "\n";
    await openFile(GOTO4_PATH);
    await loadComplete(GOTO4_PATH, content);
    const { charWidth } = await import("@extensions/webui/ui/files/editor/editor.tsx");
    const cw = charWidth();
    // Park the caret at column 39 (readout 1:40) on the long line.
    const row0 = els(".editor-line")[0]!;
    row0.dispatchEvent({ type: "mousedown", currentTarget: row0, clientX: 39 * cw, clientY: 60 } as unknown as Event);
    await tick();
    expect(el(".editor-goto-btn").textContent).toBe("1:40");
    el(".editor-goto-btn").click();
    await tick();
    await gotoType("7");
    // Line 7 is "xyz" (3 chars): the kept column CLAMPS to its end, and the
    // readout says so (col 3 -> 4 displayed).
    expect(el(".editor-goto-btn").textContent).toBe("7:4");
    const caret = el(".editor-caret");
    expect(caret.parentElement!.parentElement!.getAttribute("data-line")).toBe("7");
    expect(caret.getAttribute("style")).toContain(`left:${3 * cw}px`);
  });

  it("invalid specs refuse honestly: no jump, the box STAYS open, the buffer never moves", async () => {
    await openFile(GOTO5_PATH);
    await loadComplete(GOTO5_PATH, "abcdef\nghijkl\n");
    el(".editor-goto-btn").click();
    await tick();
    for (const bad of ["abc", "0:5", "1:x", "1:2:3", ""]) {
      await gotoType(bad);
      const box = document.querySelector(".editor-goto-input") as unknown as (HTMLElement & { value: string }) | null;
      // PINNED: a refused spec keeps the box open (fix it, do not reopen it).
      expect(box).toBeTruthy();
      expect(box!.value).toBe(bad);
      expect(document.querySelector(".editor-goto-btn")).toBeNull();
    }
    // The caret never moved and nothing was edited.
    expect(el(".editor-caret").parentElement!.parentElement!.getAttribute("data-line")).toBe("1");
    expect(el(".editor-goto-btn")).toBeNull(); // still in input mode
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("Escape cancels and a bare blur cancels: readout back, caret unmoved, editor refocused", async () => {
    await openFile(GOTO6_PATH);
    await loadComplete(GOTO6_PATH, "abcdef\nghijkl\nmnopqr\n");
    // Blur WITHOUT submit: cancel, never a jump.
    el(".editor-goto-btn").click();
    await tick();
    let box = el(".editor-goto-input") as unknown as HTMLElement & { value: string };
    box.value = "3";
    box.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    box.dispatchEvent({ type: "blur" } as unknown as Event);
    await tick();
    expect(document.querySelector(".editor-goto-input")).toBeNull();
    expect(el(".editor-goto-btn").textContent).toBe("1:1");
    // Escape: same cancel, and focus lands back on the capture textarea.
    el(".editor-goto-btn").click();
    await tick();
    box = el(".editor-goto-input") as unknown as HTMLElement & { value: string };
    box.value = "2";
    box.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
    box.dispatchEvent({ type: "keydown", key: "Escape" } as unknown as Event);
    await tick();
    expect(document.querySelector(".editor-goto-input")).toBeNull();
    expect(el(".editor-goto-btn").textContent).toBe("1:1");
    expect(document.activeElement).toBe(el(".editor-input") as unknown as Element);
    // And the caret is where it was: the next keystroke lands at row 1 col 0.
    key("Z");
    await tick();
    expect(els(".editor-line")[0]!.textContent).toBe("1Zabcdef");
  });

  it("keystrokes in the jump box never reach the buffer (native keydown isolation)", async () => {
    await openFile(GOTO7_PATH);
    await loadComplete(GOTO7_PATH, "unchanged\n");
    el(".editor-goto-btn").click();
    await tick();
    const box = el(".editor-goto-input") as unknown as HTMLElement;
    // Ordinary chars, chords, even the editor's own keys -- the editor's
    // handler rides the textarea, so the box's keystrokes die with the box.
    // Ordinary chars, chords, even the editor's own editing keys -- the
    // editor's handler rides the textarea, so the box's keystrokes die with
    // the box (Enter is deliberately absent: that chord belongs to the box,
    // pinned by the jump tests above).
    for (const k of ["x", "Backspace", "Delete", "Tab", "ArrowDown"]) {
      box.dispatchEvent({ type: "keydown", key: k } as unknown as Event);
    }
    box.dispatchEvent({ type: "keydown", key: "a", ctrlKey: true } as unknown as Event);
    await tick();
    expect(codeText()).toBe("unchanged");
    expect(els(".editor-line").length).toBe(1);
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(document.querySelector(".editor-goto-input")).toBeTruthy();
  });

  it("a jump to an off-screen line scrolls the windowed slice along (viewport scrollTop)", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
    await openFile(GOTO8_PATH);
    await loadComplete(GOTO8_PATH, many);
    // Give the viewport a real height (400px = 20 rows) through the scroll
    // event, the same channel the browser uses; the window is rows 1..32.
    const viewport = el(".editor-viewport") as unknown as HTMLElement & { clientHeight: number; scrollTop: number };
    viewport.clientHeight = 400;
    viewport.scrollTop = 0;
    viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
    await tick();
    const visible = (): string[] => els(".editor-line").map((r) => r.getAttribute("data-line")!);
    expect(visible()).toContain("1");
    expect(visible()).not.toContain("50");
    el(".editor-goto-btn").click();
    await tick();
    await gotoType("50");
    // THE WINDOWING PIN: the slice followed the caret (scrollIntoView has no
    // other path here -- the caret paints inside the rendered window).
    expect(visible()).toContain("50");
    expect(visible()).not.toContain("1");
    const caret = el(".editor-caret");
    expect(caret.parentElement!.parentElement!.getAttribute("data-line")).toBe("50");
    expect(el(".editor-goto-btn").textContent).toBe("50:1");
    // The viewport itself carries the jump: row 50 bottom-aligned (50*20+20-400).
    expect(viewport.scrollTop).toBe(600);
  });

  it("Enter hands focus back PREVENTSCROLL: the jump survives the focus handoff", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
    await openFile(GOTO9_PATH);
    await loadComplete(GOTO9_PATH, many);
    const viewport = el(".editor-viewport") as unknown as HTMLElement & { clientHeight: number; scrollTop: number };
    viewport.clientHeight = 400;
    viewport.scrollTop = 0;
    viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
    await tick();
    // Watch the capture textarea's focus calls. A BARE focus() scrolls the
    // viewport back to the textarea's parked (pre-jump) box before the
    // repaint, undoing the jump; preventScroll keeps the jump the last word.
    const ta = el(".editor-input") as unknown as HTMLElement & { focus(o?: unknown): void };
    const realFocus = ta.focus.bind(ta);
    const calls: unknown[] = [];
    ta.focus = (o?: unknown): void => {
      calls.push(o);
      realFocus();
    };
    el(".editor-goto-btn").click();
    await tick();
    await gotoType("50");
    expect(calls).toEqual([{ preventScroll: true }]); // exactly one, guarded
    expect(document.activeElement).toBe(el(".editor-input") as unknown as Element);
    expect(viewport.scrollTop).toBe(600); // still the jump, not the stale park
  });

  // ── find & replace (widget wiring; the finder itself: editor-find.test.ts)
  // House-idiom pins: Ctrl+F opens (the strip's fields take focus, the
  // buffer keeps ZERO keystrokes), the current match rides the buffer's own
  // selection layer, replaces are ONE undo step with the dirty flag
  // re-derived, and the strip state is per PATH (per editor session).

  const FIND_PATH = "/rootA/wfind.txt";
  const FIND2_PATH = "/rootA/wfind2.txt";
  const FIND3_PATH = "/rootA/wfind3.txt";
  const FIND4_PATH = "/rootA/wfind4.txt";
  const FIND5_PATH = "/rootA/wfind5.txt";
  const FIND6_PATH = "/rootA/wfind6.txt";
  const FIND7_PATH = "/rootA/wfind7.txt";

  /** Write into a strip field and fire the input event (the box owns its
   *  caret; the DOM drives the mirror). */
  async function findType(sel: string, text: string): Promise<void> {
    const box = el(sel) as unknown as HTMLElement & { value: string };
    box.value = text;
    box.dispatchEvent({ type: "input" } as unknown as Event);
    await tick();
  }
  const fieldKey = (sel: string, k: string, mods: Record<string, unknown> = {}): void => {
    el(sel).dispatchEvent({ type: "keydown", key: k, ...mods } as unknown as Event);
  };
  const findCount = (): string => el(".editor-find-count").textContent ?? "";
  const allText = (): string =>
    els(".editor-code")
      .map((c) => (c.textContent ?? "").replace(/\u00a0/g, ""))
      .join("\n");

  it("ctrl+F opens the strip focused; typing selects matches, counts, and Enter/Shift+Enter walk with wrap", async () => {
    await openFile(FIND_PATH);
    await loadComplete(FIND_PATH, "one two one\nthree one\n");
    expect(key("f", { ctrlKey: true })).toBe(false); // preventDefault: native find refused
    await tick();
    expect(el(".editor-find")).toBeTruthy();
    // FOCUS: the query field owns the keyboard, NOT the capture textarea.
    expect(document.activeElement).toBe(el(".editor-find-query") as unknown as Element);
    await findType(".editor-find-query", "one");
    expect(findCount()).toBe("1 of 3");
    // The current match is a buffer SELECTION: the theme's own sel layer.
    expect(els(".editor-sel").length).toBe(1);
    fieldKey(".editor-find-query", "Enter");
    await tick();
    expect(findCount()).toBe("2 of 3");
    el(".editor-find-next").click();
    await tick();
    expect(findCount()).toBe("3 of 3");
    el(".editor-find-next").click(); // WRAP
    await tick();
    expect(findCount()).toBe("1 of 3");
    fieldKey(".editor-find-query", "Enter", { shiftKey: true }); // wrap backwards
    await tick();
    expect(findCount()).toBe("3 of 3");
    // Keystrokes inside the strip NEVER reach the buffer (the editor's
    // keydown rides the separate capture textarea -- focus guard by
    // construction -- and the claimed chords stopPropagation on top).
    for (const k of ["x", "Backspace", "Delete", "Tab", "ArrowDown"]) fieldKey(".editor-find-query", k);
    fieldKey(".editor-find-query", "a", { ctrlKey: true });
    await tick();
    expect(allText()).toBe("one two one\nthree one");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("replace field + replace-all: ONE undo lands back on the original and dirty flips clean", async () => {
    await openFile(FIND2_PATH);
    await loadComplete(FIND2_PATH, "one two one\nthree one\n");
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "one");
    await findType(".editor-find-replace", "1");
    // Replace-ALL: ONE transaction over every occurrence (the performTx
    // multi-edit seam -- every staged range reverts as one undo step).
    el(".editor-replace-all").click();
    await tick();
    expect(allText()).toBe("1 two 1\nthree 1");
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(el(".file-view-status").textContent).toContain("edited");
    key("z", { ctrlKey: true }); // ONE undo
    await tick();
    expect(allText()).toBe("one two one\nthree one");
    expect(document.querySelector(".workbench-dirty")).toBeNull(); // baseline again -> clean
    expect(el(".file-view-status").textContent).toContain("saved");
    // Replace-ONE swaps ONLY the current match and ADVANCES to the next;
    // it is its own undo step.
    el(".editor-replace-one").click();
    await tick();
    expect(allText()).toBe("1 two one\nthree one");
    expect(findCount()).toBe("1 of 2");
    key("z", { ctrlKey: true });
    await tick();
    expect(allText()).toBe("one two one\nthree one");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("select-all occurrences -> every caret types (the existing multi-caret machine)", async () => {
    await openFile(FIND3_PATH);
    await loadComplete(FIND3_PATH, "x ax bx");
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "x");
    expect(findCount()).toBe("1 of 3");
    el(".editor-find-select-all").click();
    await tick();
    // The strip yields: closed, focus back on the editor, THREE ranges.
    expect(document.querySelector(".editor-find")).toBeNull();
    expect(document.activeElement).toBe(el(".editor-input") as unknown as Element);
    key("Q"); // the buffer's own multi-edit typing path
    await tick();
    expect(allText()).toBe("Q aQ bQ");
    expect(el(".workbench-dirty")).toBeTruthy();
  });

  it("alt+Enter in the field selects all occurrences too; Escape keeps the match and hands focus back", async () => {
    await openFile(FIND4_PATH);
    await loadComplete(FIND4_PATH, "x ax bx");
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "x");
    fieldKey(".editor-find-query", "Enter", { altKey: true }); // alt+Enter: audited free as a chord
    await tick();
    expect(document.querySelector(".editor-find")).toBeNull();
    key("Z");
    await tick();
    expect(allText()).toBe("Z aZ bZ");
    // Escape path (widget open, field focused): close, FOCUS returns to the
    // editor, the current match STAYS selected -- the next keystroke eats it.
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "aZ"); // one match at (0,2)
    expect(findCount()).toBe("1 of 1");
    fieldKey(".editor-find-query", "Escape");
    await tick();
    expect(document.querySelector(".editor-find")).toBeNull();
    expect(document.activeElement).toBe(el(".editor-input") as unknown as Element);
    key("!");
    await tick();
    expect(allText()).toBe("Z ! bZ"); // the selection ate the keystroke: it survived the close
  });

  it("a bad regex is an honest line in the strip, never a crash; toggles re-scope", async () => {
    await openFile(FIND5_PATH);
    await loadComplete(FIND5_PATH, "cat Cats");
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "cat");
    expect(findCount()).toBe("1 of 2"); // case-insensitive by default
    el(".editor-find-case").click(); // Match case
    await tick();
    expect(findCount()).toBe("1 of 1");
    expect(el(".editor-find-case").getAttribute("aria-pressed")).toBe("true");
    el(".editor-find-regex").click(); // regex mode
    await findType(".editor-find-query", "(");
    expect(el(".editor-find-error").textContent).toContain("Invalid regular expression");
    expect(document.querySelector(".editor-find-count")).toBeNull();
    expect(allText()).toBe("cat Cats"); // the finder cannot touch the buffer
    // Escape from the textarea ALSO closes the strip (widget open, editor
    // focused) WITHOUT collapsing the match selection.
    fieldKey(".editor-find-query", "Escape");
    await tick();
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "Cats");
    key("Escape"); // the TEXTAREA gets it: close the strip, keep the match
    await tick();
    expect(document.querySelector(".editor-find")).toBeNull();
    key("_");
    await tick();
    expect(allText()).toBe("cat _");
  });

  it("strip state is PER SESSION: another tab has no strip, coming back restores it", async () => {
    await openFile(FIND7_PATH);
    await loadComplete(FIND7_PATH, "per session\n");
    key("f", { ctrlKey: true });
    await tick();
    await findType(".editor-find-query", "session");
    expect(findCount()).toBe("1 of 1");
    // A SECOND tab (its own session + view): NO strip, nothing global.
    await openFile(FIND6_PATH);
    await loadComplete(FIND6_PATH, "sibling file\n");
    expect(document.querySelector(".editor-find")).toBeNull();
    // Back to the FIRST file tab (the sticky tree seat owns index 0): the
    // strip is open again, query intact, count re-derived against ITS
    // buffer.
    els("#workbench-tabs [role=tab]")
      .find((b) => b.getAttribute("title") === FIND7_PATH)!
      .click();
    await tick();
    expect(el(".editor-find")).toBeTruthy();
    expect((el(".editor-find-query") as unknown as { value: string }).value).toBe("session");
    expect(findCount()).toBe("1 of 1");
    expect(allText()).toBe("per session");
  });

  // ── TASK K keyboard layer (bindings live in editor.tsx; the pure geometry
  // is pinned in editor-buffer.test.ts / editor-multicaret.test.ts). The
  // chords: Alt+Arrow(L/R) word move, Alt+Shift+same extends, Alt+Backspace
  // and Alt+Delete word delete, Ctrl+Shift+D duplicate line, Ctrl+/ comment
  // toggle, Alt+Shift+Enter select-inside-quotes -- the audited table lives
  // in keys-notes.md. Shift+Home/End ride the ALREADY-SHIPPED smart path.

  const KEYS1_PATH = "/rootA/wkeys1.txt";
  const KEYS2_PATH = "/rootA/wkeys2.txt";
  const KEYS3_PATH = "/rootA/wkeys.ts"; // the COMMENT toggle needs a real lang
  const KEYS4_PATH = "/rootA/wkeys.json"; // ... and an honest no-op twin
  const KEYS5_PATH = "/rootA/wkeys5.txt";
  const KEYS6_PATH = "/rootA/wkeys6.txt";
  const caretPos = (): string => el(".editor-goto-btn").textContent ?? "";

  it("alt+arrows walk words, alt+Shift extends, alt+Backspace deletes the word -- undo to the baseline reads CLEAN", async () => {
    await openFile(KEYS1_PATH);
    await loadComplete(KEYS1_PATH, "alpha beta gamma\n");
    expect(caretPos()).toBe("1:1");
    expect(key("ArrowRight", { altKey: true })).toBe(false); // consumed
    await tick();
    expect(caretPos()).toBe("1:6"); // end of "alpha"
    key("ArrowRight", { altKey: true });
    await tick();
    expect(caretPos()).toBe("1:11"); // the gap is CROSSED (VS Code does not stop in it)
    key("ArrowRight", { altKey: true, shiftKey: true });
    await tick();
    expect(caretPos()).toBe("1:17"); // extends to EOL over "gamma"
    expect(els(".editor-sel").length).toBe(1); // the theme's own selection layer
    expect(document.querySelector(".workbench-dirty")).toBeNull(); // caret moves never dirty
    key("Backspace", { altKey: true }); // the selection goes first (plain-delete doctrine)
    await tick();
    expect(allText()).toBe("alpha beta"); // "gamma" ate (the rendered gap space is inert)
    expect(caretPos()).toBe("1:11"); // the caret lands where the selection began
    key("z", { ctrlKey: true }); // ONE undo lands back on the baseline bytes
    await tick();
    expect(allText()).toBe("alpha beta gamma");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
    // alt+Delete forward from the doc start eats the word, its own step.
    key("Home");
    await tick();
    key("Delete", { altKey: true });
    await tick();
    expect(allText()).toBe(" beta gamma");
    key("z", { ctrlKey: true });
    await tick();
    expect(allText()).toBe("alpha beta gamma");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("Shift+Home / Shift+End select to the line start/end (smart-Home stops ride; already shipped, now pinned)", async () => {
    await openFile(KEYS2_PATH);
    await loadComplete(KEYS2_PATH, "    x = 1\n");
    key("End");
    await tick();
    expect(caretPos()).toBe("1:10");
    key("Home", { shiftKey: true });
    await tick();
    expect(caretPos()).toBe("1:5"); // press 1: first non-whitespace
    expect(els(".editor-sel").length).toBe(1);
    key("Home", { shiftKey: true });
    await tick();
    expect(caretPos()).toBe("1:1"); // press 2: column 0 (full-line select)
    key("End", { shiftKey: true });
    await tick();
    expect(caretPos()).toBe("1:10"); // Shift+End: out to the line end
    expect(document.querySelector(".workbench-dirty")).toBeNull(); // selections never dirty
  });

  it("Ctrl+/ toggles the file lang's line comment (ONE undo, clean); json is an honest no-op", async () => {
    await openFile(KEYS3_PATH); // .ts -> typescript: the "//" family
    await loadComplete(KEYS3_PATH, "foo()\nbar()\n");
    key("ArrowDown"); // caret lands on line 2 -> that line is the block
    await tick();
    expect(key("/", { ctrlKey: true })).toBe(false); // consumed even where the browser has a default
    await tick();
    expect(allText()).toBe("foo()\n// bar()"); // the token rides AFTER the indent, one space
    expect(el(".workbench-dirty")).toBeTruthy();
    key("z", { ctrlKey: true }); // ONE step reverts the whole toggle
    await tick();
    expect(allText()).toBe("foo()\nbar()");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
    // json has NO line comment: the honest no-op (no invented block comment).
    await openFile(KEYS4_PATH);
    await loadComplete(KEYS4_PATH, '{"a": 1}\n');
    key("/", { ctrlKey: true });
    await tick();
    expect(allText()).toBe('{"a": 1}');
    expect(document.querySelector(".workbench-dirty")).toBeNull();
  });

  it("Ctrl+Shift+D duplicates the caret's line onto the copy; Alt+Shift+Down still ADDS carets (audited coexistence)", async () => {
    await openFile(KEYS5_PATH);
    await loadComplete(KEYS5_PATH, "one\ntwo\n");
    key("ArrowDown");
    await tick();
    key("d", { ctrlKey: true, shiftKey: true });
    await tick();
    expect(allText()).toBe("one\ntwo\ntwo");
    expect(caretPos()).toBe("3:1"); // the caret rides the COPY
    expect(el(".workbench-dirty")).toBeTruthy();
    key("z", { ctrlKey: true }); // ONE undo reverts the copy
    await tick();
    expect(allText()).toBe("one\ntwo");
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    // The chord that already lived here keeps its meaning: add-caret-below.
    key("ArrowUp", { altKey: true, shiftKey: true });
    await tick();
    key("!");
    await tick();
    expect(allText()).toBe("!one\n!two");
  });

  it("alt+Shift+Enter selects inside the quotes (escape-aware); typing replaces; unpaired is a no-op", async () => {
    await openFile(KEYS6_PATH);
    await loadComplete(KEYS6_PATH, 'say "hello \\"big\\" there"\nnot paired here\n');
    el(".editor-goto-btn").click();
    await tick();
    await gotoType("1:12"); // mid-string, past the first escaped quote
    key("Enter", { altKey: true, shiftKey: true });
    await tick();
    expect(els(".editor-sel").length).toBe(1); // the CONTENT of the pair (quotes excluded)
    key("Q"); // the selection eats the keystroke: the pair content is replaced
    await tick();
    expect(allText()).toBe('say "Q"\nnot paired here');
    // Line 2 holds no closed pair: an honest no-op -- the next keystroke
    // INSERTS (a live selection would have replaced instead).
    key("ArrowDown");
    await tick();
    key("Enter", { altKey: true, shiftKey: true });
    await tick();
    key("!");
    await tick();
    expect(allText()).toBe('say "Q"\nnot pa!ired here');
  });

  // ── HOT EXIT (real app wiring; the store units: editor-stash.test.ts) ────
  // The stash store is app.tsx's module singleton: its per-tab instance id
  // is identity, not a record, so the FIRST dirty cycle here discovers the
  // live record key by landing a real write, and every scenario below derives
  // from what the store itself wrote (never a guessed key).

  const STASH_PATH = "/rootA/wstash.txt";
  const STASH2_PATH = "/rootA/wstash2.txt";
  const STASH3_PATH = "/rootA/wstash3.txt";
  const STASH4_PATH = "/rootA/wstash4.txt";
  const STASH5_PATH = "/rootA/wstash5.txt";
  const stashSession = new Map<string, string>();
  let stashKey = ""; // "hotdog.editorStash.<tab id>" after the first write lands
  beforeAll(() => {
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => stashSession.get(k) ?? null,
      setItem: (k: string, v: string) => void stashSession.set(k, String(v)),
      removeItem: (k: string) => void stashSession.delete(k),
    };
  });
  afterAll(() => {
    delete (window as unknown as Record<string, unknown>).sessionStorage;
  });
  type StashEntries = Record<string, { text: string; baseMtimeMs: number; stashedAt: number }>;
  const stashRecord = (): StashEntries =>
    JSON.parse(stashKey === "" ? "{}" : stashSession.get(stashKey) ?? "{}") as StashEntries;
  /** Simulate what the PREVIOUS page's leave-flush left behind. */
  const plantStash = (rec: StashEntries): void => {
    stashSession.set(stashKey, JSON.stringify(rec));
  };
  /** One dirty cycle through the leave flush (pinning the debounce: nothing
   *  lands while the window is young) to discover the store's live key. */
  async function discoverStashKey(): Promise<void> {
    if (stashKey !== "") return;
    await openFile(STASH_PATH);
    await loadComplete(STASH_PATH, "disk one\n");
    key("x");
    await tick();
    // Nothing that is a stash RECORD reaches storage mid-debounce (the
    // per-tab instance id is identity, not a record), and the leave flush
    // lands ONE write of the final text through the joinContent serialization.
    expect([...stashSession.keys()].filter((k) => k.startsWith(STASH_KEY_PREFIX) && k !== STASH_TAB_ID_KEY)).toEqual([]);
    expect(fireEditorLeave()).toBe(true); // dirty: the courtesy veto still fires
    const keys = [...stashSession.keys()].filter((k) => k.startsWith(STASH_KEY_PREFIX) && k !== STASH_TAB_ID_KEY);
    expect(keys).toHaveLength(1);
    stashKey = keys[0]!;
    expect(stashRecord()[STASH_PATH]?.text).toBe("xdisk one\n");
  }

  it("hot exit: save success clears the record; re-dirtying re-stashes on the NEW base; closing kills it", async () => {
    await discoverStashKey();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; path: string; content: string; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.content).toBe("xdisk one\n");
    ws.fireMessage({ type: "fileOpResult", requestId: save.requestId, path: STASH_PATH, mtimeMs: 2000 });
    await tick();
    // The clean session took the record with it (no stale stash survives a
    // save -- the next reload opens plain disk text).
    expect(stashRecord()[STASH_PATH]).toBeUndefined();
    // Dirty again: the leave-flush re-stashes against the save's new base
    // (the caret sits after "x", so "!" lands mid-word -- the exact bytes
    // are the point, not the shape).
    key("!");
    await tick();
    expect(fireEditorLeave()).toBe(true);
    const re = stashRecord()[STASH_PATH];
    expect(re?.text).toBe("x!disk one\n");
    expect(re?.baseMtimeMs).toBe(2000);
    expect(typeof re?.stashedAt).toBe("number");
    // Closing the tab (discard confirmed, as a user would) drops the record:
    // a closed buffer's "restore" must not resurrect work already discarded.
    els(".workbench-tab-close")[0]!.click();
    await tick();
    expect(stashRecord()[STASH_PATH]).toBeUndefined();
  });

  /** The dirty dot of ONE tab (the strip keeps dots for every open tab). */
  const tabDirty = (label: string): Element | null =>
    els("#workbench-tabs [role=tab]")
      .find((t) => (t.textContent ?? "").includes(label))
      ?.querySelector(".workbench-dirty") ?? null;

  it("hot exit: a same-mtime record restores dirty with an honest note; another tab's record is invisible", async () => {
    await discoverStashKey();
    plantStash({ [STASH2_PATH]: { text: "preserved work\n", baseMtimeMs: 1000, stashedAt: 111 } });
    // The same path under ANOTHER browser tab's key must stay invisible.
    stashSession.set(
      STASH_KEY_PREFIX + "other-tab",
      JSON.stringify({ [STASH3_PATH]: { text: "not yours\n", baseMtimeMs: 1000, stashedAt: 111 } }),
    );
    await openFile(STASH2_PATH);
    await loadComplete(STASH2_PATH, "disk bytes\n", 1000);
    // The DISK read happened (the pipeline ran), the stash overlaid it:
    // preserved bytes, dirty derived against the disk baseline, note shown.
    expect(allText()).toBe("preserved work");
    expect(tabDirty("wstash2.txt")).toBeTruthy();
    expect(el(".file-view-status").textContent).toContain("edited");
    expect(el("#copy-toast").textContent).toContain("restored unsaved edits");
    // Same path, another tab's stash: the plain clean disk read.
    await openFile(STASH3_PATH);
    await loadComplete(STASH3_PATH, "clean disk\n", 1000);
    expect(allText()).toBe("clean disk");
    expect(tabDirty("wstash3.txt")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
    // Restored buffers keep their stash honest: the leave-flush re-lands the
    // same text on the same base (a reload cycle stays stable).
    expect(fireEditorLeave()).toBe(true);
    const re = stashRecord()[STASH2_PATH];
    expect(re?.text).toBe("preserved work\n");
    expect(re?.baseMtimeMs).toBe(1000);
  });

  it("hot exit: mtime drift offers the pair -- Cancel keeps disk clean, OK opens preserved on the OLD base", async () => {
    await discoverStashKey();
    // Cancel's door: disk stays clean and the offer is CONSUMED (a stale
    // re-offer on every reload is the bug this pin kills).
    plantStash({ [STASH4_PATH]: { text: "preserved work\n", baseMtimeMs: 999, stashedAt: 111 } });
    app.confirmSeen.length = 0;
    app.confirmAnswer = false;
    await openFile(STASH4_PATH);
    await loadComplete(STASH4_PATH, "agent bytes\n", 1000);
    expect(allText()).toBe("agent bytes"); // never auto-overlaid
    expect(document.querySelector(".workbench-dirty")).toBeNull();
    expect(el(".file-view-status").textContent).toContain("saved");
    expect(app.confirmSeen.some((m) => m.includes("preserved") && m.includes("changed on disk"))).toBe(true);
    expect(stashRecord()[STASH4_PATH]).toBeUndefined();
    // OK's door: the preserved text opens dirty ON THE STASH'S OLD BASE, so
    // its first save rides the normal conflict refusal (base != disk mtime).
    plantStash({ [STASH5_PATH]: { text: "preserved work\n", baseMtimeMs: 999, stashedAt: 111 } });
    app.confirmAnswer = true;
    await openFile(STASH5_PATH);
    await loadComplete(STASH5_PATH, "agent bytes\n", 1000);
    expect(allText()).toBe("preserved work");
    expect(document.querySelector(".workbench-dirty")).toBeTruthy();
    key("s", { ctrlKey: true });
    await tick();
    const save = sent<{ requestId: number; baseMtimeMs: number }>("saveFile").pop()!;
    expect(save.baseMtimeMs).toBe(999); // the refusal is the save gate's existing job
  });

  it("hot exit: a quota-full write marks the foot bar ONCE and blocks nothing", async () => {
    await discoverStashKey();
    await openFile("/rootA/wstashq.txt");
    await loadComplete("/rootA/wstashq.txt", "keep typing\n");
    const realSet = stashSession.set.bind(stashSession);
    stashSession.set = (() => {
      throw new Error("QuotaExceeded: the tab is full");
    }) as typeof stashSession.set;
    try {
      key("q");
      await tick();
      fireEditorLeave(); // the flush hits the wall...
      await tick();
      expect(el("#copy-toast").textContent).toContain("Storage full");
      expect(el(".file-view-status").textContent).toContain("stash off");
      // ...and NOTHING else notices: editing continues.
      key("!");
      await tick();
      expect(allText()).toBe("q!keep typing");
      expect(el(".file-view-status").textContent).toContain("stash off");
    } finally {
      stashSession.set = realSet;
    }
  });

  // ── tab-switch scroll + press focus (the jarring-jump fix) ──────────────
  const SCROLLA_PATH = "/rootA/wscrolla.txt";
  const SCROLLB_PATH = "/rootA/wscrollb.txt";
  const PRESS_PATH = "/rootA/wpress.txt";

  it("switching tabs back re-plants the fresh viewport on the retained scroll", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
    await openFile(SCROLLA_PATH);
    await loadComplete(SCROLLA_PATH, many);
    const viewport = el(".editor-viewport") as unknown as HTMLElement & { clientHeight: number; scrollTop: number };
    viewport.clientHeight = 400;
    viewport.scrollTop = 400;
    viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
    await tick();
    expect(els(".editor-line")[0]!.getAttribute("data-line")).toBe("15");

    await openFile(SCROLLB_PATH);
    await loadComplete(SCROLLB_PATH, "solo\n");
    expect(el(".editor").getAttribute("data-path")).toBe(SCROLLB_PATH);

    // Back to A: the fresh node carries the retained offset. (The tab id
    // carries slashes, which dom-helper's id selectors cannot compile.)
    const tabA = els("#workbench-tabs [role=tab]").find((t) => t.getAttribute("id") === `wtab-${SCROLLA_PATH}`)!;
    tabA.click();
    await tick();
    expect(el(".editor").getAttribute("data-path")).toBe(SCROLLA_PATH);
    const vp2 = el(".editor-viewport") as unknown as HTMLElement & { scrollTop: number };
    expect(vp2.scrollTop).toBe(400);
    expect(els(".editor-line")[0]!.getAttribute("data-line")).toBe("15");
  });

  it("a press focuses the capture textarea WITHOUT scrolling the viewport (preventScroll)", async () => {
    await openFile(PRESS_PATH);
    await loadComplete(PRESS_PATH, "one\ntwo\nthree\n");
    const ta = el(".editor-input") as unknown as HTMLElement & { focus: (o?: unknown) => void };
    const seen: unknown[] = [];
    const realFocus = ta.focus.bind(ta);
    ta.focus = (o?: unknown): void => {
      seen.push(o);
      realFocus();
    };
    // Row press.
    const row = els(".editor-line")[1]!;
    row.dispatchEvent({ type: "mousedown", currentTarget: row, clientX: 0, clientY: 20 } as unknown as Event);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    await tick();
    // Background press (the empty-area handler on the viewport itself).
    const viewport = el(".editor-viewport");
    viewport.dispatchEvent({ type: "mousedown", currentTarget: viewport } as unknown as Event);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    await tick();
    expect(seen.length).toBe(2);
    for (const opts of seen) {
      expect((opts as { preventScroll?: boolean }).preventScroll).toBe(true);
    }
    // Focus still lands where it must: the capture textarea.
    expect(document.activeElement).toBe(ta as unknown as Element);
  });
});

