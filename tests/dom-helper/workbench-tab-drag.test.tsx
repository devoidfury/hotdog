/// <reference lib="dom" />
// Workbench tab drag-reorder: the pure moveTab op (workbench-state.ts), the
// hand-rolled HTML5 drag grammar on the strip (workbench.tsx), and the
// no-codec-change persistence claim (order already rides the record). The
// anchor rule runs through everything: kind "files" never moves, never
// takes a drop, and lands far-left in store AND strip.

import { describe, it, expect, afterEach } from "bun:test";
import {
  loadStoredWorkbenchTabs,
  persistWorkbenchTabs,
  seedWorkbenchStoreFromStorage,
  WorkbenchPanel,
} from "@extensions/webui/ui/files/workbench.tsx";
import {
  createWorkbenchStore,
  moveTab,
  openTab,
  emptyWorkbenchState,
  type WorkbenchStore,
  type WorkbenchTab,
} from "@extensions/webui/ui/files/workbench-state.ts";
import { emptyFileTree } from "@extensions/webui/ui/files/tree.tsx";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

// ── Pure moveTab ────────────────────────────────────────────────────────────

const tab = (id: string, kind: WorkbenchTab["kind"] = "file"): WorkbenchTab => ({
  id,
  kind,
  label: id,
  dirty: false,
});

describe("moveTab (pure)", () => {
  it("moves the dragged tab to the target's slot (remove, insert at target index), both directions", () => {
    let s = openTab(emptyWorkbenchState(), tab("a"));
    s = openTab(s, tab("b"));
    s = openTab(s, tab("c")); // active: c
    const right = moveTab(s, "a", "c");
    expect(right.tabs.map((t) => t.id)).toEqual(["b", "c", "a"]);
    expect(right.activeId).toBe("c"); // activation NEVER follows the drag
    const left = moveTab(right, "c", "b");
    expect(left.tabs.map((t) => t.id)).toEqual(["c", "b", "a"]);
    expect(left.activeId).toBe("c");
  });

  it("the files anchor is immovable: kind files returns the SAME state as drag AND as target", () => {
    let s = openTab(emptyWorkbenchState(), tab("files", "files"));
    s = openTab(s, tab("a"));
    s = openTab(s, tab("b"));
    expect(moveTab(s, "files", "a")).toBe(s);
    expect(moveTab(s, "a", "files")).toBe(s);
  });

  it("normalizes kind files to index 0 of the result, keeping the drag's relative order among the rest", () => {
    // A store with the anchor adrift (a hand-built shape openTab's append
    // would never produce): any accepted move puts the anchor far-left.
    const s = { tabs: [tab("A"), tab("files", "files"), tab("B")], activeId: "A" };
    const moved = moveTab(s, "B", "A");
    expect(moved.tabs.map((t) => t.id)).toEqual(["files", "B", "A"]);
    expect(moved.activeId).toBe("A");
  });

  it("no-ops return the SAME state reference: unknown ids and dragId === targetId", () => {
    let s = openTab(emptyWorkbenchState(), tab("a"));
    s = openTab(s, tab("b"));
    expect(moveTab(s, "ghost", "a")).toBe(s);
    expect(moveTab(s, "a", "ghost")).toBe(s);
    expect(moveTab(s, "a", "a")).toBe(s);
  });

  it("the store notifies exactly once per actual move, never on a no-op", () => {
    const store = createWorkbenchStore();
    store.open(tab("a"));
    store.open(tab("b"));
    let notifies = 0;
    store.subscribe(() => notifies++);
    store.move("a", "b");
    expect(notifies).toBe(1);
    store.move("a", "ghost"); // unknown: no notify
    store.move("a", "a"); // self: no notify
    expect(notifies).toBe(1);
  });
});

// ── Persistence: no codec change, the order just rides ─────────────────────

describe("reordered tabs survive the reload (persistence claim, no codec change)", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).sessionStorage;
  });

  it("move -> persist -> load -> seed: the store re-docks in the moved order with the active tab", () => {
    const map = new Map<string, string>();
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    let s = openTab(emptyWorkbenchState(), tab("files", "files"));
    s = openTab(s, tab("/a"));
    s = openTab(s, tab("/b")); // active: /b
    persistWorkbenchTabs(moveTab(s, "/a", "/b"));
    expect(loadStoredWorkbenchTabs()!.tabs.map((t) => t.id)).toEqual(["files", "/b", "/a"]);
    const fresh = createWorkbenchStore();
    seedWorkbenchStoreFromStorage(fresh);
    expect(fresh.get().tabs.map((t) => t.id)).toEqual(["files", "/b", "/a"]);
    expect(fresh.get().activeId).toBe("/b");
  });
});

// ── The strip's HTML5 drag grammar ─────────────────────────────────────────

let mounted: Mounted | null = null;
let container: HTMLElement | null = null;

function mountPanel(
  tabs: WorkbenchStore,
  opts: { onReorder?: (dragId: string, targetId: string) => void; wireTree?: boolean; onOpenFiles?: () => void } = {},
): (sel: string) => HTMLElement | null {
  container = document.createElement("div");
  document.body.appendChild(container);
  const view = () => (
    <main>
      <WorkbenchPanel
        collapsed={false}
        width={420}
        min={320}
        max={800}
        state={tabs.get()}
        onActivate={(id: string) => tabs.activate(id)}
        onCloseTab={(id: string) => tabs.close(id)}
        onReorder={opts.onReorder}
        onResizeStart={() => {}}
        onResizeMove={() => {}}
        onResizeEnd={() => {}}
        onResizeKey={() => {}}
        onResizeReset={() => {}}
        fileTree={
          opts.wireTree
            ? { tree: emptyFileTree(), onToggleDir: () => {}, onOpenFile: () => {}, onRefresh: () => {}, onContextMenu: () => {} }
            : undefined
        }
        onOpenFiles={opts.onOpenFiles}
      />
    </main>
  );
  mounted = mount(view(), container as unknown as DomNode);
  tabs.subscribe(() => mounted?.render(view()));
  return (sel) => container!.querySelector(sel) as HTMLElement | null;
}

afterEach(() => {
  mounted?.unmount();
  container?.remove();
  mounted = null;
  container = null;
});

/** Minimal DataTransfer stub (the kit's plain-object event idiom: fields
 *  ride the dispatched object, no mock.module anywhere). */
function stubTransfer() {
  const data = new Map<string, string>();
  return {
    types: [] as string[],
    effectAllowed: "none",
    dropEffect: "none",
    setData(kind: string, value: string): void {
      data.set(kind, value);
      this.types.push(kind);
    },
    getData: (kind: string) => data.get(kind) ?? "",
  };
}

/** Fire one drag event on the element; returns whether the handler called
 *  preventDefault (the adopted event's own flag is shadowed by the stub). */
function dragEvent(el: HTMLElement, type: string, dt: ReturnType<typeof stubTransfer>): boolean {
  let prevented = false;
  el.dispatchEvent({
    type,
    currentTarget: el,
    dataTransfer: dt,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as Event);
  return prevented;
}

const wired = (tabs: WorkbenchStore) => mountPanel(tabs, { onReorder: (d, t) => tabs.move(d, t) });
const open = (tabs: WorkbenchStore, id: string): void => tabs.open(tab(id));
const wrappers = (): HTMLElement[] => Array.from(document.querySelectorAll("#workbench-tabs .workbench-tab")) as HTMLElement[];
const labels = (): HTMLElement[] => Array.from(document.querySelectorAll("#workbench-tabs [role=tab]")) as HTMLElement[];
const anyEdge = (): HTMLElement[] => Array.from(document.querySelectorAll(".drop-edge")) as HTMLElement[];

describe("workbench tab drag-reorder (strip grammar)", () => {
  it("file labels are draggable and dragstart carries the tab id with effectAllowed move; the files seats are not draggable", () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    const q = wired(tabs);
    expect(labels()[0]!.hasAttribute("draggable")).toBe(false); // the stored files seat
    expect(labels()[1]!.getAttribute("draggable")).toBe("true");
    const dt = stubTransfer();
    dragEvent(labels()[1]!, "dragstart", dt);
    expect(dt.getData("text/plain")).toBe("/a.ts");
    expect(dt.effectAllowed).toBe("move");
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["files", "/a.ts", "/b.ts"]); // nothing moved yet
    expect(q("#wtab-files")!.parentElement!.classList.contains("drop-edge")).toBe(false);
  });

  it("dragover prevents, paints the drop-edge on the hovered tab, and claims dropEffect move; dragleave clears it", () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    wired(tabs);
    const dt = stubTransfer();
    dragEvent(labels()[1]!, "dragstart", dt);
    expect(dragEvent(wrappers()[2]!, "dragover", dt)).toBe(true);
    expect(wrappers()[2]!.classList.contains("drop-edge")).toBe(true);
    expect(dt.dropEffect).toBe("move");
    dragEvent(wrappers()[2]!, "dragleave", dt);
    expect(wrappers()[2]!.classList.contains("drop-edge")).toBe(false);
  });

  it("drop reorders the store, sweeps the indicator, keeps the active tab; the strip repaints in the new order", () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    open(tabs, "/c.ts"); // active: /c.ts
    const q = wired(tabs);
    const dt = stubTransfer();
    dragEvent(labels()[1]!, "dragstart", dt); // /a.ts
    dragEvent(wrappers()[3]!, "dragover", dt); // over /c.ts
    expect(dragEvent(wrappers()[3]!, "drop", dt)).toBe(true);
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["files", "/b.ts", "/c.ts", "/a.ts"]);
    expect(tabs.get().activeId).toBe("/c.ts");
    expect(anyEdge()).toHaveLength(0);
    expect(labels().map((b) => b.getAttribute("title"))).toEqual(["files", "/b.ts", "/c.ts", "/a.ts"]);
    expect(labels()[2]!.getAttribute("aria-selected")).toBe("true");
    expect(q(".workbench-tab-body")!.textContent).toContain("/c.ts"); // body follows activation, not the drop
  });

  it("the files tab is no-drop: dragover is never prevented, drop onto it moves nothing", () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    wired(tabs);
    const dt = stubTransfer();
    dragEvent(labels()[1]!, "dragstart", dt);
    expect(dragEvent(wrappers()[0]!, "dragover", dt)).toBe(false); // the browser shows no-drop
    expect(wrappers()[0]!.classList.contains("drop-edge")).toBe(false);
    dragEvent(wrappers()[0]!, "drop", dt);
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["files", "/a.ts", "/b.ts"]);
  });

  it("the synthetic files seat is neither draggable nor a drop target", () => {
    const tabs = createWorkbenchStore();
    mountPanel(tabs, { wireTree: true, onOpenFiles: () => {}, onReorder: (d, t) => tabs.move(d, t) });
    const seat = document.querySelector("#wtab-files") as HTMLElement;
    expect(seat).toBeTruthy();
    expect(seat.hasAttribute("draggable")).toBe(false);
    const dt = stubTransfer();
    dragEvent(labels()[0]!, "dragstart", dt); // the synthetic one cannot be dragged: no dragstart handler
    expect(dt.getData("text/plain")).toBe("");
    expect(dragEvent(seat.parentElement as HTMLElement, "dragover", dt)).toBe(false);
  });

  it("dragend sweeps every indicator however the gesture ends (Escape mid-drag)", () => {
    const tabs = createWorkbenchStore();
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    wired(tabs);
    const dt = stubTransfer();
    dragEvent(labels()[0]!, "dragstart", dt);
    dragEvent(wrappers()[1]!, "dragover", dt);
    expect(anyEdge()).toHaveLength(1);
    dragEvent(labels()[0]!, "dragend", dt);
    expect(anyEdge()).toHaveLength(0);
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["/a.ts", "/b.ts"]); // a canceled drag moved nothing
  });

  it("self-drop and a foreign drag payload are swallowed: the tab reorders nothing, navigation dies", () => {
    const tabs = createWorkbenchStore();
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    wired(tabs);
    let notifies = 0;
    tabs.subscribe(() => notifies++);
    const dt = stubTransfer();
    dragEvent(labels()[0]!, "dragstart", dt);
    expect(dragEvent(wrappers()[0]!, "drop", dt)).toBe(true); // same-slot drop: prevented, no move
    expect(notifies).toBe(0);
    // A foreign drag (someone drags an OS file): empty payload, nothing happens.
    expect(dragEvent(wrappers()[1]!, "drop", stubTransfer())).toBe(true);
    expect(notifies).toBe(0);
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["/a.ts", "/b.ts"]);
  });

  it("click-to-activate survives the drag wiring (the HTML5 threshold keeps the gestures disjoint)", () => {
    const tabs = createWorkbenchStore();
    open(tabs, "/a.ts");
    open(tabs, "/b.ts"); // active
    wired(tabs);
    labels()[0]!.click();
    expect(tabs.get().activeId).toBe("/a.ts");
    expect(labels()[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("an unwired strip drags nothing: no draggable anywhere, dragover un-prevented", () => {
    const tabs = createWorkbenchStore();
    open(tabs, "/a.ts");
    open(tabs, "/b.ts");
    mountPanel(tabs); // no onReorder
    expect(labels()[0]!.hasAttribute("draggable")).toBe(false);
    const dt = stubTransfer();
    expect(dragEvent(wrappers()[1]!, "dragover", dt)).toBe(false);
    expect(dragEvent(wrappers()[1]!, "drop", dt)).toBe(false); // nothing listens
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["/a.ts", "/b.ts"]);
  });

  it("the strip projects the files tab far-left even when the store parks it adrift", () => {
    const tabs = createWorkbenchStore();
    // Re-opening the tree tab last parks it RIGHT of the file tab in the
    // store; the strip still projects the far-left seat (the moveTab
    // normalization's render-side mirror).
    tabs.open(tab("files", "files"));
    open(tabs, "/a.ts");
    tabs.close("files");
    tabs.open(tab("files", "files")); // re-opened LAST: the store parks it right
    expect(tabs.get().tabs.map((t) => t.id)).toEqual(["/a.ts", "files"]);
    wired(tabs);
    expect(labels().map((b) => b.getAttribute("title"))).toEqual(["files", "/a.ts"]);
  });
});
