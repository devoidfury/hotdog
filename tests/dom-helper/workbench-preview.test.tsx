/// <reference lib="dom" />
// DOM tests for the preview-tab SHELL: what the strip RENDERS for the
// preview state (workbench.tsx) and what the codec writes. The state
// machine is pinned in tests/extensions/webui-workbench-state.test.ts; the
// app wiring in app-files.test.tsx's preview section.

import { describe, it, expect, afterEach } from "bun:test";
import {
  persistWorkbenchTabs,
  loadStoredWorkbenchTabs,
  WORKBENCH_TABS_KEY,
  WORKBENCH_PREVIEW_HINT_KEY,
  previewHintAtom,
  WorkbenchPanel,
} from "@extensions/webui/ui/files/workbench.tsx";
import { createWorkbenchStore, type WorkbenchStore } from "@extensions/webui/ui/files/workbench-state.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

interface H {
  store: WorkbenchStore;
  promotes: string[];
  q: (sel: string) => HTMLElement | null;
  rerender: () => void;
  destroy: () => void;
}

let current: H | null = null;

function harness(): H {
  const store = createWorkbenchStore();
  const promotes: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  let app: Mounted | null = null;

  const tree = () => (
    <div id="main-ui">
      <WorkbenchPanel
        collapsed={false}
        width={420}
        min={320}
        max={1680}
        state={store.get()}
        onActivate={(id) => store.activate(id)}
        onCloseTab={(id) => store.close(id)}
        onPromoteTab={(id) => {
          promotes.push(id);
          store.promote(id);
        }}
        onResizeStart={() => {}}
        onResizeMove={() => {}}
        onResizeEnd={() => {}}
        onResizeKey={() => {}}
        onResizeReset={() => {}}
      />
    </div>
  );

  app = mount(tree(), container as unknown as DomNode);
  store.subscribe(() => app!.render(tree()));

  const h: H = {
    store,
    promotes,
    q: (sel) => container.querySelector(sel) as HTMLElement | null,
    rerender: () => app!.render(tree()),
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
  previewHintAtom(true); // the atom outlives the storage stub: reset by hand
  delete (window as unknown as Record<string, unknown>).sessionStorage;
});

const wrappers = (): HTMLElement[] =>
  Array.from(document.querySelectorAll("#workbench-tabs .workbench-tab")) as HTMLElement[];

describe("preview tab shell projection", () => {
  it("the preview wrapper wears .preview; a permanent tab next to it does not", () => {
    const h = harness();
    h.store.open({ id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false });
    h.store.openPreview({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    expect(wrappers()[0]!.className).not.toContain("preview");
    expect(wrappers()[1]!.className).toContain("workbench-tab");
    expect(wrappers()[1]!.className).toContain("preview");
    // The label itself is the styled node (styles.css: .workbench-tab.preview
    // .workbench-tab-label) and keeps its identity chrome.
    const label = wrappers()[1]!.querySelector(".workbench-tab-label") as HTMLElement;
    expect(label.getAttribute("title")).toBe("/a.ts");
    expect(label.textContent).toBe("a.ts");
  });

  it("double-click on the preview promotes IN PLACE: same seat, same body, flag flipped", () => {
    const h = harness();
    h.store.open({ id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false });
    h.store.openPreview({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    const before = h.store.get();
    const bodyBefore = h.q(".workbench-tab-body");
    expect(bodyBefore).toBeTruthy();
    const label = wrappers()[1]!.querySelector(".workbench-tab-label") as HTMLElement;
    label.dispatchEvent({ type: "dblclick", currentTarget: label } as unknown as Event);
    expect(h.promotes).toEqual(["/a.ts"]); // the shell only calls; the store owns the flip
    const after = h.store.get();
    expect(after.tabs.map((t) => t.id)).toEqual(before.tabs.map((t) => t.id)); // no recreate
    expect(after.tabs[1]!.preview).toBe(false);
    expect(wrappers()[1]!.className).not.toContain("preview");
    // The body node survives the flip (same keyed seat -- promote never
    // remounts the tab's body).
    expect(h.q(".workbench-tab-body")).toBe(bodyBefore);
  });

  it("double-click on a PERMANENT tab is inert: no promote call, no state change", () => {
    const h = harness();
    h.store.open({ id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false });
    const label = wrappers()[0]!.querySelector(".workbench-tab-label") as HTMLElement;
    label.dispatchEvent({ type: "dblclick", currentTarget: label } as unknown as Event);
    expect(h.promotes).toEqual([]);
    expect(h.store.get().tabs[0]).toEqual({ id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false });
  });

  it("single click on a preview tab only activates: it never promotes", () => {
    const h = harness();
    h.store.open({ id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false });
    h.store.openPreview({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    (wrappers()[1]!.querySelector(".workbench-tab-label") as HTMLElement).click();
    expect(h.promotes).toEqual([]);
    expect(h.store.get().tabs[1]!.preview).toBe(true);
  });
});

describe("preview persistence rule", () => {
  it("preview tabs never persist; an active preview falls back to the first committed tab", () => {
    const map = new Map<string, string>();
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
    persistWorkbenchTabs({
      tabs: [
        { id: "files", kind: "files", label: "Files", dirty: false },
        { id: "/keep.txt", kind: "file", label: "keep.txt", dirty: false },
        { id: "/a.ts", kind: "file", label: "a.ts", dirty: false, preview: true },
      ],
      activeId: "/a.ts", // the preview owned the seat: the record falls back
    });
    expect(JSON.parse(map.get(WORKBENCH_TABS_KEY)!)).toEqual({
      tabs: [
        { id: "files", kind: "files", label: "Files" },
        { id: "/keep.txt", kind: "file", label: "keep.txt" },
      ],
      activeId: "files",
    });
    // A preview as the ONLY tab: the record persists as empty (the
    // close-everything-reload doctrine), never as a resurrected permanent.
    persistWorkbenchTabs({
      tabs: [{ id: "/a.ts", kind: "file", label: "a.ts", dirty: false, preview: true }],
      activeId: "/a.ts",
    });
    expect(loadStoredWorkbenchTabs()).toEqual({ tabs: [], activeId: null });
  });
});
describe("the preview-vs-pin gesture hint", () => {
  const map = new Map<string, string>();
  function stubSession(): void {
    map.clear();
    (window as unknown as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
    };
  }

  it("rides the strip while a preview tab is open; no preview tab, no note", () => {
    stubSession();
    const h = harness();
    expect(h.q("#workbench-preview-hint")).toBeNull(); // zero tabs
    h.store.openPreview({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    const hint = h.q("#workbench-preview-hint");
    expect(hint).toBeTruthy();
    expect(hint!.textContent).toContain("Double-click");
    // The note names both halves of the gesture: promote + preview-until-changed.
    expect(hint!.textContent).toContain("preview");
    // Promoting the only preview removes the note's subject.
    h.store.promote("/a.ts");
    expect(h.q("#workbench-preview-hint")).toBeNull();
  });

  it("dismissal removes the note AND persists for the session", () => {
    stubSession();
    const h = harness();
    h.store.openPreview({ id: "/a.ts", kind: "file", label: "a.ts", dirty: false });
    expect(h.q("#workbench-preview-hint")).toBeTruthy();
    (h.q(".workbench-preview-hint-dismiss") as HTMLElement).click();
    // The click flips the atom and writes the key; the panel's next paint
    // (the app subscribes the atom through filesAtoms) drops the note.
    expect(previewHintAtom()).toBe(false);
    expect(map.get(WORKBENCH_PREVIEW_HINT_KEY)).toBe("1");
    h.rerender();
    expect(h.q("#workbench-preview-hint")).toBeNull();
    // A NEW preview tab in the same session stays silent: the dismissal
    // outlives the tab that triggered the note.
    h.store.openPreview({ id: "/b.ts", kind: "file", label: "b.ts", dirty: false });
    expect(h.q("#workbench-preview-hint")).toBeNull();
  });
});
