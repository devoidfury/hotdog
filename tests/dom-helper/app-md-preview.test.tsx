/// <reference lib="dom" />
// The markdown-preview affordance on the real app: the editor foot bar's eye
// button (gated on the markdown guess), the rendered tab it opens (kind
// "mdpreview", id = "md:" + path, body = the chat's md-parser output), and
// the tree row menu's Preview item under the same gate.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { workbenchStore } from "@extensions/webui/ui/files/workbench.tsx";
import { loadStoredWorkbenchTabs, persistWorkbenchTabs } from "@extensions/webui/ui/files/workbench.tsx";
import { onFileReload } from "@extensions/webui/ui/files/files.ts";
import {
  app,
  attach,
  clearSent,
  el,
  els,
  prepare,
  restoreGlobals,
  sent,
  SID,
  tick,
  ws,
} from "./app-harness.ts";

beforeAll(prepare);
afterAll(restoreGlobals);

describe("markdown preview (real app wiring)", () => {
  const MD_PATH = "/rootA/wnote.md";
  const TS_PATH = "/rootA/wcode.ts";
  const MD_CONTENT = "# Title\n\n*em* body\n";
  const TREE_FIXTURE = [
    { name: "wnote.md", path: MD_PATH, isDir: false, size: 12 },
    { name: "wcode.ts", path: TS_PATH, isDir: false, size: 4 },
  ];

  const openPane = async (): Promise<void> => {
    if (!document.querySelector("#workbench-panel")) {
      el("#workbench-toggle").click();
      await tick();
    }
  };

  /** Open a file tab DIRECTLY (the tab-persistence producer idiom) and
   *  answer its open read, so the editor body mounts. */
  async function openFile(path: string, content: string): Promise<void> {
    await attach();
    await openPane();
    clearSent();
    workbenchStore.open({ id: path, kind: "file", label: path.split("/").pop()!, dirty: false });
    await tick();
    els("#workbench-tabs [role=tab]").at(-1)!.click();
    await tick();
    // A view already ready (an earlier test in this file read the path)
    // sends no new read: the body paints from the cached bytes instead.
    const req = sent<{ requestId: number; path: string }>("readFile").pop();
    if (req) {
      expect(req.path).toBe(path);
      ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path, offset: 0, content, mtimeMs: 1000 });
      await tick();
    }
  }

  const closeAllTabs = async (): Promise<void> => {
    for (const t of [...workbenchStore.get().tabs]) workbenchStore.close(t.id);
    await tick();
  };

  afterEach(async () => {
    await closeAllTabs();
    app.confirmAnswer = true;
  });

  it("a .md file's foot bar carries the eye; clicking it opens the rendered tab", async () => {
    await openFile(MD_PATH, MD_CONTENT);
    const eye = el(".editor-bar .editor-preview-btn");
    expect(eye).not.toBeNull();
    eye!.click();
    await tick();
    const tab = workbenchStore.get().tabs.find((t) => t.kind === "mdpreview");
    expect(tab?.id).toBe(`md:${MD_PATH}`);
    expect(tab?.label).toBe("wnote.md");
    // The strip tab carries the eye prefix AND the label, not one or the
    // other: the icon is a sibling expression, not a replacement.
    const stripTab = els("#workbench-tabs [role=tab]").at(-1)!;
    expect(stripTab.querySelector("svg")).not.toBeNull();
    expect(stripTab.textContent).toContain("wnote.md");
    // The tab persists like a file tab: the codec round-trips it. The harness
    // window has no sessionStorage, so install one for the round trip.
    const store = new Map<string, string>();
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    persistWorkbenchTabs(workbenchStore.get());
    const reloaded = loadStoredWorkbenchTabs();
    delete (window as unknown as Record<string, unknown>).sessionStorage;
    expect(reloaded?.tabs.some((t) => t.id === `md:${MD_PATH}`)).toBe(true);
    // The body is the chat renderer's output: assert the known rendered
    // elements, not a snapshot.
    expect(el(".md-preview-body h1")?.textContent).toBe("Title");
    expect(el(".md-preview-body em")?.textContent).toBe("em");
  });

  it("a .ts file's foot bar does not carry the eye", async () => {
    await openFile(TS_PATH, "export const x = 1;\n");
    expect(el(".editor-bar .editor-preview-btn")).toBeNull();
  });

  it("the tree row menu carries Preview for .md and not for .ts", async () => {
    await attach();
    await openPane();
    await closeAllTabs();
    clearSent();
    el("#wtab-files").click();
    await tick();
    for (const r of sent<{ requestId: number; path?: string }>("listDir")) {
      ws.fireMessage(
        r.path === undefined
          ? { type: "listDirResult", requestId: r.requestId, roots: [{ name: "rootA", path: "/rootA" }] }
          : { type: "listDirResult", requestId: r.requestId, path: r.path, entries: TREE_FIXTURE },
      );
    }
    await tick();
    // The root renders collapsed: expand it so the file rows exist.
    if (!els(".ft-row").some((r) => r.getAttribute("data-path") === MD_PATH)) {
      (el(".ft-root .ft-row-btn") as HTMLElement).click();
      await tick();
      for (const r of sent<{ requestId: number; path?: string }>("listDir")) {
        if (r.path === undefined) continue;
        ws.fireMessage({ type: "listDirResult", requestId: r.requestId, path: r.path, entries: TREE_FIXTURE });
      }
      await tick();
    }
    const rowMenu = async (path: string): Promise<void> => {
      const btn = els(".ft-row").find((r) => r.getAttribute("data-path") === path)?.querySelector(".ft-row-btn") as HTMLElement;
      btn!.dispatchEvent({ type: "contextmenu", currentTarget: btn, clientX: 20, clientY: 20 } as unknown as Event);
      await tick();
    };
    await rowMenu(MD_PATH);
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual([
      "Rename", "Download", "Preview", "Copy path", "Delete",
    ]);
    els(".context-menu-item").find((b) => b.textContent === "Preview")!.click();
    await tick();
    expect(workbenchStore.get().tabs.some((t) => t.kind === "mdpreview" && t.id === `md:${MD_PATH}`)).toBe(true);
    await closeAllTabs();
    // The tree body unmounts with the last tab; re-seat it for the .ts check.
    el("#wtab-files").click();
    await tick();
    for (const r of sent<{ requestId: number; path?: string }>("listDir")) {
      ws.fireMessage(
        r.path === undefined
          ? { type: "listDirResult", requestId: r.requestId, roots: [{ name: "rootA", path: "/rootA" }] }
          : { type: "listDirResult", requestId: r.requestId, path: r.path, entries: TREE_FIXTURE },
      );
    }
    await tick();
    await rowMenu(TS_PATH);
    expect(els(".context-menu-item").map((i) => i.textContent)).toEqual([
      "Rename", "Download", "Copy path", "Delete",
    ]);
  });
  it("an unchanged parent re-render leaves the painted body and selection intact; a content change repaints", async () => {
    await openFile(MD_PATH, MD_CONTENT);
    el(".editor-bar .editor-preview-btn")!.click();
    await tick();
    const body = el(".md-preview-body")!;
    const h1 = body.querySelector("h1")!;
    expect(h1.textContent).toBe("Title");
    // Select the rendered heading (the dom-helper's minimal selection).
    const sel = window.getSelection!() as unknown as { setNodeContents(n: unknown): void; toString(): string };
    sel.setNodeContents(h1);
    // A parent re-render with unchanged content: a server push that touches
    // neither fileViews nor this tab (the atom-tick/streaming-frame class of
    // repaint trigger).
    ws.fireMessage({ type: "sessionState", sessionId: SID, key: "toolExec", value: "worker" });
    await tick();
    // The body was NOT replaced: same element, same child, selection intact.
    expect(el(".md-preview-body")).toBe(body);
    expect(body.querySelector("h1")).toBe(h1);
    expect(h1.parentNode).toBe(body);
    expect(sel.toString()).toBe("Title");
    // A content change repaints through the same ref.
    onFileReload(MD_PATH);
    await tick();
    const req = sent<{ requestId: number; path: string }>("readFile").pop()!;
    expect(req.path).toBe(MD_PATH);
    ws.fireMessage({ type: "readFileResult", requestId: req.requestId, path: MD_PATH, offset: 0, content: "# Changed\n", mtimeMs: 2000 });
    await tick();
    expect(el(".md-preview-body h1")?.textContent).toBe("Changed");
    expect(el(".md-preview-body h1")).not.toBe(h1);
  });

});