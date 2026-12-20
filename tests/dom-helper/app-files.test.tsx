/// <reference lib="dom" />
// Workbench file tree, preview tabs, file/session links and file ops.
//
// Boots its own app through ./app-harness.ts (the harness header carries the
// seed and the isolated-process rule).

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  WORKBENCH_TABS_KEY,
  seedWorkbenchStoreFromStorage,
  workbenchStore,
} from "@extensions/webui/ui/files/workbench.tsx";
import { bufferFromContent } from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { editorSessionsAtom, READ_STALL_MS } from "@extensions/webui/ui/files/files.ts";
import {
  SID,
  app,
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
  sessionRow,
  sleep,
  store,
  tick,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

// ── Workbench file tree + viewer (real app wiring) ──────────────────────────
// The zero-tabs button docks the tree tab and requests the roots; replies
// correlate by requestId (stale drop); a file click opens a "file" tab
// (id = path, reopened ONCE) and reads it; server rejections render verbatim;
// the row context menu is Copy path (the quote-to-composer item is deferred:
// no composer-insert seam). Leaves the app exactly as found: no tabs, pane
// collapsed.

describe("workbench file tree (real app wiring)", () => {
  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };
  const closeTabs = async (): Promise<void> => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
  };
  const tabLabels = (): string[] => els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title") ?? "");

  afterEach(async () => {
    await closeTabs();
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  });

  it("entry button -> roots request -> expand -> file click -> tab + read; reopening the path reuses the tab", async () => {
    await attach();
    await openPane();
    await closeTabs();
    clearSent();
    el("#wtab-files").click();
    await tick();
    expect(tabLabels()).toEqual(["Files"]);
    expect(el(".file-tree")).toBeTruthy();
    expect(el(".file-tree").textContent).toContain("Listing workspace");
    const rootsReq = sent<{ requestId: number; path?: unknown }>("listDir").pop()!;
    expect("path" in rootsReq).toBe(false);

    ws.fireMessage({
      type: "listDirResult",
      requestId: rootsReq.requestId,
      roots: [{ name: "rootA", path: "/rootA" }],
    });
    await tick();
    expect(el(".ft-root .ft-name").textContent).toBe("rootA");

    clearSent();
    el(".ft-root .ft-row-btn").click();
    await tick();
    const expReq = sent<{ requestId: number; path: string }>("listDir").pop()!;
    expect(expReq.path).toBe("/rootA");
    // A stale reply for the ROOTS id cannot overwrite the dir slot.
    ws.fireMessage({ type: "listDirResult", requestId: rootsReq.requestId - 1, entries: [] });
    await tick();
    expect(el(".ft-loading")).toBeTruthy(); // still listing

    ws.fireMessage({
      type: "listDirResult",
      requestId: expReq.requestId,
      path: "/rootA",
      entries: [
        { name: "src", path: "/rootA/src", isDir: true },
        { name: "run.sh", path: "/rootA/run.sh", isDir: false, size: 9 },
      ],
    });
    await tick();
    expect(els(".ft-file").length).toBe(1);

    clearSent();
    el(".ft-file .ft-row-btn").click();
    await tick();
    expect(tabLabels()).toEqual(["Files", "/rootA/run.sh"]);
    const readReq = sent<{ requestId: number; path: string; offset: number }>("readFile").pop()!;
    expect(readReq.path).toBe("/rootA/run.sh");
    expect(readReq.offset).toBe(0);
    ws.fireMessage({
      type: "readFileResult",
      requestId: readReq.requestId,
      path: "/rootA/run.sh",
      offset: 0,
      content: "echo hi\nls\n",
    });
    await tick();
    // editor-core: a complete within-cap read now opens EDITABLE. The
    // line-addressing seam SURVIVES the swap into the editor's own layer
    // (data-line stays 1-based there), and the same tokenizer paints it.
    expect(els(".editor-line").map((r) => r.getAttribute("data-line"))).toEqual(["1", "2"]);
    expect(el(".editor-input")).toBeTruthy(); // the hidden capture owns focus/IME
    expect(el(".tk-command")!.textContent).toBe("echo");

    // Back to the tree, click the same file again: ONE tab (id = path), no
    // second read (openFileView reuses the cached entry).
    clearSent();
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
    el('.ft-file .ft-row-btn').click();
    await tick();
    expect(tabLabels()).toEqual(["Files", "/rootA/run.sh"]);
    expect(sent("readFile")).toHaveLength(0);
  });

  it("server rejections render VERBATIM (tree row + viewer) and the row menu copies the path", async () => {
    await attach();
    await openPane();
    await closeTabs();
    clearSent();
    el("#wtab-files").click();
    await tick();
    // The tree atom may carry expanded dirs from an earlier test (open then
    // re-requests the roots AND them): address requests by shape, not count.
    const reqs = sent<{ requestId: number; path?: string }>("listDir");
    const rootsReq = reqs.find((r) => r.path === undefined)!;
    ws.fireMessage({ type: "listDirResult", requestId: rootsReq.requestId, roots: [{ name: "rootA", path: "/rootA" }] });
    await tick();
    expect(el(".ft-root .ft-name").textContent).toBe("rootA");
    let expReq = reqs.find((r) => r.path === "/rootA");
    if (!expReq) {
      // Fresh state: expand by click, which mints the dir request.
      clearSent();
      el(".ft-root .ft-row-btn").click();
      await tick();
      expReq = sent<{ requestId: number; path: string }>("listDir").pop()!;
    }
    ws.fireMessage({
      type: "listDirResult",
      requestId: expReq.requestId,
      error: "Symlink escape rejected: link-etc",
    });
    await tick();
    expect(el(".ft-error").textContent).toBe("Symlink escape rejected: link-etc");

    // Right-click the root row: the app's root-menu grammar (ContextMenu
    // idiom). Roots create and copy; they never rename/delete/download.
    const rowBtn = el(".ft-root .ft-row-btn");
    rowBtn.dispatchEvent({ type: "contextmenu", currentTarget: rowBtn, clientX: 50, clientY: 50 } as unknown as Event);
    await tick();
    const items = els(".context-menu-item").map((i) => i.textContent);
    expect(items).toEqual(["New file", "New folder", "Upload File", "Copy path"]);
    const copied: string[] = [];
    document.execCommand = (): boolean => {
      const ta = document.querySelector("textarea[readonly]") as unknown as { value: string } | null;
      if (ta) copied.push(ta.value);
      return true;
    };
    els(".context-menu-item")[3]!.click();
    await tick();
    expect(copied).toEqual(["/rootA"]);
    expect(el("#copy-toast").textContent).toBe("Path copied");
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  it("a viewer error rides verbatim; pager re-requests with the loaded offset", async () => {
    await attach();
    await openPane();
    await closeTabs();
    clearSent();
    workbenchStore.open({ id: "/rootA/big.txt", kind: "file", label: "big.txt", dirty: false });
    await tick();
    // The tab landed with no view (a producer bypass); clicking the tab is
    // the recovery path -- activate ensures the first page is requested.
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number; path: string; offset: number }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/big.txt");
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "/rootA/big.txt",
      content: "l1\nl2\n",
      truncated: true,
    });
    await tick();
    expect(els(".file-line").length).toBe(2);
    // editor-core: a truncated within-cap read is AUTO-PAGED to full by the
    // editability seam -- and the frame it mints carries the SAME loaded
    // offset the manual pager sent (the pager's offset grammar is pinned
    // here through its automatic caller; the manual "Load more" button
    // stays the viewer's own affordance, pinned in file-view.test.tsx).
    const more = sent<{ requestId: number; offset: number }>("readFile").pop()!;
    expect(more.offset).toBe(2);
    ws.fireMessage({
      type: "readFileResult",
      requestId: more.requestId,
      path: "/rootA/big.txt",
      error: "binary file (9 bytes) -- not displayed",
    });
    await tick();
    // Loaded lines stay; the honest pager text rides; pager is gone.
    expect(els(".file-line").length).toBe(2);
    expect(el(".file-view-error").textContent).toBe("binary file (9 bytes) -- not displayed");
    expect(document.querySelector(".file-view-more")).toBeNull();
  });

  it("the foot bar names the syntax type: the override repaints, Auto gives the guess back", async () => {
    await attach();
    await openPane();
    await closeTabs();
    clearSent();
    // A path NO earlier test has read: an already-viewed path must NOT
    // re-request on activation (the reopen-must-not-wipe doctrine).
    workbenchStore.open({ id: "/rootA/paint.sh", kind: "file", label: "paint.sh", dirty: false });
    await tick();
    // Activation is the read's owner (the store-open is a producer bypass).
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "/rootA/paint.sh",
      content: "echo one\ncd /tmp\n",
      truncated: true,
    });
    await tick();
    // editor-core: the truncated page keeps the VIEWER mounted (editability
    // is undecided until the read is full), and the seam auto-pages to
    // finish -- answer its frame with the honest over-cap-line refusal so
    // this path provably stays read-only, foot bar and paint override
    // included. (Complete within-cap files open editable; the override
    // rides the editor's paint too -- pinned in the editor-core section.)
    const page2 = sent<{ requestId: number; offset: number }>("readFile").pop()!;
    expect(page2.offset).toBe(2);
    ws.fireMessage({
      type: "readFileResult",
      requestId: page2.requestId,
      path: "/rootA/paint.sh",
      error: "line 3 is longer than the 262144-char read cap",
    });
    await tick();
    // The auto-guess paints (shell tokens) and the trigger shows the AUTO
    // entry -- the selection IS the absence of an override.
    expect(el(".file-line .tk-command").textContent).toBe("echo");
    const pickLang = async (label: string): Promise<void> => {
      el("#file-view-lang-select").click();
      await tick();
      const opt = els("#file-view-lang-select-list [role=option]").find((o) => o.textContent === label)!;
      opt.dispatchEvent(new Event("mousedown", { bubbles: true }));
    };
    expect(el("#file-view-lang-select").textContent).toContain("Auto (Shell)");
    // Forced plain: the runs vanish and the override wears the accent.
    await pickLang("Plain text");
    await tick();
    expect(document.querySelector(".file-line .tk-command")).toBeNull();
    expect(el("#file-view-lang-select").textContent).toBe("Plain text");
    expect(el(".file-view-lang").classList.contains("is-overridden")).toBe(true);
    // A different language: chosen, painted-with, still flagged.
    await pickLang("Go");
    await tick();
    expect(el("#file-view-lang-select").textContent).toBe("Go");
    expect(el(".file-view-lang").classList.contains("is-overridden")).toBe(true);
    // Auto back: the tokens return and the flag drops.
    await pickLang("Auto (Shell)");
    await tick();
    expect(el(".file-line .tk-command").textContent).toBe("echo");
    expect(el(".file-view-lang").classList.contains("is-overridden")).toBe(false);
  });

  it("the tree follows the active file tab: ancestors expand lazily, the row marks, tab changes move it", async () => {
    await attach();
    await openPane();
    await closeTabs();
    clearSent();
    el("#wtab-files").click();
    await tick();
    // Shape-addressed replies (the shared atom may carry expansions + stale
    // slots from the sections above): roots, and per-dir listings with src
    // COLLAPSED inside /rootA.
    const replyTree = (): void => {
      for (const r of sent<{ requestId: number; path?: string }>("listDir")) {
        ws.fireMessage(
          r.path === undefined
            ? { type: "listDirResult", requestId: r.requestId, roots: [{ name: "rootA", path: "/rootA" }] }
            : r.path === "/rootA"
              ? {
                  type: "listDirResult",
                  requestId: r.requestId,
                  path: "/rootA",
                  entries: [
                    { name: "src", path: "/rootA/src", isDir: true },
                    { name: "run.sh", path: "/rootA/run.sh", isDir: false, size: 9 },
                  ],
                }
              : r.path === "/rootA/src"
                ? {
                    type: "listDirResult",
                    requestId: r.requestId,
                    path: "/rootA/src",
                    entries: [{ name: "deep.txt", path: "/rootA/src/deep.txt", isDir: false, size: 2 }],
                  }
                : { type: "listDirResult", requestId: r.requestId, path: r.path, entries: [] },
        );
      }
    };
    replyTree();
    await tick();
    const rowByPath = (p: string): HTMLElement | undefined =>
      els(".ft-row").find((r) => r.getAttribute("data-path") === p);
    expect(rowByPath("/rootA/run.sh")).toBeTruthy();
    expect(rowByPath("/rootA/src/deep.txt")).toBeUndefined(); // src not expanded yet
    // The file-tab activation the user cannot click (producer bypass): the
    // tree must reveal it. /rootA is cached-ok -> NO re-request; only the
    // never-listed src mints exactly one listDir. The tree itself is not on
    // screen while the file tab holds the seat -- the reveal is state, the
    // DOM lands when the tree tab opens.
    clearSent();
    workbenchStore.open({ id: "/rootA/src/deep.txt", kind: "file", label: "deep.txt", dirty: false });
    await tick();
    const revealed = sent<{ requestId: number; path?: string }>("listDir");
    expect(revealed.map((r) => r.path)).toEqual(["/rootA/src"]);
    replyTree();
    await tick();
    // Open the Files tab: the row renders, marked, and the scroll attempt
    // rides the activation (the dom-helper records scrollIntoView -- there
    // is no layout to move).
    els("#workbench-tabs [role=tab]")[0]!.click(); // the tree seat
    await tick();
    const deep = rowByPath("/rootA/src/deep.txt");
    expect(deep).toBeTruthy();
    expect(deep!.getAttribute("class")).toContain("ft-active-file");
    expect(deep!.getAttribute("aria-current")).toBe("location");
    expect(((deep as unknown as { scrollIntoViewCalls: unknown[] }).scrollIntoViewCalls ?? []).length).toBeGreaterThan(0);
    // Switching to a file under an ALREADY-LISTED dir: zero frames.
    clearSent();
    workbenchStore.open({ id: "/rootA/run.sh", kind: "file", label: "run.sh", dirty: false });
    await tick();
    expect(sent("listDir")).toHaveLength(0);
    // Back to the tree: the mark MOVED from deep.txt to the active run.sh.
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
    expect(els(".ft-active-file").map((r) => r.getAttribute("data-path"))).toEqual(["/rootA/run.sh"]);
    // Suite hygiene: collapse src again (the row-menu fixture below replies
    // DIR_FIXTURE, src inside src, to every path), and close the tabs in an
    // order that never activates deep.txt -- an activation mid-close would
    // re-expand src through this feature itself and poison the next
    // section's fixture.
    (rowByPath("/rootA/src")!.querySelector(".ft-row-btn") as HTMLElement).click();
    await tick();
    for (const id of ["/rootA/run.sh", "/rootA/src/deep.txt", "files"]) workbenchStore.close(id);
    await tick();
  });
});

// ── Workbench preview tabs (real app wiring) ────────────────────────────────
// Harness truths: (1) the unpinned dock's tree IS the Files tab's body, so
// every interaction hops back through the Files seat (the idiom of the suite
// above); (2) a dblclick dispatched on a row mounted when the gesture started
// IS the real gesture -- what the tree-pinned shape delivers; (3) each test
// uses its OWN paths: the view cache survives tab closes, so a reused path
// would answer from an earlier test's state.

describe("workbench preview tabs (real app wiring)", () => {
  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };
  const tabTitles = (): string[] => els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title") ?? "");
  const previewWrappers = (): HTMLElement[] => els("#workbench-tabs .workbench-tab.preview");
  /** Back to the Files seat: the tree remounts and its rows are live again. */
  const backToTree = async (): Promise<void> => {
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
  };
  const rowBtn = (p: string): HTMLElement => el(`.ft-row[data-path="${p}"] .ft-row-btn`);
  const clickRow = async (p: string): Promise<void> => {
    rowBtn(p).click();
    await tick();
  };
  /** The real double-click: a click, then the dblclick the browser delivers
   *  after the pair. The row is captured while mounted; the click's body
   *  switch detaches it -- what a real second click does unpinned. */
  const dblClickRow = async (p: string): Promise<void> => {
    const btn = rowBtn(p);
    btn.click();
    await tick();
    btn.dispatchEvent({ type: "dblclick", currentTarget: btn } as unknown as Event);
    await tick();
  };

  async function openTreeWithFiles(files: { name: string; path: string }[]): Promise<void> {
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
          : { type: "listDirResult", requestId: r.requestId, path: r.path, entries: files.map((f) => ({ ...f, isDir: false, size: 3 })) },
      );
    }
    await tick();
    if (els(".ft-file").length === 0) {
      // The suite's expansion memory may have left rootA collapsed: expand
      // it and answer the dir request it mints.
      clearSent();
      el(".ft-root .ft-row-btn").click();
      await tick();
      for (const r of sent<{ requestId: number; path: string }>("listDir")) {
        ws.fireMessage({ type: "listDirResult", requestId: r.requestId, path: r.path, entries: files.map((f) => ({ ...f, isDir: false, size: 3 })) });
      }
      await tick();
    }
    expect(els(".ft-file")).toHaveLength(files.length);
  }

  afterEach(async () => {
    app.confirmAnswer = true; // a dirty preview dies through the close gate honestly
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

  it("tree click opens the PREVIEW (italic state) and reads; the row double-click promotes in place with ZERO new frames", async () => {
    const A = "/rootA/prev1.txt";
    await openTreeWithFiles([{ name: "prev1.txt", path: A }]);
    await clickRow(A);
    expect(tabTitles()).toEqual(["Files", "/rootA/prev1.txt"]);
    expect(previewWrappers()).toHaveLength(1); // the italic state is on the wrapper
    expect(previewWrappers()[0]!.querySelector(`[id="wtab-${A}"]`)).toBeTruthy();
    const read = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(read.path).toBe(A);

    await backToTree();
    clearSent();
    await dblClickRow(A); // the clicks re-activate the open preview; the dblclick flips
    expect(previewWrappers()).toHaveLength(0);
    expect(tabTitles()).toEqual(["Files", "/rootA/prev1.txt"]); // same seat, same identity
    expect(sent("readFile")).toHaveLength(0); // promotion re-requests nothing
    expect(workbenchStore.get().tabs.find((t) => t.id === A)?.preview).toBe(false);
  });

  it("OWNER sequence 1: click A, click A promotes it, click B -- A stays permanent, B previews", async () => {
    const A = "/rootA/prev2a.txt";
    const B = "/rootA/prev2b.txt";
    await openTreeWithFiles([{ name: "prev2a.txt", path: A }, { name: "prev2b.txt", path: B }]);
    await clickRow(A);
    expect(previewWrappers()).toHaveLength(1);
    await backToTree();
    await clickRow(A); // the second click: promote in place
    expect(previewWrappers()).toHaveLength(0);
    expect(workbenchStore.get().tabs.find((t) => t.id === A)?.preview).toBe(false);
    await backToTree();
    await clickRow(B);
    expect(tabTitles()).toEqual(["Files", "/rootA/prev2a.txt", "/rootA/prev2b.txt"]);
    expect(previewWrappers()).toHaveLength(1);
    expect(previewWrappers()[0]!.querySelector(`[id="wtab-${B}"]`)).toBeTruthy();
    // A is untouched: still open, still permanent, still beside the preview.
    expect(tabTitles()).toContain("/rootA/prev2a.txt");
  });

  it("OWNER sequence 2: click A, click B without promoting -- A is GONE, only B previews", async () => {
    const A = "/rootA/prev3a.txt";
    const B = "/rootA/prev3b.txt";
    await openTreeWithFiles([{ name: "prev3a.txt", path: A }, { name: "prev3b.txt", path: B }]);
    await clickRow(A);
    await backToTree();
    await clickRow(B);
    expect(tabTitles()).toEqual(["Files", "/rootA/prev3b.txt"]);
    expect(previewWrappers()).toHaveLength(1);
    expect(previewWrappers()[0]!.querySelector(`[id="wtab-${B}"]`)).toBeTruthy();
    expect(workbenchStore.get().tabs.some((t) => t.id === A)).toBe(false);
  });

  it("typing promotes the preview; the caret and the undo stack survive the flip", async () => {
    const A = "/rootA/prev4.txt";
    await openTreeWithFiles([{ name: "prev4.txt", path: A }]);
    await clickRow(A);
    const read = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(read.path).toBe(A);
    ws.fireMessage({ type: "readFileResult", requestId: read.requestId, path: A, offset: 0, content: "ab\n", mtimeMs: 1000 });
    await tick();
    expect(previewWrappers()).toHaveLength(1);
    expect(el(".editor")).toBeTruthy(); // the preview is a FULL editor, not a lesser body

    // Type: the buffer edit commits, the tab promotes on the way through
    // setSession (the existing dirty signal, not a second invention).
    key(el(".editor-input"), "End");
    await tick();
    key(el(".editor-input"), "c");
    await tick();
    expect((el(".editor-code").textContent ?? "").replace(/\u00a0/g, "")).toBe("abc");
    expect(previewWrappers()).toHaveLength(0); // promoted by the edit itself
    expect(el(".workbench-dirty")).toBeTruthy();
    expect(tabTitles()).toEqual(["Files", "/rootA/prev4.txt"]); // same seat throughout

    // The undo stack rode the flip: Ctrl+Z replays the typing step.
    key(el(".editor-input"), "z", { ctrlKey: true });
    await tick();
    expect((el(".editor-code").textContent ?? "").replace(/\u00a0/g, "")).toBe("ab");
  });

  it("a preview never persists: the record holds only the committed tabs", async () => {
    const A = "/rootA/prev5.txt";
    const session = new Map<string, string>();
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, String(v)),
      removeItem: (k: string) => void session.delete(k),
    };
    try {
      await openTreeWithFiles([{ name: "prev5.txt", path: A }]);
      await clickRow(A); // the ACTIVE tab is now an uncommitted preview
      const record = JSON.parse(session.get(WORKBENCH_TABS_KEY)!) as { tabs: { id: string }[]; activeId: string | null };
      expect(record.tabs.map((t) => t.id)).toEqual(["files"]);
      // The preview owned the seat: the record falls back to a committed tab.
      expect(record.activeId).toBe("files");
    } finally {
      delete (window as unknown as Record<string, unknown>).sessionStorage;
    }
  });

  it("markdown rows: the FIRST click opens the text preview tab, the SECOND promotes it", async () => {
    const MD = "/rootA/mdclick1.md";
    await openTreeWithFiles([{ name: "mdclick1.md", path: MD }]);
    await clickRow(MD);
    // No markdown special case in the click path: the preview is the plain
    // text tab (kind "file"), never an md: rendered tab.
    const tab = workbenchStore.get().tabs.find((t) => t.id === MD);
    expect(tab?.kind).toBe("file");
    expect(tab?.preview).toBe(true);
    expect(workbenchStore.get().tabs.some((t) => t.id.startsWith("md:"))).toBe(false);
    await backToTree();
    await clickRow(MD); // the second click: promote in place
    const promoted = workbenchStore.get().tabs.find((t) => t.id === MD);
    expect(promoted?.preview).toBe(false); // the preview flag is gone
  });

  it("a non-markdown row keeps opening the text preview tab", async () => {
    const TS = "/rootA/mdclick2.ts";
    await openTreeWithFiles([{ name: "mdclick2.ts", path: TS }]);
    await clickRow(TS);
    const tab = workbenchStore.get().tabs.find((t) => t.id === TS);
    expect(tab?.kind).toBe("file");
    expect(tab?.preview).toBe(true);
    expect(workbenchStore.get().tabs.some((t) => t.id.startsWith("md:"))).toBe(false);
  });

  it("clicking a second .md row while the first preview is open closes the first and previews the second", async () => {
    const A = "/rootA/mdclick3a.md";
    const B = "/rootA/mdclick3b.md";
    await openTreeWithFiles([{ name: "mdclick3a.md", path: A }, { name: "mdclick3b.md", path: B }]);
    await clickRow(A);
    await backToTree();
    await clickRow(B);
    // The one-preview rule closed A's preview (never promoted it), and B
    // is the open preview in its OWN text seat.
    expect(workbenchStore.get().tabs.some((t) => t.id === A)).toBe(false);
    const b = workbenchStore.get().tabs.find((t) => t.id === B);
    expect(b?.preview).toBe(true);
    expect(workbenchStore.get().activeId).toBe(B);
  });

  it("the hover eye and the row context menu still open md: rendered tabs", async () => {
    const MD = "/rootA/mdclick4.md";
    await openTreeWithFiles([{ name: "mdclick4.md", path: MD }]);
    el(`.ft-row[data-path="${MD}"] .ft-preview-eye`).click();
    await tick();
    const eyeTab = workbenchStore.get().tabs.find((t) => t.id === `md:${MD}`);
    expect(eyeTab?.kind).toBe("mdpreview");
    workbenchStore.close(`md:${MD}`);
    await tick();
    rowBtn(MD).dispatchEvent({ type: "contextmenu", currentTarget: rowBtn(MD), clientX: 40, clientY: 40 } as unknown as Event);
    await tick();
    els(".context-menu-item").find((b) => b.textContent === "Preview")!.click();
    await tick();
    const menuTab = workbenchStore.get().tabs.find((t) => t.id === `md:${MD}`);
    expect(menuTab?.kind).toBe("mdpreview");
  });

  it("row menu Close rides after Preview and before Copy path on an open markdown file", async () => {
    const MD = "/rootA/mdclose.md";
    await openTreeWithFiles([{ name: "mdclose.md", path: MD }]);
    workbenchStore.open({ id: MD, kind: "file", label: "mdclose.md", dirty: false });
    workbenchStore.activate("files"); // the tree must be on screen to be right-clicked
    await tick();
    rowBtn(MD).dispatchEvent({ type: "contextmenu", currentTarget: rowBtn(MD), clientX: 40, clientY: 40 } as unknown as Event);
    await tick();
    expect(els(".context-menu-item").map((b) => b.textContent)).toEqual(["Rename", "Download", "Preview", "Close", "Copy path", "Delete"]);
    els(".context-menu-item").find((b) => b.textContent === "Close")!.click();
    await tick();
    expect(workbenchStore.get().tabs.some((t) => t.id === MD)).toBe(false);
  });
});

// ── File links in the transcript (real app wiring) ──────────────────────────
// The one click sink (chat/file-links.ts) rides the app root; path headers,
// file:// markdown links (parsed and bare autolinks), and stamped workflow
// paths all open through the SAME funnel the file tree uses (tab + honest
// read; the pane un-collapses). javascript: renders no anchor and stays inert.

describe("file links in the transcript (real app wiring)", () => {
  const closeTabs = async (): Promise<void> => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
  };
  afterEach(async () => {
    await closeTabs();
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  });

  it("the read tool's path header opens the file through the workbench funnel", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "toolCall",
      sessionId: SID,
      name: "read",
      args: JSON.stringify({ path: "src/app.sh" }),
      display: [{ kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" }],
      toolCallId: "t-h",
    });
    ws.fireMessage({ type: "toolResult", sessionId: SID, name: "read", output: "echo hi\n", toolCallId: "t-h" });
    await tick();
    const head = el(".tool-file .part-path");
    expect(head.tagName).toBe("BUTTON");
    expect(head.getAttribute("data-open-path")).toBe("src/app.sh");
    head.click();
    await tick();
    // The probe rides the open's own readFile, VERBATIM; no tab yet.
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("src/app.sh");
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).not.toContain("src/app.sh");
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "src/app.sh",
      offset: 0,
      content: "echo hi\n",
      mtimeMs: 1000,
    });
    await tick();
    // The file reply lands the tab (the pane was collapsed, so it opens).
    expect(el("#workbench-panel")).toBeTruthy();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toContain("src/app.sh");
  });

  it("a parsed file:// markdown link opens the same funnel; the click is intercepted", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "assistantMessage",
      sessionId: SID,
      content: "the log lives at [run log](file:///rootA/logs/run.log) now",
    });
    await tick();
    const a = el(".message.assistant .md-content a");
    expect(a.getAttribute("href")).toBe("file:///rootA/logs/run.log");
    // dispatchEvent returns false exactly when a handler preventDefaults.
    expect(a.dispatchEvent({ type: "click" } as unknown as Event)).toBe(false);
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/logs/run.log");
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "/rootA/logs/run.log",
      offset: 0,
      content: "line\n",
      mtimeMs: 1000,
    });
    await tick();
    expect(el("#workbench-panel")).toBeTruthy();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toContain("/rootA/logs/run.log");
  });

  it("a BARE file:// URL autolinks in assistant markdown", async () => {
    await attach();
    ws.fireMessage({
      type: "assistantMessage",
      sessionId: SID,
      content: "see file:///rootA/logs/run.log for details",
    });
    await tick();
    const a = el(".message.assistant .md-content a");
    expect(a.getAttribute("href")).toBe("file:///rootA/logs/run.log");
    expect(a.textContent).toBe("file:///rootA/logs/run.log");
  });

  it("javascript: markdown renders NO anchor and its text clicks stay inert", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "assistantMessage",
      sessionId: SID,
      content: "[boom](javascript:alert(1)) and [d](data:text/html,x)",
    });
    await tick();
    expect(document.querySelector(".message.assistant .md-content a")).toBeNull();
    const tabsBefore = els("#workbench-tabs [role=tab]").length;
    el(".message.assistant .md-content p").click();
    await tick();
    // Inert: no open, no request, no tab -- the text is just text.
    expect(sent("readFile")).toHaveLength(0);
    expect(els("#workbench-tabs [role=tab]").length).toBe(tabsBefore);
  });

  it("a nonexistent file:// path probes, then opens the tab with the honest error", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "assistantMessage",
      sessionId: SID,
      content: "[ghost](file:///rootA/nope.txt)",
    });
    await tick();
    const a = el(".message.assistant .md-content a");
    expect(a.dispatchEvent({ type: "click" } as unknown as Event)).toBe(false); // intercepted, never a page nav
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/nope.txt");
    // The refusal opens the tab and renders verbatim -- the same failure UX
    // a tree open shows.
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "/rootA/nope.txt",
      error: "ENOENT: no such file or directory",
    });
    await tick();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toContain("/rootA/nope.txt");
    expect(el(".file-view-error").textContent).toBe("ENOENT: no such file or directory");
  });

  it("a file:// DIRECTORY link never mints a tab: the probe reveals the tree", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "assistantMessage",
      sessionId: SID,
      content: "[dir](file:///rootA/logs)",
    });
    await tick();
    const a = el(".message.assistant .md-content a");
    expect(a.dispatchEvent({ type: "click" } as unknown as Event)).toBe(false);
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/logs");
    // The directory refusal reroutes with NO tab ever on screen: the tree
    // docks and the reveal's listDir rides the same path as a hand-opened tree.
    ws.fireMessage({
      type: "readFileResult",
      requestId: req.requestId,
      path: "/rootA/logs",
      isDir: true,
      error: "/rootA/logs is a directory -- use listDir",
    });
    await tick();
    const titles = els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"));
    expect(titles).not.toContain("/rootA/logs");
    expect(titles).toContain("Files");
    expect(sent<{ path?: string }>("listDir").some((r) => r.path === "/rootA/logs")).toBe(true);
    // The swap drops the view it minted, so a SECOND click probes again and
    // reroutes again -- the cache never serves a directory as a file tab.
    clearSent();
    a.dispatchEvent({ type: "click" } as unknown as Event);
    await tick();
    const req2 = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req2.path).toBe("/rootA/logs");
    ws.fireMessage({
      type: "readFileResult",
      requestId: req2.requestId,
      path: "/rootA/logs",
      isDir: true,
      error: "/rootA/logs is a directory -- use listDir",
    });
    await tick();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).not.toContain("/rootA/logs");
  });

  it("workflow_validate file mode: the declared path header opens; a stamped run_dir reveals", async () => {
    await attach();
    clearSent();
    ws.fireMessage({
      type: "toolCall",
      sessionId: SID,
      name: "workflow_validate",
      args: JSON.stringify({ file: "/wf/ci.workflow.yaml" }),
      display: [
        { kind: "path", pathArg: "file" },
        { kind: "code", source: "args", arg: "yaml", lang: "yaml" },
      ],
      toolCallId: "t-w",
    });
    ws.fireMessage({ type: "toolResult", sessionId: SID, name: "workflow_validate", output: "ok: 1 node", toolCallId: "t-w" });
    await tick();
    const head = el(".tool-path .part-path");
    expect(head.getAttribute("data-open-path")).toBe("/wf/ci.workflow.yaml");
    head.click();
    await tick();
    const req = sent<{ path: string }>("readFile").pop()!;
    expect(req.path).toBe("/wf/ci.workflow.yaml");
    // The stamped run_dir reveals through the tree (the row menu's seam).
    clearSent();
    ws.fireMessage({
      type: "toolCall",
      sessionId: SID,
      name: "workflow_dispatch",
      args: JSON.stringify({ file: "/wf/ci.workflow.yaml" }),
      toolCallId: "t-d",
    });
    ws.fireMessage({
      type: "toolResult",
      sessionId: SID,
      name: "workflow_dispatch",
      output: "run r1 dispatched",
      toolCallId: "t-d",
      meta: { run_id: "r1", run_dir: "/runs/r1" },
    });
    await tick();
    el(".tool-meta-link").click();
    await tick();
    const dirReq = sent<{ path: string }>("listDir").pop()!;
    expect(dirReq.path).toBe("/runs/r1");
  });
});

// ── Session routes in the transcript (real app wiring) ─────────────────────
// app.tsx's funnel is the only thing between a route anchor and the socket,
// and the two halves it picks between are the whole feature: an anchored route
// is a POSITION view (viewLog with atIndex, the read that can name a message
// inside a sub-session) and a bare one is the sidebar's attach. Sending
// switchSession for both would land every deep link on the session tail.

describe("session route links in the transcript (real app wiring)", () => {
  const openRoute = async (content: string): Promise<boolean> => {
    await attach();
    clearSent();
    ws.fireMessage({ type: "assistantMessage", sessionId: SID, content });
    await tick();
    const a = el(".message.assistant .md-content a");
    const intercepted = a.dispatchEvent({ type: "click" } as unknown as Event);
    await tick();
    return intercepted === false;
  };

  it("an anchored route opens a POSITION view: the frame carries the entry", async () => {
    expect(await openRoute("pick the run up at #/session/deep-1#3")).toBe(true);
    expect(sent("viewLog")).toEqual([{ type: "viewLog", logId: "deep-1", atIndex: 3 }]);
    expect(sentTypes()).not.toContain("switchSession");
  });

  it("a route with no anchor attaches the session instead", async () => {
    expect(await openRoute("open #/session/live-9 in the sidebar sense")).toBe(true);
    expect(sent("switchSession")).toEqual([{ type: "switchSession", sessionId: "live-9" }]);
    expect(sent("viewLog")).toHaveLength(0);
  });
});

// ── The sub-session stepper (real app wiring) ──────────────────────────────
// The header is the only reader of subSessionsAtom outside chat.ts and the
// only affordance that walks a multi-era log; the controller suite drives
// openSubSession directly, so nothing else presses these buttons.

describe("sub-session stepper (real app wiring)", () => {
  const ERAS = [
    { start: 0, end: 3 },
    { start: 3, end: 9 },
    { start: 9, end: 20 },
  ];

  it("the controls appear for a multi-era log and step to an era's tail", async () => {
    await attach();
    clearSent();
    ws.fireMessage({ type: "sessionCreated", sessionId: SID, subSessions: ERAS });
    await tick();
    // An attach shows the log's tail: the LAST era, so Next stands down.
    expect(el(".subsession-count").textContent).toBe("3/3");
    expect(el("#subsession-next").hasAttribute("disabled")).toBe(true);
    el("#subsession-prev").click();
    await tick();
    // Era 2 of 3 is [3, 9): the step aims at its last entry, on THIS session.
    expect(sent("viewLog")).toEqual([{ type: "viewLog", logId: SID, atIndex: 8 }]);
  });

  it("the arrows wear the house ghost-glyph class, at rest and disabled", async () => {
    await attach();
    clearSent();
    ws.fireMessage({ type: "sessionCreated", sessionId: SID, subSessions: ERAS });
    await tick();
    // .icon-btn carries the house box itself (ghost-glyphs.css);
    // .subsession-step is the member name the disabled tell keys on --
    // pinned by webui-subsession-stepper-css.test.ts.
    for (const id of ["#subsession-prev", "#subsession-next"]) {
      const b = el(id);
      expect(b.classList.contains("icon-btn")).toBe(true);
      expect(b.classList.contains("subsession-step")).toBe(true);
    }
    // The last era: Next stands down, and the disabled tell still rides the
    // styled class (the house disabled grammar keys on the element).
    const next = el("#subsession-next");
    expect(next.hasAttribute("disabled")).toBe(true);
    expect(next.classList.contains("subsession-step")).toBe(true);
    expect(el("#subsession-prev").hasAttribute("disabled")).toBe(false);
    // Walk to the FIRST era: the bounds trade sides, the classes never move.
    // Each step's logViewed changes no atom the header's render subscribes
    // to, so the sessions reply the real server sends to onLogViewed's
    // listSessions refresh is what repaints the header (the fake server
    // must answer it too, or the stepper shows a stale era).
    const stepPrev = async (): Promise<void> => {
      el("#subsession-prev").click();
      await tick();
      ws.fireMessage({
        type: "logViewed",
        logId: SID,
        entries: [],
        oldestIndex: 0,
        hasOlder: false,
        subSessions: ERAS,
      });
      ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
      await tick();
    };
    await stepPrev(); // era 2 -> 1: BOTH arrows live in the middle
    expect(el(".subsession-count").textContent).toBe("2/3");
    expect(el("#subsession-prev").hasAttribute("disabled")).toBe(false);
    expect(el("#subsession-next").hasAttribute("disabled")).toBe(false);
    await stepPrev(); // era 1 -> 0: prev now stands down
    expect(el(".subsession-count").textContent).toBe("1/3");
    expect(el("#subsession-prev").hasAttribute("disabled")).toBe(true);
    expect(el("#subsession-next").hasAttribute("disabled")).toBe(false);
    expect(el("#subsession-prev").classList.contains("subsession-step")).toBe(true);
    expect(el("#subsession-next").classList.contains("subsession-step")).toBe(true);
  });

  it("DOM sweep: every ghost-glyph member in the live DOM also wears .icon-btn", async () => {
    await attach();
    // The stepper members only exist with eras; the header members are always
    // mounted. The sweep asserts the house rule for whatever is on screen: a
    // member class never renders as a bare native button (the box rides
    // .icon-btn in ghost-glyphs.css, not the member name).
    ws.fireMessage({ type: "sessionCreated", sessionId: SID, subSessions: ERAS });
    await tick();
    const members = [
      "search-btn",
      "logs-toggle",
      "file-reload-btn",
      "theme-btn",
      "tool-exec-status",
      "settings-open-btn",
      "cron-open-btn",
      "thinking-toggle",
      "workbench-toggle",
      "sidebar-toggle",
      "editor-mode-toggle",
      "subsession-step",
    ];
    let seen = 0;
    for (const m of members) {
      for (const node of els(`.${m}`)) {
        seen++;
        expect(node.classList.contains("icon-btn")).toBe(true);
      }
    }
    // The sweep must actually have matched the members it claims to cover.
    expect(seen).toBeGreaterThan(0);
  });

  it("stepping back to the live era lifts the read-only banner and unlocks the composer", async () => {
    await attach();
    clearSent();
    ws.fireMessage({ type: "sessionCreated", sessionId: SID, subSessions: ERAS });
    await tick();
    // Step into an era: a position view of the attached session -- the
    // banner names it and the composer locks.
    el("#subsession-prev").click();
    await tick();
    ws.fireMessage({
      type: "logViewed",
      logId: SID,
      entries: [],
      oldestIndex: 0,
      hasOlder: false,
      subSessions: ERAS,
    });
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
    expect(el("#log-view-label")).not.toBeNull();
    expect(composerDisabled()).toBe(true);
    // Step back to the live era: the CLOSE path (re-attach), never a second
    // position view -- the old route stranded the pane read-only with the
    // banner up and the composer dead, recoverable only by switching
    // sessions and back.
    clearSent();
    el("#subsession-next").click();
    await tick();
    expect(sent("switchSession")).toEqual([{ type: "switchSession", sessionId: SID }]);
    expect(sent("viewLog")).toEqual([]);
    // The optimistic half renders (the sessions reply to switchSession's
    // listSessions refresh is what repaints the header): banner gone,
    // composer live, before the re-attach even lands.
    ws.fireMessage({ type: "sessions", sessions: [sessionRow] });
    await tick();
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(composerDisabled()).toBe(false);
    // The server's re-attach settles it: live transcript posture, the era
    // controls back at the tail.
    ws.fireMessage({ type: "sessionCreated", sessionId: SID, subSessions: ERAS });
    await tick();
    expect(document.querySelector("#log-view-label")).toBeNull();
    expect(composerDisabled()).toBe(false);
    expect(el(".subsession-count").textContent).toBe("3/3");
    expect(el("#subsession-next").hasAttribute("disabled")).toBe(true);
  });
});

// ── Workbench file ops (row menu write family, real app wiring) ─────────────
// The menu grammar per row kind, confirm gating with honest recursive copy,
// the create/rename/delete frames on the socket, the SUBTREE-ONLY refresh the
// success reply lands (one listDir for the touched dir, never a whole-tree
// re-open), the tab bookkeeping (rename follows the file, delete closes the
// tabs it kills), the validation refusals, and the Download anchor's route.

describe("workbench file-tree row menu (write ops)", () => {
  const DIR_FIXTURE = [
    { name: "src", path: "/rootA/src", isDir: true },
    { name: "run.sh", path: "/rootA/run.sh", isDir: false, size: 9 },
  ];
  const closeTabs = async (): Promise<void> => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
  };
  const tabIds = (): string[] => workbenchStore.get().tabs.map((t) => t.id);

  /** Open the tree with roots=[/rootA] and /rootA listing DIR_FIXTURE,
   *  answering every minted request by shape (leftover expansions from
   *  earlier sections re-request too -- the reply loop covers them). */
  async function openTreeFixture(): Promise<void> {
    await attach();
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
    await closeTabs();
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

  async function rowMenu(path: string): Promise<void> {
    const btn = els(".ft-row").find((r) => r.getAttribute("data-path") === path)?.querySelector(".ft-row-btn") as HTMLElement;
    btn!.dispatchEvent({ type: "contextmenu", currentTarget: btn, clientX: 20, clientY: 20 } as unknown as Event);
    await tick();
  }

  async function pickMenuItem(label: string): Promise<void> {
    els(".context-menu-item").find((b) => b.textContent === label)!.click();
    await tick();
  }

  afterEach(async () => {
    await closeTabs();
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
    app.confirmAnswer = true;
    app.promptAnswer = "renamed";
  });

  it("menu grammar: root rows create+upload+copy, dir rows create+upload+rename+delete+copy, file rows rename+download+delete+copy", async () => {
    await openTreeFixture();
    await rowMenu("/rootA");
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual(["New file", "New folder", "Upload File", "Copy path"]);
    await rowMenu("/rootA/src");
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual(["New file", "New folder", "Upload File", "Rename", "Copy path", "Delete"]);
    await rowMenu("/rootA/run.sh");
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual(["Rename", "Download", "Copy path", "Delete"]);
  });

  it("row menu Close: absent with no tab, rides while the path is open, and clicking it closes the tab", async () => {
    await openTreeFixture();
    await rowMenu("/rootA/run.sh");
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual(["Rename", "Download", "Copy path", "Delete"]);
    workbenchStore.open({ id: "/rootA/run.sh", kind: "file", label: "run.sh", dirty: false });
    workbenchStore.activate("files"); // the tree must be on screen to be right-clicked
    await tick();
    await rowMenu("/rootA/run.sh");
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual(["Rename", "Download", "Close", "Copy path", "Delete"]);
    await pickMenuItem("Close");
    expect(tabIds()).not.toContain("/rootA/run.sh");
  });

  it("row menu Close closes an open mdpreview tab for the path", async () => {
    await openTreeFixture();
    workbenchStore.open({ id: "md:/rootA/run.sh", kind: "mdpreview", label: "run.sh", dirty: false });
    workbenchStore.activate("files");
    await tick();
    await rowMenu("/rootA/run.sh");
    await pickMenuItem("Close");
    expect(tabIds()).not.toContain("md:/rootA/run.sh");
  });

  /** The row-menu fixture, expanded: /rootA lists DIR_FIXTURE (expansion
   *  is in-memory app state, so a filtered test run cannot rely on earlier
   *  sections having opened it). */
  async function openExpandedFixture(): Promise<void> {
    await openTreeFixture();
    if (!document.querySelector(".ft-dir")) {
      clearSent();
      (el(".ft-root .ft-row-btn") as HTMLElement).click();
      await tick();
      const req = sent<{ requestId: number; path?: string }>("listDir").find((r) => r.path === "/rootA")!;
      ws.fireMessage({ type: "listDirResult", requestId: req.requestId, path: "/rootA", entries: DIR_FIXTURE });
      await tick();
    }
  }

  it("Upload File: the row click opens the shared picker; the pick POSTs to /upload and re-lists the dir", async () => {
    await openExpandedFixture();
    const input = el("#tree-upload-input");
    let opened = 0;
    (input as unknown as { click: () => void }).click = () => {
      opened++;
    };
    await rowMenu("/rootA/src");
    await pickMenuItem("Upload File");
    expect(opened).toBe(1);
    (input as unknown as { files: unknown[] }).files = [{ name: "notes.txt", type: "text/plain", size: 5 }];
    clearSent();
    const before = app.fetchLog.length;
    input.dispatchEvent({ type: "change", currentTarget: input } as unknown as Event);
    await tick();
    await tick();
    const posted = app.fetchLog.slice(before).find((f) => f.url.startsWith("/upload/"));
    expect(posted).toBeDefined();
    expect(posted!.url).toBe(`/upload/${encodeURIComponent("/rootA/src/notes.txt")}`);
    expect(posted!.init?.method).toBe("POST");
    expect((posted!.init?.headers as Record<string, string>)["x-hotdog-token"]).toBeTruthy();
    // create follow-through: one listDir for the touched dir, no whole-tree re-open.
    const refreshes = sent<{ requestId: number; path?: string }>("listDir");
    expect(refreshes.map((r) => r.path)).toEqual(["/rootA/src"]);
    // Answer + collapse: DIR_FIXTURE lists src inside src, so a surviving
    // expanded src slot would recurse the render of a later fixture reply.
    ws.fireMessage({
      type: "listDirResult",
      requestId: refreshes[0]!.requestId,
      path: "/rootA/src",
      entries: [{ name: "notes.txt", path: "/rootA/src/notes.txt", isDir: false, size: 5 }],
    });
    await tick();
    expect(els(".ft-file .ft-name").map((n) => n.textContent)).toContain("notes.txt");
    const srcBtn = els(".ft-row").find((r) => r.getAttribute("data-path") === "/rootA/src")?.querySelector(".ft-row-btn") as HTMLElement | undefined;
    srcBtn!.click(); // collapse: no expanded src slot survives this test
    await tick();
  });

  it("upload refusals ride the toast VERBATIM (server line); a cached collision is wire-silent", async () => {
    await openExpandedFixture();
    const input = el("#tree-upload-input");
    (input as unknown as { click: () => void }).click = () => {};
    const prevFetch = g.fetch;
    g.fetch = async (url: unknown, init?: RequestInit) => {
      app.fetchLog.push({ url: String(url), init });
      return { status: 400, ok: false, json: async () => ({ error: "already exists: boom.bin" }) } as unknown as Response;
    };
    try {
      await rowMenu("/rootA");
      await pickMenuItem("Upload File");
      (input as unknown as { files: unknown[] }).files = [{ name: "boom.bin", type: "", size: 8 }];
      const before = app.fetchLog.length;
      input.dispatchEvent({ type: "change", currentTarget: input } as unknown as Event);
      await tick();
      await tick();
      expect(app.fetchLog.length).toBeGreaterThan(before);
      expect(el("#copy-toast").textContent).toBe("already exists: boom.bin");

      // cached-listing collision: said early, zero traffic.
      await rowMenu("/rootA");
      await pickMenuItem("Upload File");
      (input as unknown as { files: unknown[] }).files = [{ name: "run.sh", type: "", size: 9 }];
      const at = app.fetchLog.length;
      input.dispatchEvent({ type: "change", currentTarget: input } as unknown as Event);
      await tick();
      expect(app.fetchLog.length).toBe(at);
      expect(el("#copy-toast").textContent).toBe("already exists: run.sh");
    } finally {
      g.fetch = prevFetch;
    }
  });

  it("Delete is confirm-gated; the refusal lands the parent refresh and closes the killed tabs", async () => {
    await openTreeFixture();
    workbenchStore.open({ id: "/rootA/run.sh", kind: "file", label: "run.sh", dirty: false });
    workbenchStore.activate("files"); // the tree must be on screen to be right-clicked
    await tick();
    clearSent();

    // Refused confirm: NOTHING rides the wire.
    app.confirmSeen = [];
    app.confirmAnswer = false;
    await rowMenu("/rootA/run.sh");
    await pickMenuItem("Delete");
    expect(app.confirmSeen.join()).toContain("Delete run.sh");
    expect(app.confirmSeen.join()).toContain("cannot be undone");
    expect(sent("deletePath")).toHaveLength(0);

    // Confirmed: the frame goes, the reply lands the refresh + tab close.
    app.confirmAnswer = true;
    await rowMenu("/rootA/run.sh");
    await pickMenuItem("Delete");
    const frame = sent<{ requestId: number; path: string }>("deletePath").pop()!;
    expect(frame.path).toBe("/rootA/run.sh");
    clearSent();
    ws.fireMessage({ type: "fileOpResult", requestId: frame.requestId, path: "/rootA/run.sh" });
    await tick();
    expect(tabIds()).not.toContain("/rootA/run.sh"); // the killed tab closed
    const refreshes = sent<{ requestId: number; path?: string }>("listDir");
    expect(refreshes).toHaveLength(1); // SUBTREE-ONLY: just the parent
    expect(refreshes[0]!.path).toBe("/rootA");
  });

  it("a DIRECTORY delete says the recursive truth in the confirm copy", async () => {
    await openTreeFixture();
    app.confirmSeen = [];
    app.confirmAnswer = true;
    await rowMenu("/rootA/src");
    await pickMenuItem("Delete");
    expect(app.confirmSeen.join()).toContain("EVERYTHING inside it");
    expect(app.confirmSeen.join()).toContain("recursively");
    expect(sent("deletePath")).toHaveLength(1);
  });

  it("New file: name -> createFile; the reply opens the tab, expands + re-lists the parent", async () => {
    await openTreeFixture();
    clearSent();
    app.promptAnswer = "notes.txt";
    await rowMenu("/rootA");
    await pickMenuItem("New file");
    const frame = sent<{ requestId: number; path: string }>("createFile").pop()!;
    expect(frame.path).toBe("/rootA/notes.txt");
    clearSent();
    ws.fireMessage({ type: "fileOpResult", requestId: frame.requestId, path: "/rootA/notes.txt" });
    await tick();
    // The new file opens through the probe funnel: its tab lands on the read
    // reply, not before.
    const probe = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(probe.path).toBe("/rootA/notes.txt");
    ws.fireMessage({
      type: "readFileResult",
      requestId: probe.requestId,
      path: "/rootA/notes.txt",
      offset: 0,
      content: "",
      mtimeMs: 1000,
    });
    await tick();
    expect(tabIds()).toContain("/rootA/notes.txt"); // opens in the workbench
    const refreshes = sent<{ requestId: number; path?: string }>("listDir");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.path).toBe("/rootA"); // parent re-list (subtree-only)
  });

  it("name validation (empty / separator) refuses locally with an honest toast and ZERO wire", async () => {
    await openTreeFixture();
    clearSent();
    app.promptAnswer = "   ";
    await rowMenu("/rootA");
    await pickMenuItem("New file");
    expect(sent("createFile")).toHaveLength(0);
    expect(el("#copy-toast").textContent).toContain("empty");
    app.promptAnswer = "sneaky/../path";
    await rowMenu("/rootA");
    await pickMenuItem("New file");
    expect(sent("createFile")).toHaveLength(0);
    expect(el("#copy-toast").textContent).toContain("separator");
  });

  it("a server refusal (already exists) rides the toast VERBATIM; no refresh, no tab", async () => {
    await openTreeFixture();
    clearSent();
    app.promptAnswer = "brand-new.txt";
    await rowMenu("/rootA/src"); // /rootA/src is COLLAPSED here; its cache may be absent, the server is the authority
    await pickMenuItem("New file");
    const frame = sent<{ requestId: number; path: string }>("createFile").pop()!;
    clearSent();
    ws.fireMessage({ type: "fileOpResult", requestId: frame.requestId, error: "already exists: brand-new.txt" });
    await tick();
    expect(el("#copy-toast").textContent).toBe("already exists: brand-new.txt");
    expect(sent("listDir")).toHaveLength(0); // a failed op re-lists nothing
    expect(tabIds()).not.toContain("/rootA/src/brand-new.txt");
  });

  it("Rename retargets the open tab IN PLACE (identity follows the file) and re-lists the parent", async () => {
    await openTreeFixture();
    workbenchStore.open({ id: "/rootA/run.sh", kind: "file", label: "run.sh", dirty: false });
    workbenchStore.activate("files"); // the tree must be on screen to be right-clicked
    await tick();
    clearSent();
    app.promptAnswer = "start.sh";
    await rowMenu("/rootA/run.sh");
    await pickMenuItem("Rename");
    const frame = sent<{ requestId: number; oldPath: string; newPath: string }>("renamePath").pop()!;
    expect(frame.oldPath).toBe("/rootA/run.sh");
    expect(frame.newPath).toBe("/rootA/start.sh");
    clearSent();
    ws.fireMessage({ type: "fileOpResult", requestId: frame.requestId, path: "/rootA/start.sh" });
    await tick();
    expect(tabIds()).toEqual(["files", "/rootA/start.sh"]); // MOVED in place: same slot, new identity
    const tab = workbenchStore.get().tabs[1]!;
    expect(tab.label).toBe("start.sh");
    const refreshes = sent<{ requestId: number; path?: string }>("listDir");
    expect(refreshes).toHaveLength(1); // one parent, subtree-only
    expect(refreshes[0]!.path).toBe("/rootA");
  });

  it("Download points a hidden anchor at /download with the token (the export idiom)", async () => {
    await openTreeFixture();
    const created: HTMLElement[] = [];
    const docAny = document as unknown as { createElement: (t: string) => HTMLElement };
    const prevCreate = docAny.createElement;
    docAny.createElement = (tag: string) => {
      const made = prevCreate.call(document, tag);
      if (tag === "a") created.push(made);
      return made;
    };
    try {
      await rowMenu("/rootA/run.sh");
      await pickMenuItem("Download");
    } finally {
      docAny.createElement = prevCreate;
    }
    expect(created).toHaveLength(1);
    const anchor = created[0] as unknown as { href: string; download: string };
    expect(anchor.href.startsWith("/download/")).toBe(true);
    expect(decodeURIComponent(anchor.href.split("?")[0]!)).toContain("/rootA/run.sh");
    expect(anchor.href).toContain("token=");
    expect(anchor.download).toBe("run.sh");
    expect(sent("deletePath")).toHaveLength(0); // a download touches no other wire
  });
});

// ── Workbench TAB context menu (real app wiring) ────────────────────────────
// The strip's right-click raises the SAME overlay the tree rows raise (one
// contextMenuAtom, one ContextMenu component, one dismiss): the tab's action
// set is Close over the tree's FILE grammar, because a file tab's id IS the
// path. Left-click and double-click stay the strip's own (pinned in
// workbench.test.tsx / workbench-preview.test.tsx) and this section proves
// the menu never touches them.

describe("workbench tab context menu (real app wiring)", () => {
  const FILE_TAB = "/rootA/run.sh";
  const tabIds = (): string[] => workbenchStore.get().tabs.map((t) => t.id);
  const closeTabs = async (): Promise<void> => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
  };

  /** The strip open with one FILE tab (the tree's roots are irrelevant here:
   *  a tab is right-clicked by its own seat, not through a row). */
  async function openFileTab(path = FILE_TAB): Promise<HTMLElement> {
    await attach();
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
    await closeTabs();
    workbenchStore.open({ id: path, kind: "file", label: path.split("/").pop()!, dirty: false });
    await tick();
    return (els(".workbench-tab-label").find((b) => b.getAttribute("id") === `wtab-${path}`) as HTMLElement)!;
  }

  const menuLabels = (): (string | null)[] => els(".context-menu-item").map((b) => b.textContent);

  async function tabMenu(btn: HTMLElement): Promise<void> {
    btn.dispatchEvent({ type: "contextmenu", currentTarget: btn, clientX: 40, clientY: 40 } as unknown as Event);
    await tick();
  }

  async function pickMenuItem(label: string): Promise<void> {
    els(".context-menu-item").find((b) => b.textContent === label)!.click();
    await tick();
  }

  afterEach(async () => {
    await closeTabs();
    editorSessionsAtom({});
    app.confirmAnswer = true;
    app.confirmSeen = [];
    app.promptAnswer = "renamed";
  });

  it("right-click: Close leads, then the tree's FILE grammar; Delete wears the danger paint", async () => {
    const btn = await openFileTab();
    await tabMenu(btn);
    expect(menuLabels()).toEqual(["Close", "Rename", "Download", "Copy path", "Delete"]);
    expect(els(".context-menu-item").map((b) => b.classList.contains("context-menu-item-danger"))).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    // Escape dismisses through the shared overlay (the tree's own door).
    key(el(".context-menu"), "Escape");
    await tick();
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  it("Menu and Shift+F10 are the keyboard twins; a stranger key raises nothing", async () => {
    const btn = await openFileTab();
    key(btn, "ContextMenu");
    await tick();
    expect(menuLabels()).toEqual(["Close", "Rename", "Download", "Copy path", "Delete"]);
    key(el(".context-menu"), "Escape");
    await tick();
    key(btn, "F10", { shiftKey: true });
    await tick();
    expect(els(".context-menu-item")).toHaveLength(5);
    key(el(".context-menu"), "Escape");
    await tick();
    key(btn, "x");
    await tick();
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  it("the sticky Files seat raises NO menu (config, not content)", async () => {
    await openFileTab();
    workbenchStore.open({ id: "files", kind: "files", label: "Files", dirty: false });
    await tick();
    const seat = els(".workbench-tab-label").find((b) => b.getAttribute("id") === "wtab-files") as HTMLElement;
    await tabMenu(seat);
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  it("Close is the strip's gated close: a clean tab dies, a dirty one asks first", async () => {
    const btn = await openFileTab();
    await tabMenu(btn);
    await pickMenuItem("Close");
    expect(tabIds()).not.toContain(FILE_TAB);
    expect(app.confirmSeen).toEqual([]); // nothing unsaved: no door

    await openFileTab();
    const buffer = bufferFromContent("echo hi\n");
    editorSessionsAtom({ [FILE_TAB]: { path: FILE_TAB, buffer: { ...buffer, dirty: true }, baseMtimeMs: 1, saving: false } });
    await tick();
    app.confirmAnswer = false;
    await tabMenu(els(".workbench-tab-label").find((b) => b.getAttribute("id") === `wtab-${FILE_TAB}`) as HTMLElement);
    await pickMenuItem("Close");
    expect(app.confirmSeen.join()).toContain("unsaved changes");
    expect(tabIds()).toContain(FILE_TAB); // refused: the tab lives
    app.confirmAnswer = true;
    await tabMenu(els(".workbench-tab-label").find((b) => b.getAttribute("id") === `wtab-${FILE_TAB}`) as HTMLElement);
    await pickMenuItem("Close");
    expect(tabIds()).not.toContain(FILE_TAB);
  });

  it("the file actions ride the tree's ops on the TAB's path (rename retargets the tab in place)", async () => {
    await openFileTab();
    clearSent();
    app.promptAnswer = "start.sh";
    await tabMenu(els(".workbench-tab-label").find((b) => b.getAttribute("id") === `wtab-${FILE_TAB}`) as HTMLElement);
    await pickMenuItem("Rename");
    const frame = sent<{ requestId: number; oldPath: string; newPath: string }>("renamePath").pop()!;
    expect(frame.oldPath).toBe(FILE_TAB);
    expect(frame.newPath).toBe("/rootA/start.sh");
    clearSent();
    ws.fireMessage({ type: "fileOpResult", requestId: frame.requestId, path: "/rootA/start.sh" });
    await tick();
    expect(tabIds()).toEqual(["/rootA/start.sh"]); // MOVED in place: same seat, new identity
  });

  it("Copy path puts the tab's absolute path on the clipboard seam", async () => {
    await openFileTab();
    const copied: string[] = [];
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async (t: string) => { copied.push(t); } } },
    });
    try {
      await tabMenu(els(".workbench-tab-label").find((b) => b.getAttribute("id") === `wtab-${FILE_TAB}`) as HTMLElement);
      await pickMenuItem("Copy path");
      expect(copied).toEqual([FILE_TAB]);
    } finally {
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });
});

// ── Workbench tab persistence (real app wiring) ─────────────────────────────
// One sessionStorage key (hotdog.workbenchTabs) records the real tabs and
// the active tab on every store change (app.tsx's persist subscription; the
// codec/garbage units live in workbench.test.tsx). The stub installs HERE,
// not before the app import: the storage guard resolves per call, so the
// first-run workbench suites above stay first-run (boot's seed reads missing
// storage = no key = zero tabs). init() runs once per file, so the reload
// test calls the exact line init() calls (seedWorkbenchStoreFromStorage),
// then fires the attach where the restored reads dispatch (onSessionCreated
// -- chat.ts drops pre-OPEN frames, so attach is THE dispatch point).

describe("workbench tab persistence (real app wiring)", () => {
  const session = new Map<string, string>();
  beforeAll(() => {
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, String(v)),
      removeItem: (k: string) => void session.delete(k),
    };
  });
  afterAll(() => {
    delete (window as unknown as Record<string, unknown>).sessionStorage;
  });
  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };
  afterEach(async () => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
    session.clear();
    await tick();
  });
  const storedTabs = (): { tabs: { id: string; kind: string; label: string }[]; activeId: string | null } =>
    JSON.parse(session.get(WORKBENCH_TABS_KEY)!) as ReturnType<typeof storedTabs>;

  it("open / tree-click / activate / close persist the set; empty persists as empty; never localStorage", async () => {
    await attach();
    await openPane();
    clearSent();
    el("#wtab-files").click();
    await tick();
    expect(storedTabs()).toEqual({ tabs: [{ id: "files", kind: "files", label: "Files" }], activeId: "files" });
    // Land a file listing through the real tree flow (shape-addressed: the
    // shared atom may carry an expansion from the suite above).
    const reqs = sent<{ requestId: number; path?: string }>("listDir");
    ws.fireMessage({
      type: "listDirResult",
      requestId: reqs.find((r) => r.path === undefined)!.requestId,
      roots: [{ name: "rootA", path: "/rootA" }],
    });
    await tick();
    let expReq = reqs.find((r) => r.path === "/rootA");
    if (!expReq) {
      el(".ft-root .ft-row-btn").click();
      await tick();
      expReq = sent<{ requestId: number; path: string }>("listDir").pop()!;
    }
    ws.fireMessage({
      type: "listDirResult",
      requestId: expReq.requestId,
      path: "/rootA",
      entries: [
        { name: "persist-a.txt", path: "/rootA/persist-a.txt", isDir: false, size: 2 },
        { name: "persist-b.txt", path: "/rootA/persist-b.txt", isDir: false, size: 2 },
      ],
    });
    await tick();
    const rowA = els(".ft-file .ft-row-btn")[0]!;
    rowA.click();
    await tick();
    // Tree clicks open PREVIEW tabs and previews never persist, so the
    // clicks commit through the double-click (the real promote gesture)
    // before the persistence assertions below.
    rowA.dispatchEvent({ type: "dblclick", currentTarget: rowA } as unknown as Event);
    await tick();
    // Back to the tree before the next click: opening a file tab ACTIVATES
    // it, and the tree body unmounts with the tab switch.
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
    const rowB = els(".ft-file .ft-row-btn")[1]!;
    rowB.click();
    await tick();
    rowB.dispatchEvent({ type: "dblclick", currentTarget: rowB } as unknown as Event);
    await tick();
    // Both file tabs recorded IN OPEN ORDER (ids = paths, labels = basenames),
    // the last-opened active.
    expect(storedTabs()).toEqual({
      tabs: [
        { id: "files", kind: "files", label: "Files" },
        { id: "/rootA/persist-a.txt", kind: "file", label: "persist-a.txt" },
        { id: "/rootA/persist-b.txt", kind: "file", label: "persist-b.txt" },
      ],
      activeId: "/rootA/persist-b.txt",
    });
    // Activation persists too.
    els("#workbench-tabs [role=tab]")[0]!.click();
    await tick();
    expect(storedTabs().activeId).toBe("files");
    // The tree tab is sticky -- no close button -- so the store seam
    // retires it, and the survivor set persists the same way.
    expect(els(".workbench-tab-close")).toHaveLength(2);
    workbenchStore.close("files");
    await tick();
    expect(storedTabs().tabs.map((t) => t.id)).toEqual(["/rootA/persist-a.txt", "/rootA/persist-b.txt"]);
    // ...and closing EVERYTHING persists an EMPTY list under a LIVE key
    // (close all, reload, see none; the decoded list decides, not key
    // presence).
    for (let i = els(".workbench-tab-close").length; i > 0; i = els(".workbench-tab-close").length) {
      els(".workbench-tab-close")[0]!.click();
      await tick();
    }
    expect(session.has(WORKBENCH_TABS_KEY)).toBe(true);
    expect(storedTabs()).toEqual({ tabs: [], activeId: null });
    // sessionStorage ONLY: the seam's own localStorage keys are one question
    // (collapsed/width), the tab record must never join them.
    expect(store.has(WORKBENCH_TABS_KEY)).toBe(false);
  });

  it("reload: the seed re-docks in order with the stored active tab; restored file tabs read on attach; a vanished path renders the viewer's error, the pane stays operable", async () => {
    session.set(
      WORKBENCH_TABS_KEY,
      JSON.stringify({
        tabs: [
          { id: "files", kind: "files", label: "Files" },
          { id: "/rootA/reloaded.txt", kind: "file", label: "reloaded.txt" },
          { id: "/rootA/vanished.txt", kind: "file", label: "vanished.txt" },
        ],
        activeId: "/rootA/reloaded.txt",
      }),
    );
    seedWorkbenchStoreFromStorage(); // init()'s exact boot line
    clearSent();
    await attach(); // sessionCreated: the restored reads dispatch here
    await tick();
    const reads = sent<{ requestId: number; path: string; offset: number }>("readFile").filter((r) =>
      r.path.endsWith("reloaded.txt") || r.path.endsWith("vanished.txt"),
    );
    expect(reads.map((r) => r.path)).toEqual(["/rootA/reloaded.txt", "/rootA/vanished.txt"]);
    expect(reads.every((r) => r.offset === 0)).toBe(true);
    await openPane();
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("title"))).toEqual([
      "Files",
      "/rootA/reloaded.txt",
      "/rootA/vanished.txt",
    ]);
    expect(els("#workbench-tabs [role=tab]").map((b) => b.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    const readOf = (path: string): number => reads.find((r) => r.path === path)!.requestId;
    ws.fireMessage({
      type: "readFileResult",
      requestId: readOf("/rootA/reloaded.txt"),
      path: "/rootA/reloaded.txt",
      offset: 0,
      content: "still here\nsecond line\n",
    });
    // The vanished path gets the server's honest one-liner (deleted/denied).
    ws.fireMessage({
      type: "readFileResult",
      requestId: readOf("/rootA/vanished.txt"),
      path: "/rootA/vanished.txt",
      offset: 0,
      error: "not found: /rootA/vanished.txt",
    });
    await tick();
    // editor-core: the restored complete read lands EDITABLE (the data-line
    // seam carries into the editor layer); the vanished tab next door still
    // renders the viewer's verbatim error.
    expect(els(".editor-line").map((r) => r.getAttribute("data-line"))).toEqual(["1", "2"]);
    // The errored tab is one click away and renders the verbatim error --
    // no hang, no wedge, the pane keeps operating.
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    expect(el(".file-view-error").textContent).toBe("not found: /rootA/vanished.txt");
    expect(el("#workbench-toggle").getAttribute("aria-expanded")).toBe("true");
  });

  it("a corrupt stored record is invisible to the boot line: seed leaves the store at zero tabs, silently", () => {
    session.set(WORKBENCH_TABS_KEY, "{not json");
    seedWorkbenchStoreFromStorage();
    expect(workbenchStore.get()).toEqual({ tabs: [], activeId: null });
  });
});


// ── Read stall escape (real app wiring) ─────────────────────────────────────
// A restored tab's first page is dispatched at attach -- mdpreview included.
// A read that never answers lands the honest error row with Retry after
// READ_STALL_MS (Retry re-sends the read); a read that answers on the first
// try never flashes it.

describe("read stall escape (real app wiring)", () => {
  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };
  /** The attach-time dispatch point by hand: a fresh sessionCreated is what
   *  the wire delivers when the session attaches. */
  const reattach = async (): Promise<void> => {
    ws.fireMessage({
      type: "sessionCreated",
      sessionId: SID,
      profile: "manager",
      title: null,
      currentModel: "m1",
      models: ["m1", "m2"],
      sttEnabled: true,
    });
    await tick();
  };

  afterEach(async () => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
    if (document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  });

  it("a restored mdpreview tab gets its read at attach", async () => {
    await openPane();
    workbenchStore.open({ id: "md:/rootA/stall1.md", kind: "mdpreview", label: "stall1.md", dirty: false });
    clearSent();
    await reattach();
    const read = sent<{ requestId: number; path: string }>("readFile").find((r) => r.path === "/rootA/stall1.md");
    expect(read).toBeTruthy();
  });

  it("a read that never answers shows the error row; Retry re-sends the read", async () => {
    await openPane();
    workbenchStore.open({ id: "md:/rootA/stall2.md", kind: "mdpreview", label: "stall2.md", dirty: false });
    clearSent();
    await reattach();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/stall2.md");
    // Nothing answers: after the bounded wait the body owns the escape.
    await sleep(READ_STALL_MS + 100);
    expect(els(".file-view-error")[0]!.textContent).toContain("read did not answer");
    expect(el(".md-preview-retry")!.textContent).toBe("Retry");
    clearSent();
    el(".md-preview-retry")!.click();
    await tick();
    const retry = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(retry.path).toBe("/rootA/stall2.md");
    expect(retry.requestId).not.toBe(req.requestId);
  });

  it("a read that answers on the first try never shows the error row", async () => {
    await openPane();
    workbenchStore.open({ id: "/rootA/stall3.txt", kind: "file", label: "stall3.txt", dirty: false });
    clearSent();
    await reattach();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe("/rootA/stall3.txt");
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path: "/rootA/stall3.txt", content: "hello\n" });
    await tick();
    expect(document.querySelector(".file-view-error")).toBeNull();
    expect(document.querySelector(".file-view-retry")).toBeNull();
  });
});