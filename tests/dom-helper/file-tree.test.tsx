/// <reference lib="dom" />
// DOM tests for the workspace file tree (files/tree.tsx) on the dom-helper:
// the pure op doctrine (lazy expand fetches once then serves the cache,
// open/refresh re-requests, stale requestIds drop as the SAME state object),
// verbatim rendering of the server's honest error text, symlink rows, and
// the row events (click opens / right-click hands the path to the app's
// ContextMenu). Plus the tab-level pins: the "file" tab id IS the path, so
// opening the same path twice yields ONE tab (openTab idempotence), and the
// workbench body switch paints the two new kinds.

import { describe, it, expect, afterEach } from "bun:test";
import {
  FileTree,
  emptyFileTree,
  openFileTree,
  attachOpensTree,
  revealDir,
  revealActiveFile,
  toggleDir,
  applyListDir,
  refreshTreeDir,
  expandListedDir,
  forgetTreePath,
  fileTreeMenuPlan,
  filesTab,
  FILES_TAB_ID,
  FILE_TREE_EXPANDED_STORAGE_KEY,
  type FileTreeState,
  type TreeFetch,
} from "@extensions/webui/ui/files/tree.tsx";
import { WorkbenchPanel } from "@extensions/webui/ui/files/workbench.tsx";
import { createWorkbenchStore } from "@extensions/webui/ui/files/workbench-state.ts";
import type { DirEntryWire, ListDirResultWire } from "@extensions/websocket/protocol.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

let current: Mounted | null = null;

function entry(name: string, isDir = false, extra: Partial<DirEntryWire> = {}): DirEntryWire {
  return { name, path: `/rootA/${name}`, isDir, ...extra };
}

function treeWith(over: Partial<FileTreeState> = {}): FileTreeState {
  return { ...emptyFileTree(), ...over };
}

function renderTree(props: Partial<Parameters<typeof FileTree>[0]> = {}): HTMLElement {
  const host = document.createElement("div");
  current = mount(
    <FileTree
      tree={props.tree ?? emptyFileTree()}
      onToggleDir={props.onToggleDir ?? noop}
      onOpenFile={props.onOpenFile ?? noop}
      onOpenFilePermanent={props.onOpenFilePermanent}
      onPreviewMarkdown={props.onPreviewMarkdown}
      onRefresh={props.onRefresh ?? noop}
      onContextMenu={props.onContextMenu ?? noop}
    />,
    host as unknown as DomNode,
  );
  return host.querySelector(".file-tree") as unknown as HTMLElement;
}

afterEach(() => {
  current?.unmount();
  current = null;
  // Expansion memory: never leak a window.sessionStorage / localStorage stub
  // into the next test (file-tree persists seeded state at emptyFileTree()).
  const w = window as unknown as Record<string, unknown>;
  delete w.sessionStorage;
  delete w.localStorage;
});

// ── Storage stubs (chat.ts guard: the tree reads sessionStorage on window) ──

/** Map-backed window.sessionStorage; returns the map for direct pinning. */
function fakeSession(): Map<string, string> {
  const map = new Map<string, string>();
  (window as unknown as Record<string, unknown>).sessionStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
  return map;
}

const text = (el: Element | null): string => el?.textContent ?? "";
const click = (el: Element | null): void => (el as unknown as HTMLElement).click();
const contextEvent = (el: Element, type = "contextmenu", key?: string): boolean =>
  // No preventDefault on the payload: dom-helper's Object.assign would shadow
  // DEvent.preventDefault and the "was it prevented?" return flips to a lie.
  (el as unknown as HTMLElement).dispatchEvent({
    type,
    key,
    currentTarget: el,
    clientX: 10,
    clientY: 10,
  } as unknown as Event);

// ── Pure ops: laziness, cache, re-request, stale drop ───────────────────────

describe("file tree state ops", () => {
  it("open requests the roots with no path; refresh bumps ids and replaces the pending map", () => {
    const { state, fetches } = openFileTree(emptyFileTree());
    expect(fetches).toEqual([{ requestId: 1 }]);
    expect(state.roots?.status).toBe("loading");
    expect(state.pending).toEqual({ "1": "" });
    const again = openFileTree(state);
    expect(again.fetches).toEqual([{ requestId: 2 }]);
    // The previous in-flight id is GONE from pending: its reply is stale.
    expect(again.state.pending["1"]).toBeUndefined();
  });

  it("attachOpensTree: a restored rail opens an UNLISTED tree; nothing else fires", () => {
    expect(attachOpensTree(emptyFileTree(), true)).toBe(true);
    // Roots already minted (tab loop's open, or a listed session): silent.
    const opened = openFileTree(emptyFileTree()).state;
    expect(attachOpensTree(opened, true)).toBe(false);
    const listed = treeWith({ roots: { status: "ok", entries: [] } });
    expect(attachOpensTree(listed, true)).toBe(false);
    expect(attachOpensTree(emptyFileTree(), false)).toBe(false);
  });

  it("open re-requests every EXPANDED dir and re-arms them as loading", () => {
    let s = treeWith({
      expanded: { "/rootA/sub": true, "/rootA/docs": true },
      dirs: { "/rootA/sub": { status: "ok", entries: [entry("x.txt")] } },
    });
    const { state, fetches } = openFileTree(s);
    expect(fetches).toEqual([
      { requestId: 1 },
      { requestId: 2, path: "/rootA/sub" },
      { requestId: 3, path: "/rootA/docs" },
    ]);
    expect(state.dirs["/rootA/sub"]?.status).toBe("loading");
  });

  it("lazy expansion: the FIRST expand fetches, the reply caches, re-expanding serves the cache", () => {
    const s0 = treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } });
    const { state: s1, fetch } = toggleDir(s0, "/rootA");
    expect(fetch).toEqual({ requestId: 1, path: "/rootA" });
    // A second click while the request is in flight fetches nothing new
    // (it just collapses; the pending request stays in the map and its
    // reply will land in the cache anyway).
    const { state: s1b, fetch: fetchAgain } = toggleDir(s1, "/rootA");
    expect(fetchAgain).toBeNull();
    expect(s1b.expanded["/rootA"]).toBeUndefined(); // collapse drops the key
    // The reply lands; collapse then re-expand serves the cache (no fetch).
    const replied = applyListDir(s1, 1, {
      type: "listDirResult",
      requestId: 1,
      path: "/rootA",
      entries: [entry("sub", true)],
    });
    const { state: s2 } = toggleDir(replied, "/rootA"); // collapse
    const { state: s3, fetch: fetch3 } = toggleDir(s2, "/rootA"); // expand again
    expect(fetch3).toBeNull();
    expect(s3.dirs["/rootA"]?.entries.map((e) => e.name)).toEqual(["sub"]);
  });

  it("an ERRORED dir re-fetches on the next expand (the tree must not stick on a stale refusal)", () => {
    const s0 = treeWith({
      dirs: { "/rootA": { status: "error", entries: [], error: "permission denied: /rootA" } },
    });
    const { state, fetch } = toggleDir(s0, "/rootA");
    expect(fetch).toEqual({ requestId: 1, path: "/rootA" });
    expect(state.dirs["/rootA"]?.status).toBe("loading");
    expect(state.expanded["/rootA"]).toBe(true);
  });

  it("stale requestIds drop: unknown ids and undefined return the SAME state object", () => {
    const { state } = openFileTree(emptyFileTree());
    const canned: ListDirResultWire = { type: "listDirResult", requestId: 1, roots: [] };
    expect(applyListDir(state, undefined, canned)).toBe(state);
    expect(applyListDir(state, 999, canned)).toBe(state);
    const applied = applyListDir(state, 1, { type: "listDirResult", requestId: 1, roots: [{ name: "rootA", path: "/rootA" }] });
    expect(applied.roots?.status).toBe("ok");
    // The consumed id is out of pending: a redelivered reply cannot rewrite.
    expect(applyListDir(applied, 1, canned)).toBe(applied);
  });

  it("the error reply rides the dir slot verbatim; the truncated flag rides", () => {
    const s0 = treeWith();
    const { state } = toggleDir(s0, "/rootA");
    const errored = applyListDir(state, 1, {
      type: "listDirResult",
      requestId: 1,
      path: "/rootA",
      error: "Symlink escape rejected: link-etc",
    });
    expect(errored.dirs["/rootA"]).toEqual({
      status: "error",
      entries: [],
      error: "Symlink escape rejected: link-etc",
    });
    const capped = applyListDir(state, 1, {
      type: "listDirResult",
      requestId: 1,
      path: "/rootA",
      entries: [entry("a")],
      truncated: true,
    });
    expect(capped.dirs["/rootA"]?.truncated).toBe(true);
  });

  it("revealDir expands the whole ancestor chain + the dir, re-runs the open machinery, marks the selection", () => {
    const { state, fetches } = revealDir(emptyFileTree(), "/rootA/runs/run-9");
    // Selection rides; the exact chain is expanded (root + ancestors + self).
    expect(state.selected).toBe("/rootA/runs/run-9");
    expect(Object.keys(state.expanded).sort()).toEqual([
      "/rootA",
      "/rootA/runs",
      "/rootA/runs/run-9",
    ]);
    // The fetches are exactly what opening a tree with those expansions mints.
    expect(fetches).toEqual([
      {}, // roots (no path)
      { path: "/rootA" },
      { path: "/rootA/runs" },
      { path: "/rootA/runs/run-9" },
    ].map((f, i) => ({ requestId: i + 1, ...f })));
  });

  it("revealDir is additive: existing expansions survive, repeated slashes and a relative path expand nothing bogus", () => {
    const base = treeWith({ expanded: { "/rootA/docs": true } });
    const { state } = revealDir(base, "/rootA//runs/run-9/");
    expect(state.expanded["/rootA/docs"]).toBe(true);
    expect(state.expanded["/rootA/runs"]).toBe(true);
    expect(state.expanded["/rootA/runs/run-9"]).toBe(true);
    expect(state.expanded[""]).toBeUndefined();
    const rel = revealDir(emptyFileTree(), "relative/dir");
    expect(rel.state.selected).toBe("relative/dir");
    // No leading slash: nothing new expands (the row can only come from a
    // root anyway; the roots reply prunes anything that lists outside).
    expect(Object.keys(rel.state.expanded)).toEqual([]);
  });

  it("revealActiveFile expands the ancestor chain, marks activePath, and fetches ONLY dirs with no live listing", () => {
    const s = treeWith({
      roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
      dirs: { "/rootA": { status: "ok", entries: [{ name: "sub", path: "/rootA/sub", isDir: true }] } },
    });
    const { state, fetches } = revealActiveFile(s, "/rootA/sub/deep/f.ts");
    expect(state.activePath).toBe("/rootA/sub/deep/f.ts");
    expect(Object.keys(state.expanded).sort()).toEqual(["/rootA", "/rootA/sub", "/rootA/sub/deep"]);
    // The cached-ok /rootA serves without a re-request; the two unknowns
    // mint exactly one listDir each (NO roots request: a tab change is not
    // a tree open).
    expect(fetches).toEqual([
      { requestId: 1, path: "/rootA/sub" },
      { requestId: 2, path: "/rootA/sub/deep" },
    ]);
    expect(state.pending).toEqual({ "1": "/rootA/sub", "2": "/rootA/sub/deep" });
    expect(state.dirs["/rootA/sub"]!.status).toBe("loading");
    expect(state.dirs["/rootA"]).toBe(s.dirs["/rootA"]); // the ok cache rides untouched
  });

  it("revealActiveFile re-fetches an errored ancestor, rides a loading one, and a relative path marks only", () => {
    const s = treeWith({
      expanded: { "/rootA": true },
      dirs: {
        "/rootA": { status: "error", entries: [], error: "nope" },
        "/rootA/sub": { status: "loading", entries: [] },
      },
      pending: { "7": "/rootA/sub" },
      seq: 7,
    });
    const { state, fetches } = revealActiveFile(s, "/rootA/sub/f.ts");
    expect(fetches).toEqual([{ requestId: 8, path: "/rootA" }]); // error retries; loading rides
    expect(state.pending["7"]).toBe("/rootA/sub"); // the in-flight request survives
    const rel = revealActiveFile(emptyFileTree(), "rel/f.ts");
    expect(rel.state.activePath).toBe("rel/f.ts");
    expect(rel.state.expanded).toEqual({});
    expect(rel.fetches).toEqual([]);
  });

  it("revealActiveFile's expansions land in the sessionStorage memory", () => {
    const map = fakeSession();
    revealActiveFile(emptyFileTree(), "/rootA/sub/f.ts");
    expect(JSON.parse(map.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA", "/rootA/sub"]);
  });
});

// ── Rendering ────────────────────────────────────────────────────────────────

describe("file tree rendering", () => {
  it("roots render as top rows; clicking a root toggles by its ABSOLUTE path", () => {
    let toggled = "";
    const root = renderTree({
      tree: treeWith({
        roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }, { name: "rootB", path: "/rootB" }] },
      }),
      onToggleDir: (p) => {
        toggled = p;
      },
    });
    const rows = Array.from(root.querySelectorAll(".ft-root")) as unknown as HTMLElement[];
    expect(rows.map((r) => text(r.querySelector(".ft-name")))).toEqual(["rootA", "rootB"]);
    click(rows[0]!.querySelector(".ft-row-btn"));
    expect(toggled).toBe("/rootA");
  });

  it("the REVEALED dir's row carries the ft-selected class + aria-current (roots and nested rows alike)", () => {
    const root = renderTree({
      tree: treeWith({
        roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
        selected: "/rootA/sub",
        expanded: { "/rootA": true },
        dirs: { "/rootA": { status: "ok", entries: [{ name: "sub", path: "/rootA/sub", isDir: true }] } },
      }),
    });
    const sel = root.querySelector(".ft-selected") as unknown as HTMLElement;
    expect(sel).toBeTruthy();
    expect(sel.getAttribute("data-path")).toBe("/rootA/sub");
    expect(sel.getAttribute("aria-current")).toBe("true");
    // No reveal: no row is marked.
    const plain = renderTree({
      tree: treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } }),
    });
    expect(plain.querySelector(".ft-selected")).toBeNull();
  });

  it("the ACTIVE file's row carries ft-active-file + aria-current=location (the reveal marker stays distinct)", () => {
    const root = renderTree({
      tree: treeWith({
        roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
        expanded: { "/rootA": true },
        activePath: "/rootA/f.ts",
        selected: "/rootA/other",
        dirs: {
          "/rootA": {
            status: "ok",
            entries: [
              { name: "other", path: "/rootA/other", isDir: true },
              { name: "f.ts", path: "/rootA/f.ts", isDir: false, size: 2 },
            ],
          },
        },
      }),
    });
    const active = root.querySelector(".ft-active-file") as unknown as HTMLElement;
    expect(active.getAttribute("data-path")).toBe("/rootA/f.ts");
    expect(active.getAttribute("aria-current")).toBe("location");
    // The reveal row keeps its own marker; the two never collapse into one.
    const sel = root.querySelector(".ft-selected") as unknown as HTMLElement;
    expect(sel.getAttribute("data-path")).toBe("/rootA/other");
    expect(sel.getAttribute("aria-current")).toBe("true");
    // No active file: no row wears the location marker.
    const plain = renderTree({
      tree: treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } }),
    });
    expect(plain.querySelector(".ft-active-file")).toBeNull();
  });

  it("empty roots answer honestly; loading states render", () => {
    const root = renderTree({ tree: treeWith({ roots: { status: "ok", entries: [] } }) });
    expect(text(root.querySelector(".ft-note"))).toContain("No configured workspace roots");
    const loading = renderTree({ tree: treeWith({ roots: { status: "loading", entries: [] } }) });
    expect(text(loading.querySelector(".ft-loading"))).toContain("Listing");
  });

  it("expanded dir states: loading line, server error VERBATIM, entries + truncated note", () => {
    const mk = (dir: FileTreeState["dirs"][string]): HTMLElement =>
      renderTree({
        tree: treeWith({
          roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
          expanded: { "/rootA": true },
          dirs: { "/rootA": dir },
        }),
      });
    expect(text(mk({ status: "loading", entries: [] }).querySelector(".ft-loading"))).toContain("Listing");
    const errored = mk({ status: "error", entries: [], error: "not found: /gone" });
    expect(text(errored.querySelector(".ft-error"))).toBe("not found: /gone");
    const capped = mk({ status: "ok", entries: [entry("a.txt")], truncated: true });
    expect(text(capped.querySelector(".ft-note"))).toContain("truncated");
  });

  it("clicking a FILE row opens the path; dir rows toggle; symlink rows flag themselves", () => {
    let opened = "";
    let toggled = "";
    const root = renderTree({
      tree: treeWith({
        roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
        expanded: { "/rootA": true },
        dirs: {
          "/rootA": {
            status: "ok",
            entries: [entry("sub", true), entry("secret.txt"), entry("link-etc", false, { isSymlink: true })],
          },
        },
      }),
      onOpenFile: (p) => {
        opened = p;
      },
      onToggleDir: (p) => {
        toggled = p;
      },
    });
    const rows = Array.from(root.querySelectorAll(".ft-file")) as unknown as HTMLElement[];
    expect(rows).toHaveLength(2); // a plain file and a symlink row (links are not dirs)
    click(rows[0]!.querySelector(".ft-row-btn"));
    expect(opened).toBe("/rootA/secret.txt");
    click(root.querySelector(".ft-dir .ft-row-btn"));
    expect(toggled).toBe("/rootA/sub");
    const link = root.querySelector('[data-path="/rootA/link-etc"]')!;
    expect(link.querySelector(".ft-symlink")).toBeTruthy();
    expect(link.querySelector(".ft-row-btn")!.getAttribute("title")).toContain("target not resolved");
  });

  it("double-click on a FILE row hands the path to onOpenFilePermanent; dir rows and the unwired tree carry no such event", () => {
    const clicked: string[] = [];
    const promoted: string[] = [];
    const toggled: string[] = [];
    const mk = (wired: boolean): HTMLElement =>
      renderTree({
        tree: treeWith({
          roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
          expanded: { "/rootA": true },
          dirs: { "/rootA": { status: "ok", entries: [entry("sub", true), entry("a.txt")] } },
        }),
        onOpenFile: (p) => clicked.push(p),
        onToggleDir: (p) => toggled.push(p),
        ...(wired ? { onOpenFilePermanent: (p: string) => promoted.push(p) } : {}),
      });

    // Wired: the file row's double-click promotes ITS path.
    const root = mk(true);
    const fileRow = root.querySelector('[data-path="/rootA/a.txt"] .ft-row-btn')!;
    fileRow.dispatchEvent({ type: "dblclick", currentTarget: fileRow } as unknown as Event);
    expect(promoted).toEqual(["/rootA/a.txt"]);
    expect(clicked).toEqual([]); // a dblclick never rides the click wire here
    // Dir rows: no promote wire.
    const dirRow = root.querySelector('[data-path="/rootA/sub"] .ft-row-btn')!;
    dirRow.dispatchEvent({ type: "dblclick", currentTarget: dirRow } as unknown as Event);
    expect(promoted).toEqual(["/rootA/a.txt"]);
    expect(toggled).toEqual([]);
    // Unwired: no onDblclick lands on the DOM at all.
    const bare = mk(false);
    const bareBtn = bare.querySelector('[data-path="/rootA/a.txt"] .ft-row-btn')!;
    expect((bareBtn as unknown as Record<string, unknown>).ondblclick ?? bareBtn.getAttribute("ondblclick")).toBeFalsy();
  });

  it("right-click and Menu/Shift+F10 hand (event, path, rowEl, KIND) to the app's menu", () => {
    const seen: string[] = [];
    const root = renderTree({
      tree: treeWith({
        roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
        expanded: { "/rootA": true },
        dirs: {
          "/rootA": {
            status: "ok",
            entries: [
              { name: "sub", path: "/rootA/sub", isDir: true },
              { name: "f.txt", path: "/rootA/f.txt", isDir: false },
            ],
          },
        },
      }),
      onContextMenu: (e, path, _el, kind) => {
        seen.push(`${e.type}:${path}:${kind}`);
      },
    });
    const rowBtn = root.querySelector(".ft-root .ft-row-btn")!;
    expect(contextEvent(rowBtn)).toBe(false); // prevented
    contextEvent(rowBtn, "keydown", "ContextMenu");
    contextEvent(rowBtn, "keydown", "x"); // strangers pass
    expect(seen).toEqual(["contextmenu:/rootA:root", "keydown:/rootA:root"]);
    // Nested rows carry their own kind (dir vs file).
    contextEvent(root.querySelector('.ft-dir[data-path="/rootA/sub"] .ft-row-btn')!);
    contextEvent(root.querySelector('.ft-file .ft-row-btn')!);
    expect(seen.slice(2)).toEqual(["contextmenu:/rootA/sub:dir", "contextmenu:/rootA/f.txt:file"]);
  });

  it("Refresh: glyph-only button (title + aria-label carry it) re-issues", () => {
    let refreshes = 0;
    const root = renderTree({ onRefresh: () => refreshes++ });
    const btn = root.querySelector(".file-reload-btn")!;
    expect(text(btn)).toBe(""); // glyph-only: no text label
    expect(btn.getAttribute("aria-label")).toBe("Refresh");
    expect(btn.getAttribute("title")).toBe("Re-list the roots and every expanded directory");
    expect(btn.querySelector("svg.file-reload-glyph[aria-hidden='true']")).toBeTruthy();
    click(btn);
    expect(refreshes).toBe(1);
  });

  it("the Refresh click drives the exact same frames: roots + every expanded dir, fresh ids", () => {
    let s = treeWith({ expanded: { "/rootA/sub": true } });
    let frames: TreeFetch[] = [];
    const root = renderTree({
      tree: s,
      onRefresh: () => {
        const r = openFileTree(s);
        s = r.state;
        frames = r.fetches;
      },
    });
    click(root.querySelector(".file-reload-btn"));
    expect(frames).toEqual([{ requestId: 1 }, { requestId: 2, path: "/rootA/sub" }]);
  });
});

// ── Tab identity + the workbench body switch ─────────────────────────────────

describe("file tabs on the workbench", () => {
  it('the "files" tab id keys the root list; a "file" tab id IS its path, so opening the same path twice yields ONE tab', () => {
    const store = createWorkbenchStore();
    store.open(filesTab());
    store.open(filesTab());
    expect(store.get().tabs).toHaveLength(1);
    expect(store.get().tabs[0]!.id).toBe(FILES_TAB_ID);
    expect(store.get().tabs[0]!.kind).toBe("files");

    store.open({ id: "/rootA/a.txt", kind: "file", label: "a.txt", dirty: false });
    store.open({ id: "/rootA/a.txt", kind: "file", label: "a.txt", dirty: false });
    expect(store.get().tabs).toHaveLength(2); // files + a.txt, never a dup
    expect(store.get().activeId).toBe("/rootA/a.txt");
  });

  const panelHarness = (store: ReturnType<typeof createWorkbenchStore>) => {
    const host = document.createElement("div");
    const wire = {
      tree: treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } }),
      onToggleDir: noop,
      onOpenFile: noop,
      onRefresh: noop,
      onContextMenu: noop,
    };
    const mounted = mount(
      <WorkbenchPanel
        collapsed={false}
        width={420}
        min={320}
        max={900}
        state={store.get()}
        onActivate={(id) => store.activate(id)}
        onCloseTab={(id) => store.close(id)}
        onResizeStart={noop as never}
        onResizeMove={noop as never}
        onResizeEnd={noop as never}
        onResizeKey={noop as never}
        onResizeReset={noop as never}
        fileTree={wire}
        fileViews={{ views: {}, onReload: noop, onMore: noop }}
        onOpenFiles={() => store.open(filesTab())}
      />,
      host as unknown as DomNode,
    );
    current?.unmount();
    current = mounted;
    return host;
  };

  it("zero tabs: the honest line; the strip's sticky tree seat is the entry", () => {
    const store = createWorkbenchStore();
    const host = panelHarness(store);
    expect(text(host.querySelector("#workbench-empty"))).toBe("Files will open here");
    expect(host.querySelector("#workbench-open-files")).toBeNull();
    const seat = host.querySelector("#wtab-files") as HTMLElement;
    expect(seat.querySelector("svg")).toBeTruthy();
    click(seat);
    expect(store.get().tabs.map((t) => t.id)).toEqual([FILES_TAB_ID]);
  });

  it("kind dispatch: files -> the tree, file -> the viewer or its pending body, placeholder -> the untouched line", () => {
    const store = createWorkbenchStore();
    store.open(filesTab());
    store.open({ id: "/rootA/a.txt", kind: "file", label: "a.txt", dirty: false });
    store.open({ id: "old", kind: "placeholder", label: "old", dirty: false });
    const host = panelHarness(store);
    // Active is the LAST opened (placeholder) -- its body is byte-identical.
    expect(text(host.querySelector(".workbench-placeholder"))).toContain("placeholder body");
    store.activate(FILES_TAB_ID);
    const host2 = panelHarness(store);
    expect(host2.querySelector(".file-tree")).toBeTruthy();
    store.activate("/rootA/a.txt");
    const host3 = panelHarness(store);
    expect(host3.querySelector(".file-view")).toBeTruthy();
  });
});

// ── Expansion memory (sessionStorage, per tab) ──────────────────────────────

describe("file tree expansion memory", () => {
  it("no stored key: the tree starts flat and the open issues the roots frame only", () => {
    expect(emptyFileTree().expanded).toEqual({});
    const { fetches } = openFileTree(emptyFileTree());
    expect(fetches).toEqual([{ requestId: 1 }]);
  });

  it("expand persists sorted; reconstructing the state restores it and the re-request machinery lists it", () => {
    const map = fakeSession();
    const s0 = treeWith({ roots: { status: "ok", entries: [{ name: "rootB", path: "/rootB" }, { name: "rootA", path: "/rootA" }] } });
    const s1 = toggleDir(s0, "/rootB").state; // expansion order: /rootB first...
    toggleDir(s1, "/rootA"); // ...but the stored set sorts
    expect(JSON.parse(map.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA", "/rootB"]);
    // Page reload: state constructed from the store, tree opened -> the ONE
    // existing machinery (openFileTree) re-requests roots + both dirs.
    expect(emptyFileTree().expanded).toEqual({ "/rootA": true, "/rootB": true });
    const { fetches } = openFileTree(emptyFileTree());
    expect(fetches).toEqual([
      { requestId: 1 },
      { requestId: 2, path: "/rootA" },
      { requestId: 3, path: "/rootB" },
    ]);
  });

  it("collapse persists; dropping the last path removes the key outright", () => {
    const map = fakeSession();
    const s1 = toggleDir(treeWith(), "/rootA/sub").state;
    expect(JSON.parse(map.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA/sub"]);
    toggleDir(s1, "/rootA/sub");
    expect(map.has(FILE_TREE_EXPANDED_STORAGE_KEY)).toBe(false);
  });

  it("corrupt stored JSON starts flat; non-string entries drop out", () => {
    const map = fakeSession();
    map.set(FILE_TREE_EXPANDED_STORAGE_KEY, "{not json");
    expect(emptyFileTree().expanded).toEqual({});
    map.set(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify({ nope: true }));
    expect(emptyFileTree().expanded).toEqual({});
    map.set(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify(["/rootA", 7, null]));
    expect(emptyFileTree().expanded).toEqual({ "/rootA": true });
  });

  it("a stored dir that no longer lists: the server's line renders under its row, collapsible; no hang", () => {
    const map = fakeSession();
    map.set(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify(["/rootA", "/rootA/gone"]));
    const opened = openFileTree(emptyFileTree());
    expect(opened.fetches).toEqual([
      { requestId: 1 },
      { requestId: 2, path: "/rootA" },
      { requestId: 3, path: "/rootA/gone" },
    ]);
    let s = applyListDir(opened.state, 1, { type: "listDirResult", requestId: 1, roots: [{ name: "rootA", path: "/rootA" }] });
    s = applyListDir(s, 2, { type: "listDirResult", requestId: 2, path: "/rootA", entries: [entry("gone", true)] });
    s = applyListDir(s, 3, { type: "listDirResult", requestId: 3, path: "/rootA/gone", error: "not found: /rootA/gone" });
    expect(s.pending).toEqual({}); // every reply consumed: never a hang
    expect(s.expanded["/rootA/gone"]).toBe(true); // the honest error posture stays
    const root = renderTree({ tree: s });
    expect(text(root.querySelector(".ft-error"))).toBe("not found: /rootA/gone");
    // Collapsing the error row drops it from the set on the next persist.
    const { state: s2 } = toggleDir(s, "/rootA/gone");
    expect(JSON.parse(map.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA"]);
    expect(s2.expanded["/rootA/gone"]).toBeUndefined();
  });

  it("a vanished root drops from the state on the roots reply and from the store on the next persist", () => {
    const map = fakeSession();
    map.set(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify(["/gone-root", "/gone-root/sub", "/rootA"]));
    const opened = openFileTree(emptyFileTree());
    let s = applyListDir(opened.state, 1, { type: "listDirResult", requestId: 1, roots: [{ name: "rootA", path: "/rootA" }] });
    // Gone root AND its stored subpath leave the expanded map quietly...
    expect(s.expanded).toEqual({ "/rootA": true });
    // ...and the stale dir reply for the gone path cannot resurrect it.
    s = applyListDir(s, 2, { type: "listDirResult", requestId: 2, path: "/gone-root", error: "not a workspace root" });
    expect(s.expanded["/gone-root"]).toBeUndefined();
    // The store catches up on the next persist: expanding a survivor writes
    // exactly the live set (the gone paths are simply not there).
    toggleDir(s, "/rootA/sub");
    expect(JSON.parse(map.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA", "/rootA/sub"]);
  });

  it("roots are the authority: paths under a CURRENT root keep their expanded posture", () => {
    fakeSession().set(FILE_TREE_EXPANDED_STORAGE_KEY, JSON.stringify(["/rootA", "/rootA/deep/deeper"]));
    const opened = openFileTree(emptyFileTree());
    const s = applyListDir(opened.state, 1, { type: "listDirResult", requestId: 1, roots: [{ name: "rootA", path: "/rootA/" }] });
    // Trailing separator on the root path does not double up the prefix check.
    expect(s.expanded).toEqual({ "/rootA": true, "/rootA/deep/deeper": true });
  });

  it("sessionStorage only: localStorage is never written", () => {
    const calls: string[] = [];
    (window as unknown as Record<string, unknown>).localStorage = {
      getItem: () => void calls.push("get"),
      setItem: () => void calls.push("set"),
      removeItem: () => void calls.push("remove"),
    };
    fakeSession();
    const s1 = toggleDir(emptyFileTree(), "/rootA").state;
    toggleDir(s1, "/rootA");
    emptyFileTree();
    openFileTree(emptyFileTree());
    expect(calls).toEqual([]);
  });
});

// ── Post-write subtree ops + the menu plan ──────────────────────────────────

describe("post-write subtree ops", () => {
  it("refreshTreeDir re-lists ONE dir with a fresh id and touches nothing else", () => {
    const base: FileTreeState = {
      ...emptyFileTree(),
      dirs: {
        "/rootA": { status: "ok", entries: [] },
        "/rootB": { status: "ok", entries: [{ name: "keep", path: "/rootB/keep", isDir: false }] },
      },
    };
    const { state, fetch } = refreshTreeDir(base, "/rootA");
    expect(fetch).toEqual({ requestId: 1, path: "/rootA" });
    expect(state.dirs["/rootA"]!.status).toBe("loading");
    expect(state.dirs["/rootB"]).toBe(base.dirs["/rootB"]!); // untouched: same object
    expect(state.pending).toEqual({ "1": "/rootA" });
    // The reply lands through the SAME apply machinery as any listing.
    const done = applyListDir(state, 1, { type: "listDirResult", requestId: 1, path: "/rootA", entries: [] });
    expect(done.dirs["/rootA"]!.status).toBe("ok");
    expect(done.pending).toEqual({});
  });

  it("expandListedDir expands AND re-lists; the expansion persists to sessionStorage", () => {
    const store = fakeSession();
    const { state, fetch } = expandListedDir(emptyFileTree(), "/rootA");
    expect(state.expanded["/rootA"]).toBe(true);
    expect(state.dirs["/rootA"]!.status).toBe("loading");
    expect(fetch.path).toBe("/rootA");
    expect(JSON.parse(store.get(FILE_TREE_EXPANDED_STORAGE_KEY)!)).toEqual(["/rootA"]);
  });

  it("forgetTreePath drops the path AND its subtree (cache + expansion + selection); unrelated dirs ride", () => {
    const base: FileTreeState = {
      ...emptyFileTree(),
      dirs: {
        "/rootA": { status: "ok", entries: [] },
        "/rootA/deep": { status: "ok", entries: [] },
        "/other": { status: "ok", entries: [] },
      },
      expanded: { "/rootA": true, "/rootA/deep": true, "/other": true },
      selected: "/rootA/deep/x.txt",
    };
    const s = forgetTreePath(base, "/rootA");
    expect(s.dirs).toEqual({ "/other": base.dirs["/other"]! });
    expect(s.expanded).toEqual({ "/other": true });
    expect(s.selected).toBeNull(); // the selection pointed inside the dead subtree
    // No-op: a path the tree holds nothing for returns the SAME object.
    expect(forgetTreePath(s, "/ghost")).toBe(s);
  });
});

describe("fileTreeMenuPlan", () => {
  it("root rows create+upload+copy only; dir rows add rename/delete; file rows swap the create pair for download", () => {
    expect(fileTreeMenuPlan("root").map((i) => i.id)).toEqual(["newFile", "newFolder", "upload", "copyPath"]);
    expect(fileTreeMenuPlan("dir").map((i) => i.id)).toEqual(["newFile", "newFolder", "upload", "rename", "copyPath", "delete"]);
    expect(fileTreeMenuPlan("file").map((i) => i.id)).toEqual(["rename", "download", "copyPath", "delete"]);
    // Delete is the danger item and it rides LAST in every grammar.
    for (const kind of ["root", "dir", "file"] as const) {
      const plan = fileTreeMenuPlan(kind);
      const dangers = plan.filter((i) => i.danger).map((i) => i.id);
      expect(dangers.length <= 1).toBe(true);
      if (dangers.length === 1) expect(plan[plan.length - 1]!.id).toBe("delete");
    }
  });
});

// ── WAI tree pattern: roles, positions, arrow grammar (audit A2) ───────────

describe("file tree treeitem roles and arrow keys", () => {
  const openTree = (): FileTreeState =>
    treeWith({
      roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
      expanded: { "/rootA": true },
      dirs: {
        "/rootA": { status: "ok", entries: [entry("a.txt"), entry("b.txt")], truncated: false },
      },
    });

  const key = (el: Element, k: string): void => {
    el.dispatchEvent({ type: "keydown", key: k, currentTarget: el, preventDefault: () => {} } as unknown as Event);
  };

  it("rows are treeitems with level/posinset/setsize; dirs carry aria-expanded; children sit in a group", () => {
    const host = renderTree({ tree: openTree() });
    const root = host.querySelector(".ft-root")!;
    expect(root.getAttribute("role")).toBe("treeitem");
    expect(root.getAttribute("aria-level")).toBe("1");
    expect(root.getAttribute("aria-posinset")).toBe("1");
    expect(root.getAttribute("aria-setsize")).toBe("1");
    expect(root.getAttribute("aria-expanded")).toBe("true");
    const group = host.querySelector(".ft-children")!;
    expect(group.getAttribute("role")).toBe("group");
    const kids = Array.from(group.querySelectorAll(".ft-row"));
    expect(kids.map((k) => k.getAttribute("role"))).toEqual(["treeitem", "treeitem"]);
    expect(kids[0]!.getAttribute("aria-level")).toBe("2");
    expect(kids[0]!.getAttribute("aria-posinset")).toBe("1");
    expect(kids[1]!.getAttribute("aria-posinset")).toBe("2");
    expect(kids[0]!.getAttribute("aria-setsize")).toBe("2");
    expect(kids[0]!.getAttribute("aria-expanded")).toBeNull(); // files never claim it
  });

  it("a collapsed dir answers aria-expanded=false and no group", () => {
    const host = renderTree({ tree: treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } }) });
    expect(host.querySelector(".ft-root")!.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".ft-children")).toBeNull();
  });

  it("Up/Down walk visible rows; Right expands a collapsed dir; Left collapses or climbs", () => {
    const toggled: string[] = [];
    const host = renderTree({ tree: openTree(), onToggleDir: (p) => toggled.push(p) });
    document.body.appendChild(host.parentElement!); // focus needs a connected tree
    const btns = Array.from(host.querySelectorAll<HTMLButtonElement>(".ft-row-btn"));
    expect(btns).toHaveLength(3);
    btns[0]!.focus();
    key(btns[0]!, "ArrowDown");
    expect(document.activeElement).toBe(btns[1]!);
    key(btns[1]!, "ArrowUp");
    expect(document.activeElement).toBe(btns[0]!);
    key(btns[0]!, "ArrowLeft"); // expanded root: collapse
    expect(toggled).toEqual(["/rootA"]);
    key(btns[2]!, "ArrowLeft"); // file row: climb to the parent
    expect(document.activeElement).toBe(btns[0]!);
    const host2 = renderTree({
      tree: treeWith({ roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] } }),
      onToggleDir: (p) => toggled.push(p),
    });
    key(host2.querySelector<HTMLButtonElement>(".ft-row-btn")!, "ArrowRight"); // collapsed: expand
    expect(toggled).toEqual(["/rootA", "/rootA"]);
    host.parentElement!.remove();
  });
});

describe("the hover eye (markdown rows)", () => {
  const listed = treeWith({
    roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
    expanded: { "/rootA": true },
    dirs: {
      "/rootA": {
        status: "ok",
        entries: [entry("notes.md"), entry("code.ts"), entry("sub", true)],
      },
    },
  });

  it("the eye rides .md file rows and NOT .ts rows or dirs", () => {
    const root = renderTree({ tree: listed, onPreviewMarkdown: () => {} });
    const md = root.querySelector('.ft-row[data-path="/rootA/notes.md"] .ft-preview-eye');
    const ts = root.querySelector('.ft-row[data-path="/rootA/code.ts"] .ft-preview-eye');
    const dir = root.querySelector('.ft-row[data-path="/rootA/sub"] .ft-preview-eye');
    expect(md).toBeTruthy();
    expect(ts).toBeNull();
    expect(dir).toBeNull();
    // The eye is a SIBLING of the row button, never nested inside it (the
    // dom-helper nodes lack closest(); the parent check says the same).
    expect(md!.parentElement!.classList.contains("ft-row")).toBe(true);
    expect(md!.parentElement!.querySelector(".ft-row-btn")).toBeTruthy();
  });

  it("clicking the eye opens the path's preview through the wire", () => {
    const seen: string[] = [];
    const root = renderTree({ tree: listed, onPreviewMarkdown: (p) => seen.push(p) });
    click(root.querySelector('.ft-row[data-path="/rootA/notes.md"] .ft-preview-eye'));
    expect(seen).toEqual(["/rootA/notes.md"]);
  });

  it("no wire: no eye on any row (the shell stays byte-identical unwired)", () => {
    const root = renderTree({ tree: listed });
    expect(root.querySelector(".ft-preview-eye")).toBeNull();
  });
});
