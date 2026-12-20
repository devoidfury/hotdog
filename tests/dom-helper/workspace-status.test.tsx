/// <reference lib="dom" />
// Tests for the workspace-status client half (files/status.ts) on the
// file-tree/workbench harness pattern: the pure join/propagate ops, the
// push/transport bridge (ingest, requestId-correlated blob reads, the
// bump), the frames through the REAL chat controller, and the badge/tab
// projections. The negative pins ride here: no workspaceStatus frame ever
// seen and no transport ⇒ ZERO frames of our own on the wire (the bumps and
// blob reads gate; no mock.module), and the no-status tree/tab DOM strings
// equal the PRE-FEATURE goldens below, rendered from the pre-status
// renderers with the same fixtures (the literals are the record).

import { describe, it, expect, afterEach } from "bun:test";
import {
  attachStatusTransport,
  buildStatusJoin,
  bumpStatusRefresh,
  ingestWorkspaceStatus,
  requestBaseBlob,
  resolveWorkspaceBlob,
  statusJoinAtom,
  statusLookup,
} from "@extensions/webui/ui/files/status.ts";
import { FileTree, emptyFileTree, type FileTreeState } from "@extensions/webui/ui/files/tree.tsx";
import { WorkbenchPanel } from "@extensions/webui/ui/files/workbench.tsx";
import { openTab, emptyWorkbenchState, type WorkbenchTabState } from "@extensions/webui/ui/files/workbench-state.ts";
import { createChat, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { setToken } from "@extensions/webui/ui/session.ts";
import { FakeWebSocket, useFakeWebSocket } from "../dom-helper/index.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";
import { readFileSync, readdirSync } from "node:fs";

const noop = (): void => {};

let current: Mounted | null = null;

afterEach(() => {
  current?.unmount();
  current = null;
  chat?.disconnect();
  chat = null;
  // The module atoms + the transport bridge are shared across tests (SPA
  // doctrine): every test detaches what it attached.
  attachStatusTransport(null);
  statusJoinAtom(null);
  setToken(null);
  const w = window as unknown as Record<string, unknown>;
  delete w.sessionStorage;
  delete w.localStorage;
});

// ── Pre-feature DOM goldens (the shipped renderers, rendered before this
//    feature existed, with the exact fixtures below). The tab golden's file
//    tab carries the full-path hover title (that feature postdates the
//    goldens and is the strip's current intended shape); the status feature
//    must still add nothing to either.

const TREE_GOLDEN = `<div class="file-tree" role="tree" aria-label="Workspace files"><div class="ft-header"><span class="ft-header-label">Workspace</span><span class="ft-header-actions"><button type="button" class="icon-btn file-reload-btn" title="Re-list the roots and every expanded directory" aria-label="Refresh"><svg viewbox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="file-reload-glyph"><path d="M23 4v6h-6M20.49 15a9 9 0 1 1-2.13-9.36L23 10"></path></svg></button><!----></span></div><!----><!----><div class="ft-row ft-root" data-path="/rootA" data-depth="0" role="treeitem" aria-level="1" aria-posinset="1" aria-setsize="1" aria-expanded="true"><button type="button" class="ft-row-btn" title="/rootA"><span class="ft-caret" aria-hidden="true">▾</span><span class="ft-name">rootA</span></button><div class="ft-children" role="group"><div class="ft-row ft-dir" data-path="/rootA/src" data-depth="1" role="treeitem" aria-level="2" aria-posinset="1" aria-setsize="5" aria-expanded="true"><button type="button" class="ft-row-btn" title="/rootA/src"><span class="ft-caret" aria-hidden="true">▾</span><span class="ft-name">src</span><!----></button><div class="ft-children" role="group"><div class="ft-row ft-file" data-path="/rootA/src/deep.ts" data-depth="2" role="treeitem" aria-level="3" aria-posinset="1" aria-setsize="1"><button type="button" class="ft-row-btn" title="/rootA/src/deep.ts (7 bytes)"><span class="ft-caret" aria-hidden="true">·</span><span class="ft-name">deep.ts</span><!----></button><!----></div><!----></div></div><div class="ft-row ft-dir" data-path="/rootA/fresh" data-depth="1" role="treeitem" aria-level="2" aria-posinset="2" aria-setsize="5" aria-expanded="false"><button type="button" class="ft-row-btn" title="/rootA/fresh"><span class="ft-caret" aria-hidden="true">▸</span><span class="ft-name">fresh</span><!----></button><!----></div><div class="ft-row ft-file" data-path="/rootA/f.ts" data-depth="1" role="treeitem" aria-level="2" aria-posinset="3" aria-setsize="5"><button type="button" class="ft-row-btn" title="/rootA/f.ts (2 bytes)"><span class="ft-caret" aria-hidden="true">·</span><span class="ft-name">f.ts</span><!----></button><!----></div><div class="ft-row ft-file" data-path="/rootA/gone.txt" data-depth="1" role="treeitem" aria-level="2" aria-posinset="4" aria-setsize="5"><button type="button" class="ft-row-btn" title="/rootA/gone.txt"><span class="ft-caret" aria-hidden="true">·</span><span class="ft-name">gone.txt</span><!----></button><!----></div><div class="ft-row ft-file" data-path="/rootA/link-etc" data-depth="1" role="treeitem" aria-level="2" aria-posinset="5" aria-setsize="5"><button type="button" class="ft-row-btn" title="/rootA/link-etc (symlink -- target not resolved)"><span class="ft-caret" aria-hidden="true">·</span><span class="ft-name">link-etc</span><span class="ft-symlink" title="Symbolic link">↗</span></button><!----></div><!----></div></div><!----></div>`;

const TABS_GOLDEN = `<div class="workbench-tab"><button type="button" role="tab" class="workbench-tab-label" id="wtab-files" aria-controls="wpanel-files" aria-selected="false" tabindex="-1" title="Files" aria-label="Files"><svg viewbox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9.5" y="3.5" width="5" height="5" rx="1"></rect><rect x="3.5" y="16" width="5" height="5" rx="1"></rect><rect x="15.5" y="16" width="5" height="5" rx="1"></rect><path d="M12 8.5v3.5M6 16v-4h12v4"></path></svg><!----></button><!----></div><div class="workbench-tab active"><button type="button" role="tab" class="workbench-tab-label" id="wtab-/rootA/f.ts" aria-controls="wpanel-/rootA/f.ts" aria-selected="true" tabindex="0" title="/rootA/f.ts">f.ts<span class="workbench-dirty" aria-hidden="true" title="Unsaved changes">•</span></button><button type="button" class="workbench-tab-close" aria-label="Close f.ts" title="Close f.ts">×</button></div>`;

/** The shared tree fixture: rootA listing (dir, fresh dir, files, a symlink)
 *  with /rootA and /rootA/src expanded. */
function treeFixture(): FileTreeState {
  return {
    ...emptyFileTree(),
    roots: { status: "ok", entries: [{ name: "rootA", path: "/rootA" }] },
    expanded: { "/rootA": true, "/rootA/src": true },
    dirs: {
      "/rootA": {
        status: "ok",
        entries: [
          { name: "src", path: "/rootA/src", isDir: true },
          { name: "fresh", path: "/rootA/fresh", isDir: true },
          { name: "f.ts", path: "/rootA/f.ts", isDir: false, size: 2 },
          { name: "gone.txt", path: "/rootA/gone.txt", isDir: false },
          { name: "link-etc", path: "/rootA/link-etc", isDir: false, isSymlink: true },
        ],
      },
      "/rootA/src": {
        status: "ok",
        entries: [{ name: "deep.ts", path: "/rootA/src/deep.ts", isDir: false, size: 7 }],
      },
    },
  };
}

function renderTree(tree: FileTreeState, onRefresh = noop): HTMLElement {
  const host = document.createElement("div");
  current = mount(
    <FileTree tree={tree} onToggleDir={noop} onOpenFile={noop} onRefresh={onRefresh} onContextMenu={noop} />,
    host as unknown as DomNode,
  );
  return host;
}

// ── Pure ops: join, propagation, inheritance ─────────────────────────────

describe("buildStatusJoin / statusLookup", () => {
  it("files badge exactly; the server's letter and tone ride verbatim", () => {
    const join = buildStatusJoin({
      repos: [{ root: "/w", entries: [{ p: "a.ts", g: "M", t: "modified" }] }],
    });
    expect(statusLookup(join, "/w/a.ts")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/b.ts")).toBeNull();
    expect(statusLookup(null, "/w/a.ts")).toBeNull();
  });

  it("dirs derive by priority: conflict > modified/staged > everything-else", () => {
    const join = buildStatusJoin({
      repos: [
        {
          root: "/w",
          entries: [
            { p: "u/new.ts", g: "U", t: "untracked" },
            { p: "m/one.ts", g: "M", t: "modified" },
            { p: "k/poison.ts", g: "!", t: "conflict" },
            { p: "s/x.ts", g: "M", t: "staged" },
          ],
        },
      ],
    });
    expect(statusLookup(join, "/w/u")).toEqual({ g: "U", t: "untracked" });
    expect(statusLookup(join, "/w/m")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/k")).toEqual({ g: "!", t: "conflict" });
    expect(statusLookup(join, "/w/s")).toEqual({ g: "M", t: "staged" });
    // The repo root folds the MAX of everything below it (propagation runs
    // up to the root inclusive; a root LISTING row simply has no badge slot).
    expect(statusLookup(join, "/w")).toEqual({ g: "!", t: "conflict" });
  });

  it("priority ties keep the first contributor (deterministic, entry order)", () => {
    const join = buildStatusJoin({
      repos: [
        {
          root: "/w",
          entries: [
            { p: "t/a.ts", g: "M", t: "staged" },
            { p: "t/b.ts", g: "M", t: "modified" },
          ],
        },
      ],
    });
    expect(statusLookup(join, "/w/t")).toEqual({ g: "M", t: "staged" });
  });

  it("deleted badges its file but NEVER propagates", () => {
    const join = buildStatusJoin({
      repos: [
        {
          root: "/w",
          entries: [
            { p: "gone.ts", g: "D", t: "deleted" },
            { p: "sub/dead.ts", g: "D", t: "deleted" },
          ],
        },
      ],
    });
    expect(statusLookup(join, "/w/gone.ts")).toEqual({ g: "D", t: "deleted" });
    expect(statusLookup(join, "/w/sub/dead.ts")).toEqual({ g: "D", t: "deleted" });
    // A folder is not itself dirty because a child is gone.
    expect(statusLookup(join, "/w/sub")).toBeNull();
    expect(statusLookup(join, "/w")).toBeNull();
  });

  it("embedded-repo dir entries badge themselves, propagate up, and inherit down prefix-correctly", () => {
    // Under -uall a fresh directory never appears as an entry (its files do);
    // the one dir-shaped "?" record left is an EMBEDDED repo -- git refuses
    // to descend into another repository at any depth. The whole subtree
    // rides the badge by byte-exact prefix.
    const join = buildStatusJoin({
      repos: [{ root: "/w", entries: [{ p: "fresh/", g: "U", t: "untracked" }] }],
    });
    expect(statusLookup(join, "/w/fresh")).toEqual({ g: "U", t: "untracked" });
    expect(statusLookup(join, "/w/fresh/deep/inside.txt")).toEqual({ g: "U", t: "untracked" });
    // Prefix-correct: a sibling whose name merely starts with "fresh" is not
    // inside the dir.
    expect(statusLookup(join, "/w/freshmate")).toBeNull();
    expect(statusLookup(join, "/w")).toEqual({ g: "U", t: "untracked" });
  });

  it("nested repos: the deepest root wins its paths (longest prefix)", () => {
    const join = buildStatusJoin({
      repos: [
        { root: "/w", entries: [{ p: "inner/", g: "U", t: "untracked" }] },
        {
          root: "/w/inner",
          entries: [
            { p: "a.ts", g: "M", t: "modified" },
            { p: "sub/deep.ts", g: "U", t: "untracked" },
          ],
        },
      ],
    });
    // The inner repo's rows belong to the inner repo, not to the outer
    // repo's untracked-dir entry.
    expect(statusLookup(join, "/w/inner/a.ts")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/inner")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/inner/sub")).toEqual({ g: "U", t: "untracked" });
    // A CLEAN inner file still rides the outer repo's untracked inheritance
    // (honest: git sees the whole subtree untracked from the outside).
    expect(statusLookup(join, "/w/inner/clean.ts")).toEqual({ g: "U", t: "untracked" });
  });

  it("XY-fold fixtures render as the server folded them (client never re-derives)", () => {
    // The unstaged-`mv` pair exactly as the extension's parser ships it (`.D` +
    // `?`): old path deleted, new path untracked, single-valued tones. The
    // worktree side already won the fold server-side; the client consumes
    // the pair verbatim.
    const join = buildStatusJoin({
      repos: [
        {
          root: "/w",
          entries: [
            { p: "old.txt", g: "D", t: "deleted" },
            { p: "new.txt", g: "U", t: "untracked" },
          ],
        },
      ],
    });
    expect(statusLookup(join, "/w/old.txt")).toEqual({ g: "D", t: "deleted" });
    expect(statusLookup(join, "/w/new.txt")).toEqual({ g: "U", t: "untracked" });
    // The dir fold therefore shows U (the deleted entry contributes nothing).
    expect(statusLookup(join, "/w")).toEqual({ g: "U", t: "untracked" });
  });

  it("a truncated repo simply stops having entries: absence, never 'clean'", () => {
    const join = buildStatusJoin({
      repos: [
        {
          root: "/w",
          truncated: true,
          autoRefresh: false,
          entries: [{ p: "seen.ts", g: "M", t: "modified" }],
        } as never,
      ],
    });
    expect(statusLookup(join, "/w/seen.ts")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/unseen.ts")).toBeNull();
    // The join carries no clean-claim anywhere: keys only exist for (derived)
    // badge holders.
    expect(Object.keys(join.byPath).sort()).toEqual(["/w", "/w/seen.ts"]);
  });

  it("junk degrades to misses, never a throw; root '/' joins byte-exactly", () => {
    for (const junk of [null, undefined, {}, { repos: "no" }, { repos: [{}] }, []]) {
      const join = buildStatusJoin(junk);
      expect(Object.keys(join.byPath)).toHaveLength(0);
      expect(join.untracked).toHaveLength(0);
    }
    const partial = buildStatusJoin({
      repos: [{ root: "/w", entries: [{ p: 1 }, { p: "ok", g: "M", t: "nope" }, { p: "x", g: "S", t: "submodule" }] }],
    });
    expect(statusLookup(partial, "/w/ok")).toBeNull(); // unknown tone drops
    expect(statusLookup(partial, "/w/x")).toEqual({ g: "S", t: "submodule" });
    const rooty = buildStatusJoin({ repos: [{ root: "/", entries: [{ p: "etc/x", g: "M", t: "modified" }] }] });
    expect(statusLookup(rooty, "/etc/x")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(rooty, "/etc")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(rooty, "/")).toEqual({ g: "M", t: "modified" });
  });
});

// ── Push frames through the REAL chat controller ───────────────────────────

useFakeWebSocket();

let chat: ChatController | null = null;

function makeChat(): FakeWebSocket {
  const container = document.createElement("div");
  chat = createChat({
    token: "tok",
    host: "test.host",
    getMessageListContainer: () => container,
  });
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
}

const wsSent = (ws: FakeWebSocket): Array<Record<string, unknown>> =>
  ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const SNAPSHOT_FRAME = {
  type: "workspaceStatus",
  gen: 1,
  refreshedAt: 1,
  repos: [{ root: "/rootA", stale: false, truncated: false, entries: [{ p: "f.ts", g: "M", t: "modified" }] }],
};

describe("push frames through the real socket (DATA ARRIVAL is the capability)", () => {
  it("authOk with NO snapshot frame ever: dormant join; bumps send ZERO frames", async () => {
    setToken("tok");
    const ws = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authOk", version: "9.9.9" });
    expect(statusJoinAtom()).toBeNull();
    bumpStatusRefresh();
    bumpStatusRefresh();
    await tick();
    expect(wsSent(ws).some((m) => m.type === "workspaceStatusRefresh")).toBe(false);
  });

  it("a workspaceStatus frame lands the join; the bump then rides the socket ONCE per call", async () => {
    setToken("tok");
    const ws = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authOk", version: "9.9.9" });
    ws.fireMessage(SNAPSHOT_FRAME);
    expect(statusLookup(statusJoinAtom(), "/rootA/f.ts")).toEqual({ g: "M", t: "modified" });
    bumpStatusRefresh();
    await tick();
    const bumps = wsSent(ws).filter((m) => m.type === "workspaceStatusRefresh");
    expect(bumps.length).toBe(1);
  });

  it("a workspaceBlobResponse settles the correlated requestBaseBlob", async () => {
    setToken("tok");
    const ws = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authOk", version: "9.9.9" });
    const oid = "a".repeat(40);
    const p = requestBaseBlob(oid);
    const req = wsSent(ws).find((m) => m.type === "workspaceBlobRequest")!;
    expect(req.oid).toBe(oid);
    // In-flight dedupe: a second arm on the same oid issues NO second frame.
    const p2 = requestBaseBlob(oid);
    expect(wsSent(ws).filter((m) => m.type === "workspaceBlobRequest").length).toBe(1);
    ws.fireMessage({
      type: "workspaceBlobResponse",
      requestId: req.requestId,
      oid,
      data: Buffer.from("BASE-TEXT\n").toString("base64"),
    });
    expect(await p).toBe("BASE-TEXT\n");
    expect(await p2).toBe("BASE-TEXT\n");
  });

  it("a refusal settles as a miss; a stale requestId is dropped", async () => {
    setToken("tok");
    const ws = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authOk", version: "9.9.9" });
    const p = requestBaseBlob("b".repeat(40));
    const req = wsSent(ws).find((m) => m.type === "workspaceBlobRequest")!;
    ws.fireMessage({ type: "workspaceBlobResponse", requestId: req.requestId, error: "never issued" });
    expect(await p).toBeNull();
    resolveWorkspaceBlob({ type: "workspaceBlobResponse", requestId: 99999, data: "AA==" });
  });

  it("socket close: the join resets and a pending blob read settles as a miss", async () => {
    setToken("tok");
    const ws = makeChat();
    ws.fireOpen();
    ws.fireMessage({ type: "authOk", version: "9.9.9" });
    ws.fireMessage(SNAPSHOT_FRAME);
    const p = requestBaseBlob("c".repeat(40));
    ws.readyState = 3;
    ws.onclose!();
    expect(statusJoinAtom()).toBeNull();
    expect(await p).toBeNull();
  });
});

// ── The transport bridge (no socket: direct attach) ────────────────────────

describe("transport bridge gates", () => {
  it("no transport: the bump and a blob read are silent no-ops (off posture sends nothing)", async () => {
    attachStatusTransport(null);
    statusJoinAtom(buildStatusJoin({ repos: [{ root: "/w", entries: [{ p: "a", g: "M", t: "modified" }] }] }));
    bumpStatusRefresh(); // gated on the transport, not the join
    expect(await requestBaseBlob("d".repeat(40))).toBeNull();
  });

  it("no frame ever seen: the bump stays silent even WITH a transport (data arrival gates it)", () => {
    const sent: Array<Record<string, unknown>> = [];
    attachStatusTransport((m) => {
      sent.push(m);
      return true;
    });
    bumpStatusRefresh();
    expect(sent).toHaveLength(0);
  });

  it("base64 payloads decode to text; junk base64 resolves as a miss", async () => {
    const sent: Array<Record<string, unknown>> = [];
    attachStatusTransport((m) => {
      sent.push(m);
      return true;
    });
    const p = requestBaseBlob("e".repeat(40));
    resolveWorkspaceBlob({
      type: "workspaceBlobResponse",
      requestId: sent[0]!.requestId,
      data: Buffer.from("héllo", "utf8").toString("base64"),
    });
    expect(await p).toBe("héllo");
    const p2 = requestBaseBlob("f".repeat(40));
    resolveWorkspaceBlob({ type: "workspaceBlobResponse", requestId: sent[1]!.requestId, data: "!!!not-base64!!!" });
    expect(await p2).toBeNull();
  });

  it("a send the socket refuses settles the read as a miss with no dangling pending", async () => {
    attachStatusTransport(() => false);
    expect(await requestBaseBlob("1".repeat(40))).toBeNull();
  });

  it("in-flight dedupe: two readers of one oid share a single frame and both settle", async () => {
    const sent: Array<Record<string, unknown>> = [];
    attachStatusTransport((m) => {
      sent.push(m);
      return true;
    });
    const oid = "9".repeat(40);
    const a = requestBaseBlob(oid);
    const b = requestBaseBlob(oid);
    expect(sent).toHaveLength(1); // one requestId-correlated frame for the pair
    resolveWorkspaceBlob({
      type: "workspaceBlobResponse",
      requestId: sent[0]!.requestId,
      data: Buffer.from("shared", "utf8").toString("base64"),
    });
    expect(await a).toBe("shared");
    expect(await b).toBe("shared");
  });
});
// ── Tree badge projection ──────────────────────────────────────────────────

describe("tree badges", () => {
  it("no status (null join): the DOM equals the pre-feature golden byte for byte", () => {
    const host = renderTree(treeFixture());
    expect(host.innerHTML).toBe(TREE_GOLDEN);
    expect(host.querySelectorAll(".ws-badge")).toHaveLength(0);
  });

  it("repos:[] (advertise-then-empty): identical DOM to the absent capability", () => {
    statusJoinAtom(buildStatusJoin({ repos: [] }));
    const host = renderTree(treeFixture());
    expect(host.innerHTML).toBe(TREE_GOLDEN);
    expect(host.querySelectorAll(".ws-badge")).toHaveLength(0);
  });

  it("badges render from a stubbed snapshot: exact, dir-fold, untracked, symlink pair", () => {
    statusJoinAtom(
      buildStatusJoin({
        repos: [
          {
            root: "/rootA",
            entries: [
              { p: "f.ts", g: "M", t: "modified" },
              { p: "gone.txt", g: "D", t: "deleted" },
              { p: "link-etc", g: "A", t: "added" },
              { p: "fresh/", g: "U", t: "untracked" },
              { p: "src/conflict.txt", g: "!", t: "conflict" },
            ],
          },
        ],
      }),
    );
    const host = renderTree(treeFixture());
    const badge = (path: string) =>
      host.querySelector(`[data-path="${path}"]`)?.querySelector(".ws-badge") ?? null;
    const b = badge("/rootA/f.ts")!;
    expect(b.textContent).toBe("M");
    expect(b.getAttribute("class")).toBe("ws-badge ws-tone-modified");
    expect(badge("/rootA/gone.txt")!.getAttribute("class")).toBe("ws-badge ws-tone-deleted");
    // The dir derives its fold from descendants; a clean sibling keeps no glyph.
    expect(badge("/rootA/src")!.textContent).toBe("!");
    expect(badge("/rootA/src/deep.ts")).toBeNull();
    expect(badge("/rootA/fresh")!.getAttribute("class")).toBe("ws-badge ws-tone-untracked");
    // The symlink row carries BOTH marks in its single slot.
    const linkRow = host.querySelector('[data-path="/rootA/link-etc"]')!;
    expect(linkRow.querySelector(".ft-symlink")).toBeTruthy();
    expect(linkRow.querySelector(".ws-badge")!.textContent).toBe("A");
    // Root LISTING rows have no badge slot of their own (their own row
    // shape, pre-feature): the check runs inside the root row's BUTTON,
    // since nested rows live inside the row div.
    const rootBtn = host.querySelector('[data-path="/rootA"]')!.querySelector(".ft-row-btn")!;
    expect(rootBtn.querySelector(".ws-badge")).toBeNull();
  });

  it("badged rows color the name with their tone and pin the badge right; clean rows stay plain", () => {
    statusJoinAtom(
      buildStatusJoin({
        repos: [
          {
            root: "/rootA",
            entries: [
              { p: "f.ts", g: "M", t: "modified" },
              { p: "gone.txt", g: "D", t: "deleted" },
              { p: "link-etc", g: "A", t: "added" },
              { p: "fresh/", g: "U", t: "untracked" },
              { p: "src/conflict.txt", g: "!", t: "conflict" },
            ],
          },
        ],
      }),
    );
    const host = renderTree(treeFixture());
    const name = (path: string) =>
      host.querySelector(`[data-path="${path}"]`)?.querySelector(".ft-name") ?? null;
    // Exact entries AND derived dir folds color the name; a clean sibling
    // (and the root row, which takes no lookup) keeps the bare class.
    expect(name("/rootA/f.ts")!.getAttribute("class")).toBe("ft-name ws-tone-modified");
    expect(name("/rootA/gone.txt")!.getAttribute("class")).toBe("ft-name ws-tone-deleted");
    expect(name("/rootA/fresh")!.getAttribute("class")).toBe("ft-name ws-tone-untracked");
    expect(name("/rootA/src")!.getAttribute("class")).toBe("ft-name ws-tone-conflict");
    expect(name("/rootA/src/deep.ts")!.getAttribute("class")).toBe("ft-name");
    expect(
      host.querySelector('[data-path="/rootA"]')!.querySelector(".ft-name")!.getAttribute("class"),
    ).toBe("ft-name");
    // Right-edge pin (CSS-only): the badge is the row button's LAST element
    // child, so margin-left:auto parks it at the panel's right edge; the
    // symlink mark stays beside its name with the badge still last.
    const kids = (el: Element): string[] => Array.from(el.children).map((c) => c.getAttribute("class") ?? "");
    expect(kids(host.querySelector('[data-path="/rootA/f.ts"] .ft-row-btn')!)).toEqual([
      "ft-caret",
      "ft-name ws-tone-modified",
      "ws-badge ws-tone-modified",
    ]);
    expect(kids(host.querySelector('[data-path="/rootA/link-etc"] .ft-row-btn')!)).toEqual([
      "ft-caret",
      "ft-name ws-tone-added",
      "ft-symlink",
      "ws-badge ws-tone-added",
    ]);
  });

  it("truncated repo: the enumerated row badges, the rest keep NO glyph (never clean)", () => {
    statusJoinAtom(
      buildStatusJoin({
        repos: [{ root: "/rootA", truncated: true, autoRefresh: false, entries: [{ p: "f.ts", g: "M", t: "modified" }] } as never],
      }),
    );
    const host = renderTree(treeFixture());
    // ONE badge for the ONE enumerated path; every other row (and the dir
    // folds of unlisted children) stays glyph-free -- absence, not clean.
    expect(host.querySelectorAll(".ws-badge")).toHaveLength(1);
  });

  it("the tree header's Refresh bumps the status refresh alongside the relist", () => {
    let refreshed = 0;
    const sent: Array<Record<string, unknown>> = [];
    attachStatusTransport((m) => {
      sent.push(m);
      return true;
    });
    // A seen frame is what arms the bump path (data arrival).
    ingestWorkspaceStatus({ gen: 1, refreshedAt: 1, repos: [] });
    const host = renderTree(treeFixture(), () => refreshed++);
    (host.querySelector(".file-reload-btn") as unknown as HTMLElement).click();
    expect(refreshed).toBe(1);
    expect(sent.filter((m) => m.type === "workspaceStatusRefresh").length).toBe(1);
  });
});

// ── Tab tones + tree-reopen bump ───────────────────────────────────────────

function tabState(): WorkbenchTabState {
  return openTab(
    openTab(emptyWorkbenchState(), { id: "files", kind: "files", label: "Files", dirty: false }),
    { id: "/rootA/f.ts", kind: "file", label: "f.ts", dirty: true },
  );
}

function renderPanel(
  state: WorkbenchTabState,
  extra: { onActivate?: (id: string) => void; onOpenFiles?: () => void; wireTree?: boolean } = {},
): HTMLElement {
  const host = document.createElement("div");
  current = mount(
    <WorkbenchPanel
      collapsed={false}
      width={420}
      min={320}
      max={800}
      state={state}
      onActivate={extra.onActivate ?? noop}
      onCloseTab={noop}
      onResizeStart={noop}
      onResizeMove={noop}
      onResizeEnd={noop}
      onResizeKey={noop}
      onResizeReset={noop}
      fileTree={
        extra.wireTree
          ? { tree: emptyFileTree(), onToggleDir: noop, onOpenFile: noop, onRefresh: noop, onContextMenu: noop }
          : undefined
      }
      onOpenFiles={extra.onOpenFiles}
    />,
    host as unknown as DomNode,
  );
  return host;
}

describe("tab tones", () => {
  it("no status: the tab strip equals the pre-feature golden byte for byte", () => {
    const host = renderPanel(tabState());
    expect((host.querySelector("#workbench-tabs") as HTMLElement).innerHTML).toBe(TABS_GOLDEN);
    expect(host.querySelectorAll(".ws-tone-modified")).toHaveLength(0);
  });

  it("a badged file tab wraps its label in the tone span (color only, never a letter)", () => {
    statusJoinAtom(
      buildStatusJoin({ repos: [{ root: "/rootA", entries: [{ p: "f.ts", g: "M", t: "modified" }] }] }),
    );
    const host = renderPanel(tabState());
    const label = host.querySelector('[id="wtab-/rootA/f.ts"]')!;
    expect(label.innerHTML).toContain('<span class="ws-tone-modified">f.ts</span>');
    expect(label.innerHTML).not.toContain(">M<"); // no letter chrome on tabs
    // The files (tree) tab never takes a tone; the dirty dot is untouched.
    expect(host.querySelector("#wtab-files")!.innerHTML).not.toContain("ws-tone");
    expect(label.innerHTML).toContain('<span class="workbench-dirty"');
  });

  it("untracked inheritance reaches the tab too (tab id IS the path)", () => {
    statusJoinAtom(
      buildStatusJoin({ repos: [{ root: "/rootA", entries: [{ p: "fresh/", g: "U", t: "untracked" }] }] }),
    );
    const s = openTab(emptyWorkbenchState(), {
      id: "/rootA/fresh/deep/inside.txt",
      kind: "file",
      label: "inside.txt",
      dirty: false,
    });
    const host = renderPanel(s);
    expect(host.innerHTML).toContain('<span class="ws-tone-untracked">inside.txt</span>');
  });

  it("activating the files tab bumps the status refresh; other tabs do not; the synthetic seat does", () => {
    const sent: Array<Record<string, unknown>> = [];
    const bumps = () => sent.filter((m) => m.type === "workspaceStatusRefresh").length;
    attachStatusTransport((m) => {
      sent.push(m);
      return true;
    });
    ingestWorkspaceStatus({ gen: 1, refreshedAt: 1, repos: [] }); // arm the bump path
    const opened: string[] = [];
    const host = renderPanel(tabState(), { onActivate: (id) => opened.push(id), wireTree: true });
    (host.querySelector("#wtab-files") as unknown as HTMLElement).click();
    expect(opened).toEqual(["files"]);
    expect(bumps()).toBe(1);
    (host.querySelector('[id="wtab-/rootA/f.ts"]') as unknown as HTMLElement).click();
    expect(bumps()).toBe(1); // non-files activation: no bump
    // The synthetic seat (zero real files tabs in the store) bumps through
    // the app's opener as well.
    const host2 = renderPanel(emptyWorkbenchState(), {
      onOpenFiles: () => opened.push("synthetic"),
      wireTree: true,
    });
    (host2.querySelector("#wtab-files") as unknown as HTMLElement).click();
    expect(opened).toEqual(["files", "/rootA/f.ts", "synthetic"]);
    expect(bumps()).toBe(2);
  });

  it("a bump with no transport costs ZERO frames and zero fetches (dormant gate)", async () => {
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return { status: 304, headers: { get: () => null }, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;
    try {
      attachStatusTransport(null);
      bumpStatusRefresh();
      bumpStatusRefresh();
      await tick();
      expect(calls).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── The core bundle never names the provider ─────────────────────────────

describe("vocabulary hygiene", () => {
  // The stylesheet split: rules live in ui/styles/*.css behind the
  // styles.css entry -- the pin scans the rule files, not the index.
  const cssFiles = readdirSync("src/extensions/webui/ui/styles")
    .filter((f) => f.endsWith(".css"))
    .map((f) => `src/extensions/webui/ui/styles/${f}`);
  const files = [
    "src/extensions/webui/ui/files/status.ts",
    "src/extensions/webui/ui/files/tree.tsx",
    "src/extensions/webui/ui/files/workbench.tsx",
    "src/extensions/webui/ui/files/files.ts",
    "src/extensions/webui/ui/chat/chat.ts",
    "src/extensions/webui/ui/chat/chat-messages.ts",
    ...cssFiles,
  ];
  for (const file of files) {
    it(`${file} names no provider and carries no provider-named class`, () => {
      const src = readFileSync(file, "utf8");
      expect(src.match(/\bgit\b/gi)).toBeNull();
      expect(src.match(/git-[a-z-]+/g)).toBeNull();
    });
  }
});
