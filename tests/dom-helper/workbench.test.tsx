/// <reference lib="dom" />
// DOM tests for the workbench pane shell (workbench.tsx) on the dom-helper,
// driven through a REAL panel-resize seam instance wired exactly like
// app.tsx (axis x, nearEdge, the same two storage keys, enabled-gate,
// onCollapseChange -> rerender). Covers: collapsed default (chat area
// untouched), toggle open/close, the tab strip fed through the state module,
// close-button grammar, WAI tab keyboard, the handle's aria, the exact
// localStorage keys, and blocked-storage degradation keeping the interaction
// alive (seam doctrine).

import { describe, it, expect, afterEach } from "bun:test";
import {
  loadStoredWorkbenchTabs,
  persistWorkbenchTabs,
  seedWorkbenchStoreFromStorage,
  WORKBENCH_TABS_KEY,
  WorkbenchPanel,
} from "@extensions/webui/ui/files/workbench.tsx";
import { createWorkbenchStore, emptyWorkbenchState, openTab as openTabState, retargetTab, type WorkbenchStore } from "@extensions/webui/ui/files/workbench-state.ts";
import { emptyFileTree } from "@extensions/webui/ui/files/tree.tsx";
import { WORKBENCH_MAX_WIDTH } from "@extensions/webui/ui/utils.ts";
import { createPanelResize, type PanelEnv, type PanelResize } from "@extensions/webui/ui/panel-resize.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

// ── Storage doubles (panel-resize.test.ts doctrine: swallow nothing here,
//    the seam swallows) ──────────────────────────────────────────────────────

class FakeStorage {
  map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

class ThrowingStorage extends FakeStorage {
  override getItem(): never {
    throw new Error("SecurityError: storage access denied");
  }
  override setItem(): never {
    throw new Error("SecurityError: storage access denied");
  }
  override removeItem(): never {
    throw new Error("SecurityError: storage access denied");
  }
}

// ── Harness ─────────────────────────────────────────────────────────────────

interface H {
  panel: PanelResize;
  storage: FakeStorage;
  tabs: WorkbenchStore;
  resizeCounts: { start: number; reset: number };
  q: (sel: string) => HTMLElement | null;
  destroy: () => void;
}

let current: H | null = null;

/** The dock-pin wire the app would hand the panel (shell tests drive the
 *  flags directly; the persistence/gate truth is app-files.test.tsx's). */
interface PinOpt {
  pinned: boolean;
  available: boolean;
  onToggle: () => void;
}

function harness(opts: {
  throwing?: boolean;
  seedCollapsed?: "0" | "1";
  wireTree?: boolean;
  treePin?: PinOpt;
  treeResize?: boolean;
  onOpenFiles?: () => void;
} = {}): H {
  const storage = opts.throwing ? new ThrowingStorage() : new FakeStorage();
  const resizeCounts = { start: 0, reset: 0 };
  // Pre-seeded visit: the stored choice lands BEFORE restore(), so the
  // seed-skip branch (app.tsx init()'s hasStoredWorkbenchCollapsed mirror)
  // is what decides the boot state -- an unconditional-seed regression
  // would overwrite "0" with "1" here and open-nothing on reload.
  if (opts.seedCollapsed !== undefined) storage.map.set("hotdog.workbenchCollapsed", opts.seedCollapsed);
  const tabs = createWorkbenchStore();
  let collapsed = true; // the app-level default (see init() seeding)

  const panel = createPanelResize(
    {
      axis: "x",
      sizeKey: "hotdog.workbenchWidth",
      collapsedKey: "hotdog.workbenchCollapsed",
      defaultSize: 420,
      min: 320,
      max: WORKBENCH_MAX_WIDTH,
      viewportMax: () => 800, // the static max (1680) never binds here
      step: 16,
      coarseStep: 48,
      nearEdge: true,
      bodyClass: "workbench-resizing",
      enabled: () => !collapsed,
      paint: (width, el) => {
        document.documentElement.style.setProperty("--workbench-width", `${width}px`);
        el?.setAttribute("aria-valuenow", String(width));
      },
      onCollapseChange: (c) => {
        collapsed = c;
        renderAll();
      },
    },
    { storage: () => storage, body: () => document.body } as PanelEnv,
  );

  const container = document.createElement("div");
  document.body.appendChild(container);
  let app: Mounted | null = null;

  const tree = () => (
    <div id="main-ui">
      <main id="chat-area">
        <span id="chat-marker">chat</span>
      </main>
      <WorkbenchPanel
        collapsed={collapsed}
        width={panel.size()}
        min={320}
        max={panel.maxSize()}
        state={tabs.get()}
        onActivate={(id) => tabs.activate(id)}
        onCloseTab={(id) => tabs.close(id)}
        onResizeStart={panel.onPointerDown}
        onResizeMove={panel.onPointerMove}
        onResizeEnd={panel.onPointerUp}
        onResizeKey={panel.onKeyDown}
        onResizeReset={panel.onDoubleClick}
        // The tree body wire (an idle tree: roots unlisted, header and all)
        // plus the optional dock-pin state -- the dock-pin suite drives
        // both; every other section stays shell-only (no button anywhere).
        fileTree={
          opts.wireTree
            ? { tree: emptyFileTree(), onToggleDir: () => {}, onOpenFile: () => {}, onRefresh: () => {}, onContextMenu: () => {} }
            : undefined
        }
        onOpenFiles={opts.onOpenFiles}
        treePin={opts.treePin}
        treeResize={
          opts.treeResize
            ? {
                width: 240,
                min: 150,
                max: 400,
                onResizeStart: () => resizeCounts.start++,
                onResizeMove: () => {},
                onResizeEnd: () => resizeCounts.start--,
                onResizeKey: () => {},
                onResizeReset: () => resizeCounts.reset++,
              }
            : undefined
        }
      />
    </div>
  );

  function renderAll(): void {
    app?.render(tree());
  }

  // Boot exactly like app.tsx init(): restore, seed first-run collapsed, mount.
  panel.restore();
  let storedCollapsed: string | null = null;
  try {
    storedCollapsed = storage.getItem("hotdog.workbenchCollapsed");
  } catch {
    storedCollapsed = null; // blocked storage reads as "no stored choice"
  }
  if (storedCollapsed === null) panel.toggle();
  collapsed = panel.collapsed();
  app = mount(tree(), container as unknown as DomNode);
  tabs.subscribe(renderAll);

  const h: H = {
    panel,
    storage,
    tabs,
    resizeCounts,
    q: (sel) => container.querySelector(sel) as HTMLElement | null,
    destroy: () => {
      app?.unmount();
      container.remove();
    },
  };
  current?.destroy();
  current = h;
  return h;
}

afterEach(() => {
  current?.destroy();
  current = null;
});

// ── Event helpers (the app-wiring idioms, app-*.test.tsx) ────────────────────────────────

function liveHandle(): HTMLElement {
  const h = document.querySelector("#workbench-resize") as HTMLElement;
  const any = h as unknown as Record<string, unknown>;
  any.offsetParent ??= {};
  any.setPointerCapture ??= () => {};
  return h;
}

function pointer(el: HTMLElement, type: string, over: Record<string, unknown> = {}): void {
  el.dispatchEvent({ type, currentTarget: el, ...over } as unknown as Event);
}

function key(node: Element, k: string, over: Record<string, unknown> = {}): void {
  node.dispatchEvent({ type: "keydown", key: k, currentTarget: node, preventDefault: () => {}, ...over } as unknown as Event);
}

const widthVar = (): string =>
  (document.documentElement as unknown as { style: { getPropertyValue: (n: string) => string } }).style.getPropertyValue(
    "--workbench-width",
  );

const openTab = (id: string, over: Partial<{ label: string; dirty: boolean }> = {}): void => {
  const h = current!;
  h.tabs.open({ id, kind: "placeholder", label: over.label ?? id, dirty: over.dirty ?? false });
};

const tabButtons = (): HTMLElement[] =>
  Array.from(document.querySelectorAll("#workbench-tabs [role=tab]")) as HTMLElement[];

// ── Collapsed default + toggle ──────────────────────────────────────────────

describe("workbench default-collapsed mount", () => {
  it("renders the chat area unchanged and NO workbench DOM", () => {
    const h = harness();
    expect(h.q("#chat-area")).toBeTruthy();
    expect(h.q("#chat-marker")!.textContent).toBe("chat");
    expect(h.q("#workbench-panel")).toBeNull();
    expect(h.q("#workbench-resize")).toBeNull();
    expect(h.q("#workbench-tabs")).toBeNull();
  });

  it("the toggle opens the pane; toggling closed unmounts it again", () => {
    const h = harness();
    h.panel.toggle();
    expect(h.q("#workbench-panel")).toBeTruthy();
    expect(h.q("#workbench-resize")).toBeTruthy();
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("0");
    h.panel.toggle();
    expect(h.q("#workbench-panel")).toBeNull();
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("1");
  });

  it("a collapsed pane gates its gestures (no size to drag)", () => {
    const h = harness();
    h.panel.onPointerDown({ pointerId: 1, clientX: 100, clientY: 0, currentTarget: {} });
    expect(document.body.classList.contains("workbench-resizing")).toBe(false);
    expect(h.storage.map.has("hotdog.workbenchWidth")).toBe(false);
  });

  it("a stored '0' opens the pane on load and the seed is skipped (no overwrite)", () => {
    const h = harness({ seedCollapsed: "0" });
    expect(h.q("#workbench-panel")).toBeTruthy();
    expect(h.q("#workbench-resize")).toBeTruthy();
    // The reload round-trip: restore() alone decided this, never a seed
    // toggle -- an unconditional seed would have written "1" and closed it.
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("0");
  });

  it("a stored '1' stays closed on load and the first toggle persists '0'", () => {
    const h = harness({ seedCollapsed: "1" });
    expect(h.q("#workbench-panel")).toBeNull();
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("1"); // no seed churn
    h.panel.toggle();
    expect(h.q("#workbench-panel")).toBeTruthy();
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("0");
    h.panel.toggle();
    expect(h.storage.map.get("hotdog.workbenchCollapsed")).toBe("1");
  });
});

// ── The handle: aria + the seam's gestures ─────────────────────────────────

describe("workbench resize handle", () => {
  it("is a focusable vertical separator carrying the seam's numbers", () => {
    const h = harness();
    h.panel.toggle();
    const el = liveHandle();
    expect(el.getAttribute("role")).toBe("separator");
    expect(el.getAttribute("aria-orientation")).toBe("vertical");
    expect(el.getAttribute("aria-label")).toBe("Resize workbench width");
    expect(el.getAttribute("tabindex")).toBe("0");
    expect(el.getAttribute("aria-valuenow")).toBe("420");
    expect(el.getAttribute("aria-valuemin")).toBe("320");
    expect(el.getAttribute("aria-valuemax")).toBe("800"); // viewport clamp beats the static 1680
  });

  it("nearEdge: dragging LEFT grows the pane, release persists; mid-drag writes nothing", () => {
    const h = harness();
    h.panel.toggle();
    pointer(liveHandle(), "pointerdown", { pointerId: 1, clientX: 600 });
    expect(document.body.classList.contains("workbench-resizing")).toBe(true);
    pointer(liveHandle(), "pointermove", { pointerId: 1, clientX: 560 }); // 40px left = +40px
    expect(widthVar()).toBe("460px");
    expect(liveHandle().getAttribute("aria-valuenow")).toBe("460");
    expect(h.storage.map.has("hotdog.workbenchWidth")).toBe(false);
    pointer(liveHandle(), "pointermove", { pointerId: 1, clientX: 1000 }); // hard right, clamps at min
    expect(widthVar()).toBe("320px");
    pointer(liveHandle(), "pointerup", { pointerId: 1, clientX: 1000 });
    expect(document.body.classList.contains("workbench-resizing")).toBe(false);
    expect(h.storage.map.get("hotdog.workbenchWidth")).toBe("320");
  });

  it("keyboard: ArrowLeft grows (nearEdge grammar), Home/End clamp, strangers pass", () => {
    const h = harness();
    h.panel.toggle();
    const el = liveHandle();
    key(el, "ArrowLeft");
    expect(el.getAttribute("aria-valuenow")).toBe("436");
    key(el, "ArrowRight", { shiftKey: true });
    expect(el.getAttribute("aria-valuenow")).toBe("388");
    key(el, "End");
    expect(el.getAttribute("aria-valuenow")).toBe("800");
    key(el, "Home");
    expect(el.getAttribute("aria-valuenow")).toBe("320");
    key(el, "a");
    expect(el.getAttribute("aria-valuenow")).toBe("320");
    expect(h.storage.map.get("hotdog.workbenchWidth")).toBe("320");
  });

  it("double-click resets to the default and forgets the stored width", () => {
    const h = harness();
    h.panel.toggle();
    const el = liveHandle();
    key(el, "ArrowLeft");
    expect(h.storage.map.has("hotdog.workbenchWidth")).toBe(true);
    el.dispatchEvent({ type: "dblclick", currentTarget: el } as unknown as Event);
    expect(widthVar()).toBe("420px");
    expect(h.storage.map.has("hotdog.workbenchWidth")).toBe(false);
  });

  it("localStorage keys are EXACTLY hotdog.workbenchWidth + hotdog.workbenchCollapsed", () => {
    const h = harness();
    h.panel.toggle();
    key(liveHandle(), "ArrowLeft");
    h.panel.toggle();
    h.panel.toggle();
    expect([...h.storage.map.keys()].sort()).toEqual(["hotdog.workbenchCollapsed", "hotdog.workbenchWidth"]);
  });
});

// ── Tab strip fed through the state module ─────────────────────────────────

describe("workbench tab strip", () => {
  it("zero tabs: strip hidden, one honest line", () => {
    const h = harness();
    h.panel.toggle();
    expect(h.q("#workbench-tabs")).toBeNull();
    expect(h.q("#workbench-empty")!.textContent).toBe("Files will open here");
  });

  it("tabs injected via the state module paint the strip; the body follows the active tab", () => {
    const h = harness();
    h.panel.toggle();
    openTab("a.txt");
    openTab("b.txt", { dirty: true });
    const tabs = tabButtons();
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("false");
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true"); // last opened activates
    expect(document.querySelector(".workbench-tab.active")!.textContent).toContain("b.txt");
    expect(tabs[1]!.querySelector(".workbench-dirty")).toBeTruthy(); // dirty dot
    expect(tabs[0]!.querySelector(".workbench-dirty")).toBeNull();
    expect(h.q(".workbench-tab-body")!.textContent).toContain("b.txt");
    // The strip is a real tablist.
    expect(h.q("#workbench-tabs")!.getAttribute("role")).toBe("tablist");
    // Tab <-> panel wiring: ids cross-reference off the tab id and the
    // panel is focusable (WAI pattern), so AT can traverse tab -> panel.
    expect(tabs[1]!.getAttribute("id")).toBe("wtab-b.txt");
    expect(tabs[1]!.getAttribute("aria-controls")).toBe("wpanel-b.txt");
    const panel = h.q("[id=wpanel-b.txt]")!; // only the ACTIVE tab's panel exists
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe("wtab-b.txt");
    expect(panel.getAttribute("tabindex")).toBe("0");
  });

  it("click activates; the empty state returns only when the LAST tab closes", () => {
    const h = harness();
    h.panel.toggle();
    openTab("a.txt");
    openTab("b.txt");
    tabButtons()[0]!.click();
    expect(tabButtons()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(h.q(".workbench-tab-body")!.textContent).toContain("a.txt");
    // Close the ACTIVE tab (a): the neighbour (b) inherits activation.
    const closeBtns = Array.from(document.querySelectorAll(".workbench-tab-close")) as HTMLElement[];
    expect(closeBtns).toHaveLength(2);
    expect(closeBtns[0]!.getAttribute("aria-label")).toBe("Close a.txt");
    expect(closeBtns[0]!.textContent).toBe("×");
    closeBtns[0]!.click();
    expect(tabButtons()).toHaveLength(1);
    expect(tabButtons()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(tabButtons()[0]!.textContent).toContain("b.txt");
    // Close the last one: strip gone, honest line back.
    (document.querySelector(".workbench-tab-close") as HTMLElement).click();
    expect(h.q("#workbench-tabs")).toBeNull();
    expect(h.q("#workbench-empty")).toBeTruthy();
  });

  it("keyboard: arrows rove focus and tabindex, Enter activates", () => {
    const h = harness();
    h.panel.toggle();
    openTab("a.txt");
    openTab("b.txt"); // active
    const tabs = tabButtons();
    // From the active (rightmost) tab ArrowRight wraps to the first.
    key(tabs[1]!, "ArrowRight");
    expect(document.activeElement).toBe(tabs[0] as unknown as Element);
    expect(tabs[0]!.getAttribute("tabindex")).toBe("0");
    expect(tabs[1]!.getAttribute("tabindex")).toBe("-1");
    // Focus moved but selection did NOT (manual activation): b is still selected.
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    // Enter activates the focused tab.
    key(tabs[0]!, "Enter");
    expect(tabButtons()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(h.q(".workbench-tab-body")!.textContent).toContain("a.txt");
  });
});

// ── Storage doctrine ────────────────────────────────────────────────────────

describe("workbench with blocked storage", () => {
  it("boot, toggle, drag, and tab ops all keep working with nothing persisted", () => {
    const h = harness({ throwing: true });
    // Seed ran against a throwing getItem and did not take the session down.
    expect(h.q("#workbench-panel")).toBeNull();
    h.panel.toggle(); // open
    expect(h.q("#workbench-panel")).toBeTruthy();
    pointer(liveHandle(), "pointerdown", { pointerId: 3, clientX: 500 });
    pointer(liveHandle(), "pointermove", { pointerId: 3, clientX: 460 });
    expect(widthVar()).toBe("460px");
    expect(liveHandle().getAttribute("aria-valuenow")).toBe("460");
    pointer(liveHandle(), "pointerup", { pointerId: 3, clientX: 460 });
    expect(h.storage.map.size).toBe(0); // nothing ever persisted
    openTab("a.txt");
    expect(tabButtons()).toHaveLength(1);
    h.panel.toggle(); // close
    expect(h.q("#workbench-panel")).toBeNull();
  });
});

// ── Tab persistence codec (sessionStorage, per tab) ─────────────────────────
// Units for the record documented in workbench.tsx's tab-persistence header:
// load/persist/seed semantics against a Map-backed window.sessionStorage
// (the guard reads window per call). The app-side wiring (boot seed, persist
// subscription, attach-time restored reads) is pinned in app-files.test.tsx's
// persistence suite.

describe("workbench tab persistence codec", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).sessionStorage;
  });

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

  it("no key and no storage: load answers null; persist without storage is a silent no-op", () => {
    delete (window as unknown as Record<string, unknown>).sessionStorage;
    expect(loadStoredWorkbenchTabs()).toBeNull();
    expect(() =>
      persistWorkbenchTabs({ tabs: [{ id: "a", kind: "file", label: "a", dirty: false }], activeId: "a" }),
    ).not.toThrow();
  });

  it("roundtrip: order, labels, kinds and the active tab survive; dirty is not part of the record", () => {
    const map = fakeSession();
    persistWorkbenchTabs({
      tabs: [
        { id: "files", kind: "files", label: "Files", dirty: false },
        { id: "/rootA/x.ts", kind: "file", label: "x.ts", dirty: true },
      ],
      activeId: "/rootA/x.ts",
    });
    expect(JSON.parse(map.get(WORKBENCH_TABS_KEY)!)).toEqual({
      tabs: [
        { id: "files", kind: "files", label: "Files" },
        { id: "/rootA/x.ts", kind: "file", label: "x.ts" },
      ],
      activeId: "/rootA/x.ts",
    });
    expect(loadStoredWorkbenchTabs()).toEqual({
      tabs: [
        { id: "files", kind: "files", label: "Files", dirty: false },
        { id: "/rootA/x.ts", kind: "file", label: "x.ts", dirty: false },
      ],
      activeId: "/rootA/x.ts",
    });
  });

  it("placeholders never persist; an active placeholder falls back to the first persisted tab", () => {
    const map = fakeSession();
    persistWorkbenchTabs({
      tabs: [
        { id: "w1", kind: "placeholder", label: "demo", dirty: false },
        { id: "/a", kind: "file", label: "a", dirty: false },
      ],
      activeId: "w1",
    });
    // The record names ONLY decodable tabs -- an activeId outside them would
    // make the whole record garbage on the next boot.
    expect(JSON.parse(map.get(WORKBENCH_TABS_KEY)!)).toEqual({
      tabs: [{ id: "/a", kind: "file", label: "a" }],
      activeId: "/a",
    });
    persistWorkbenchTabs({ tabs: [{ id: "w1", kind: "placeholder", label: "demo", dirty: false }], activeId: "w1" });
    expect(JSON.parse(map.get(WORKBENCH_TABS_KEY)!)).toEqual({ tabs: [], activeId: null });
  });

  it("empty persists as empty and decodes as empty (close all, reload, see none)", () => {
    const map = fakeSession();
    persistWorkbenchTabs({ tabs: [], activeId: null });
    expect(map.has(WORKBENCH_TABS_KEY)).toBe(true);
    expect(loadStoredWorkbenchTabs()).toEqual({ tabs: [], activeId: null });
  });

  it("garbage decodes to null (zero tabs, silently): junk JSON, wrong shapes, unknown kinds, empty/dup ids, a bad activeId", () => {
    const map = fakeSession();
    const junk: Array<[string, unknown]> = [
      ["unparseable", "{not json"],
      ["array record", "[]"],
      ["string record", '"tabs"'],
      ["null record", "null"],
      ["tabs not an array", { tabs: "nope", activeId: null }],
      ["unknown kind", { tabs: [{ id: "a", kind: "editor", label: "a" }], activeId: "a" }],
      ["empty id", { tabs: [{ id: "", kind: "file", label: "a" }], activeId: "" }],
      ["non-string label", { tabs: [{ id: "a", kind: "file", label: 7 }], activeId: "a" }],
      ["entry not an object", { tabs: [7], activeId: "a" }],
      ["duplicate ids", { tabs: [{ id: "a", kind: "file", label: "a" }, { id: "a", kind: "files", label: "b" }], activeId: "a" }],
      ["activeId outside the list", { tabs: [{ id: "a", kind: "file", label: "a" }], activeId: "ghost" }],
      ["non-empty with activeId null", { tabs: [{ id: "a", kind: "file", label: "a" }], activeId: null }],
      ["empty with an activeId", { tabs: [], activeId: "a" }],
    ];
    for (const [, raw] of junk) {
      map.set(WORKBENCH_TABS_KEY, typeof raw === "string" ? raw : JSON.stringify(raw));
      expect(loadStoredWorkbenchTabs()).toBeNull(); // the row label above names a failure
    }
  });

  it("throwing storage: load decodes null, persist swallows -- the pane lives on in memory", () => {
    (window as unknown as Record<string, unknown>).sessionStorage = new ThrowingStorage();
    expect(loadStoredWorkbenchTabs()).toBeNull();
    expect(() => persistWorkbenchTabs({ tabs: [], activeId: null })).not.toThrow();
  });

  it("sessionStorage only: localStorage is never read, never written (chat.ts:781-789 doctrine)", () => {
    const calls: string[] = [];
    (window as unknown as Record<string, unknown>).localStorage = {
      getItem: () => void calls.push("get"),
      setItem: () => void calls.push("set"),
      removeItem: () => void calls.push("remove"),
    };
    try {
      expect(loadStoredWorkbenchTabs()).toBeNull(); // no window.sessionStorage installed
      persistWorkbenchTabs({ tabs: [{ id: "a", kind: "file", label: "a", dirty: false }], activeId: "a" });
    } finally {
      delete (window as unknown as Record<string, unknown>).localStorage;
    }
    expect(calls).toEqual([]);
  });

  it("seed re-docks the stored set in order on the target store and lands the stored active tab", () => {
    const map = fakeSession();
    const store = createWorkbenchStore();
    map.set(WORKBENCH_TABS_KEY, "{garbage");
    seedWorkbenchStoreFromStorage(store); // null record: the store keeps what it has
    expect(store.get()).toEqual({ tabs: [], activeId: null });
    map.set(
      WORKBENCH_TABS_KEY,
      JSON.stringify({
        tabs: [
          { id: "files", kind: "files", label: "Files" },
          { id: "/a", kind: "file", label: "a" },
          { id: "/b", kind: "file", label: "b" },
        ],
        activeId: "/a",
      }),
    );
    seedWorkbenchStoreFromStorage(store);
    expect(store.get().tabs.map((t) => t.id)).toEqual(["files", "/a", "/b"]);
    // The STORED active tab wins, not the last-opened one (open activates as
    // it docks; the trailing activate corrects it).
    expect(store.get().activeId).toBe("/a");
    map.set(WORKBENCH_TABS_KEY, JSON.stringify({ tabs: [], activeId: null }));
    seedWorkbenchStoreFromStorage(store); // empty record re-opens nothing
    expect(store.get().activeId).toBe("/a");
  });
});

// ── Workspace-tree dock pin (shell projection) ─────────────────────────────
// The pin is PURE PROJECTION (see the workbench.tsx header): while pinned
// the "files" tab leaves the strip and its body becomes the fixed left
// column; the store never learns. The app-level truth (persistence, the
// width gate, the click handler) is pinned in app-workbench.test.tsx; this suite
// pins what the shell renders for each (pinned, available, wired) combo.

describe("workspace-tree dock pin (shell projection)", () => {
  const idleTree = () => ({ pinned: false, available: true, onToggle: () => {} });

  it("unpinned + available: the button rides right of Refresh in the tree header; the layout stays flat", () => {
    let toggled = 0;
    const h = harness({ wireTree: true, treePin: { ...idleTree(), onToggle: () => toggled++ } });
    h.panel.toggle(); // open the pane
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    const pin = h.q("#workbench-tree-pin");
    expect(pin).toBeTruthy();
    // The header's right group: Refresh first, the pin immediately right.
    const kids = h.q(".ft-header-actions")!.children;
    expect(kids[0]!.getAttribute("aria-label")).toBe("Refresh");
    expect(kids[1]!).toBe(pin!);
    expect(pin!.getAttribute("aria-expanded")).toBe("false"); // the PINNED state, unpressed
    expect(pin!.textContent).toBe(""); // glyph-only chrome
    expect(pin!.querySelector("svg[aria-hidden='true']")).toBeTruthy();
    // The lined dock: three bars, no solid column (the workbench fill is
    // height 14 -- the mirror of that is what this is NOT).
    expect(pin!.querySelectorAll("rect[height='3.2']")).toHaveLength(3);
    expect(pin!.querySelector("rect[height='14']")).toBeNull();
    // Flat panel: no column, no class, the tree is the active tab's body.
    expect(h.q(".workbench-tree-col")).toBeNull();
    expect((h.q("#workbench-panel")!.getAttribute("class") ?? "")).not.toContain("workbench-tree-pinned");
    expect(h.q("#workbench-body .file-tree")).toBeTruthy();
    pin!.click();
    expect(toggled).toBe(1); // the shell owns no state: it only calls
  });

  it("pinned with ONLY the files tab: strip gone (nothing to select), tree docked, honest empty body, no entry button", () => {
    const h = harness({ wireTree: true, treePin: { pinned: true, available: true, onToggle: () => {} } });
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    expect(h.q("#workbench-panel")!.getAttribute("class")).toContain("workbench-tree-pinned");
    expect(h.q("#workbench-tabs")).toBeNull(); // zero stripTabs: no empty tablist widget
    expect(h.q("#workbench-open-files")).toBeNull(); // the tree is already docked
    expect(h.q("#workbench-empty")!.textContent).toBe("Files will open here");
    const col = h.q(".workbench-tree-col");
    expect(col).toBeTruthy();
    expect(col!.querySelector(".ft-header-label")!.textContent).toBe("Workspace");
    expect(h.q("#workbench-body .file-tree")).toBeNull(); // never doubled into the body
    expect(h.q("#workbench-tree-pin")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("pinned with a file tab: the file keeps the strip and the body column beside the docked tree", () => {
    const h = harness({ wireTree: true, treePin: { pinned: true, available: true, onToggle: () => {} } });
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    h.tabs.open({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    expect(h.q("#wtab-files")).toBeNull(); // the files tab has no seat
    expect(h.q("#workbench-tabs")!.querySelectorAll(".workbench-tab")).toHaveLength(1);
    expect(h.q("#workbench-empty")).toBeNull(); // the viewer owns the body again
    expect(h.q(".workbench-tree-col .file-tree")).toBeTruthy();
  });

  it("gate refused (available=false): no button anywhere, and nothing docks", () => {
    const h = harness({ wireTree: true, treePin: { pinned: false, available: false, onToggle: () => {} } });
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    expect(h.q("#workbench-tree-pin")).toBeNull();
    expect(h.q("#wtab-files")).toBeTruthy(); // the plain tab life
    expect(h.q(".workbench-tree-col")).toBeNull();
  });

  it("a pin without a wired tree docks NOTHING: the shell ignores the state entirely", () => {
    const h = harness({ treePin: { pinned: true, available: true, onToggle: () => {} } }); // shell-only: no fileTree wire
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    expect(h.q("#workbench-tree-pin")).toBeNull();
    expect((h.q("#workbench-panel")!.getAttribute("class") ?? "")).not.toContain("workbench-tree-pinned");
    expect(h.q("#wtab-files")).toBeTruthy();
  });

  it("the tree-resize seam twin mounts ONLY beside a docked column (pinned + wired)", () => {
    // Pinned + wired: a focusable separator rides the column's right edge.
    const h = harness({
      wireTree: true,
      treePin: { pinned: true, available: true, onToggle: () => {} },
      treeResize: true,
    });
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    const twin = h.q("#tree-col-resize");
    expect(twin).toBeTruthy();
    expect(twin!.getAttribute("role")).toBe("separator");
    expect(twin!.getAttribute("aria-orientation")).toBe("vertical");
    expect(twin!.getAttribute("aria-label")).toBe("Resize workspace tree width");
    expect(twin!.getAttribute("aria-valuenow")).toBe("240");
    expect(twin!.getAttribute("tabindex")).toBe("0");
    // The handlers are the app's (a real seam on the app side; app-workbench.test.tsx
    // drives the actual drag). Here: the twin forwards the gestures.
    twin!.dispatchEvent({ type: "dblclick", currentTarget: twin } as unknown as Event);
    expect(h.resizeCounts.reset).toBe(1);
  });

  it("the twin is absent when the column is not docked (unpinned) or the seam is unwired", () => {
    const off = harness({
      wireTree: true,
      treePin: { pinned: false, available: true, onToggle: () => {} },
      treeResize: true,
    });
    off.panel.toggle();
    off.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    expect(off.q("#tree-col-resize")).toBeNull(); // flat life: no column, no twin

    const bare = harness({ wireTree: true, treePin: { pinned: true, available: true, onToggle: () => {} } });
    bare.panel.toggle();
    bare.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    expect(bare.q("#tree-col-resize")).toBeNull(); // the shell mounts it ONLY when the app wires the seam
  });
});

// ── Sticky tree tab (wired, unpinned) ──────────────────────────────────────

describe("sticky tree tab (wired, unpinned)", () => {
  it("zero tabs: the strip carries the glyph seat; the click runs the opener", () => {
    let opened = 0;
    const h = harness({ wireTree: true, onOpenFiles: () => opened++ });
    h.panel.toggle();
    const tab = h.q("#wtab-files") as HTMLElement;
    expect(tab).toBeTruthy();
    expect(tab.getAttribute("aria-selected")).toBe("false");
    expect(tab.getAttribute("aria-controls")).toBeNull(); // no panel behind it yet
    expect(tab.getAttribute("title")).toBe("Files");
    expect(tab.querySelector("svg")).toBeTruthy(); // the glyph speaks, not text
    expect(tab.textContent).toBe("");
    expect(h.q(".workbench-tab-close")).toBeNull(); // sticky: no X
    expect(h.q("#workbench-open-files")).toBeNull(); // the seat IS the entry
    expect(h.q("#workbench-empty")).toBeTruthy(); // the body line stays honest
    tab.click();
    expect(opened).toBe(1); // the shell owns no state: it only calls
  });

  it("the stored files tab keeps the glyph seat with no close; file tabs keep theirs", () => {
    const h = harness({ wireTree: true, onOpenFiles: () => {} });
    h.panel.toggle();
    h.tabs.open({ id: "files", kind: "files", label: "Files", dirty: false });
    h.tabs.open({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    const wrappers = Array.from(h.q("#workbench-tabs")!.querySelectorAll(".workbench-tab"));
    expect(wrappers).toHaveLength(2); // no synthetic twin beside the stored seat
    const filesBtn = h.q("#wtab-files") as HTMLElement;
    expect(filesBtn.getAttribute("aria-controls")).toBe("wpanel-files");
    expect(filesBtn.querySelector("svg")).toBeTruthy();
    expect(wrappers[0]!.querySelector(".workbench-tab-close")).toBeNull();
    expect(wrappers[1]!.querySelector(".workbench-tab-close")).toBeTruthy();
  });

  it("pinned: no seat at all; the docked column is the tree", () => {
    const h = harness({
      wireTree: true,
      treePin: { pinned: true, available: true, onToggle: () => {} },
      onOpenFiles: () => {},
    });
    h.panel.toggle();
    expect(h.q("#wtab-files")).toBeNull();
    expect(h.q("#workbench-tabs")).toBeNull();
  });
});

// ── retargetTab (rename: identity follows the file) ─────────────────────────

describe("retargetTab", () => {
  it("re-points the id + label IN PLACE (position/dirty kept, active follows)", () => {
    let s = openTabState(emptyWorkbenchState(), { id: "a", kind: "file", label: "a", dirty: false });
    s = openTabState(s, { id: "b", kind: "file", label: "b", dirty: true });
    const t = retargetTab(s, "b", "b2", "b2");
    expect(t.tabs.map((x) => x.id)).toEqual(["a", "b2"]); // same slot, order kept
    expect(t.tabs[1]!.dirty).toBe(true); // state hung off the tab rides
    expect(t.tabs[1]!.label).toBe("b2");
    expect(t.activeId).toBe("b2"); // the active tab follows its identity
  });

  it("unknown id, self-retarget and ID COLLISION all change nothing (no double-keyed strip)", () => {
    let s = openTabState(emptyWorkbenchState(), { id: "a", kind: "file", label: "a", dirty: false });
    s = openTabState(s, { id: "b", kind: "file", label: "b", dirty: false });
    expect(retargetTab(s, "ghost", "x")).toBe(s);
    expect(retargetTab(s, "a", "a")).toBe(s);
    expect(retargetTab(s, "a", "b")).toBe(s);
  });

  it("the store notifies exactly once per actual retarget, never on a no-op", () => {
    const store = createWorkbenchStore();
    store.open({ id: "a", kind: "file", label: "a", dirty: false });
    let notifies = 0;
    store.subscribe(() => notifies++);
    store.retarget("a", "b", "b");
    expect(notifies).toBe(1);
    store.retarget("a", "c"); // stale id: no notify
    expect(notifies).toBe(1);
  });
});
