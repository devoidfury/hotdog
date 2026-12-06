/// <reference lib="dom" />
// Close-button reveal: the pass that stamps .clipped on the wrappers whose
// label actually ellipsizes (workbench.tsx measures, styles.css hides). The
// pins are the ones the oscillation trap leaves behind: every decision follows
// a SHOWN-state measurement (class stripped first), only the strip's own render
// and its ONE width observer drive a pass, and the sticky files seat (no ×) is
// inert.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { WorkbenchPanel } from "@extensions/webui/ui/files/workbench.tsx";
import {
  createWorkbenchStore,
  type WorkbenchStore,
  type WorkbenchTab,
} from "@extensions/webui/ui/files/workbench-state.ts";
import { emptyFileTree } from "@extensions/webui/ui/files/tree.tsx";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const tab = (id: string, kind: WorkbenchTab["kind"] = "file"): WorkbenchTab => ({
  id,
  kind,
  label: id,
  dirty: false,
});

// ── Kit geometry ───────────────────────────────────────────────────────────
// The kit has no layout, so the two numbers the pass reads ride the element:
// plain fields (undefined on every untouched label, and `undefined >
// undefined` is false: nothing clips by default).

let clipReads = 0;

function setWidths(label: HTMLElement, scrollWidth: number, clientWidth: number): void {
  const box = label as unknown as { scrollWidth: number; clientWidth: number };
  box.scrollWidth = scrollWidth;
  box.clientWidth = clientWidth;
}

/** A label whose own width flips with its wrapper's .clipped class (hiding the
 *  × is what hands the width back), counting the reads: the only shape that
 *  tells a shown-state measurement apart from the last-observed width. */
function flipWidths(label: HTMLElement, wrapper: HTMLElement, scroll: number, shown: number, hidden: number): void {
  Object.defineProperty(label, "scrollWidth", {
    configurable: true,
    get: () => {
      clipReads++;
      return scroll;
    },
  });
  Object.defineProperty(label, "clientWidth", {
    configurable: true,
    get: () => (wrapper.classList.contains("clipped") ? hidden : shown),
  });
}

// ── The strip's single width observer ──────────────────────────────────────

class FakeRO {
  static instances: FakeRO[] = [];
  targets: unknown[] = [];
  disconnects = 0;

  constructor(private cb: () => void) {
    FakeRO.instances.push(this);
  }

  observe(target: unknown): void {
    this.targets.push(target);
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnects++;
    this.targets = [];
  }

  fire(): void {
    this.cb();
  }
}

let savedRO: unknown;
let mounted: Mounted | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  savedRO = (globalThis as Record<string, unknown>).ResizeObserver;
  (globalThis as Record<string, unknown>).ResizeObserver = FakeRO;
  FakeRO.instances.length = 0;
});

afterEach(() => {
  mounted?.unmount();
  container?.remove();
  mounted = null;
  container = null;
  if (savedRO === undefined) delete (globalThis as Record<string, unknown>).ResizeObserver;
  else (globalThis as Record<string, unknown>).ResizeObserver = savedRO;
});

function mountPanel(
  tabs: WorkbenchStore,
  opts: { wireTree?: boolean; onOpenFiles?: () => void } = {},
): { setCollapsed: (collapsed: boolean) => void; rerender: () => void } {
  container = document.createElement("div");
  document.body.appendChild(container);
  let collapsed = false;
  const view = () => (
    <main>
      <WorkbenchPanel
        collapsed={collapsed}
        width={420}
        min={320}
        max={800}
        state={tabs.get()}
        onActivate={(id: string) => tabs.activate(id)}
        onCloseTab={(id: string) => tabs.close(id)}
        onReorder={(dragId: string, targetId: string) => tabs.move(dragId, targetId)}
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
  return {
    setCollapsed(next: boolean): void {
      collapsed = next;
      mounted?.render(view());
    },
    rerender(): void {
      mounted?.render(view());
    },
  };
}

/** The pass rides a microtask queued by the render, so one await lands after
 *  the commit that gave the labels their (faked) widths. */
const settled = async (): Promise<void> => {
  await Promise.resolve();
};

const strip = (): HTMLElement => container!.querySelector("#workbench-tabs") as HTMLElement;
const wrappers = (): HTMLElement[] => Array.from(container!.querySelectorAll("#workbench-tabs .workbench-tab")) as HTMLElement[];
const labels = (): HTMLElement[] => Array.from(container!.querySelectorAll("#workbench-tabs [role=tab]")) as HTMLElement[];
const titleOf = (wrapper: HTMLElement): string => (wrapper.children[0] as HTMLElement).getAttribute("title") ?? "";
const clippedTitles = (): string[] =>
  wrappers().filter((w) => w.classList.contains("clipped")).map(titleOf);

describe("workbench close-button reveal (.clipped pass)", () => {
  it("the post-render pass stamps .clipped on the clipping wrappers only, and on the fitting ones never", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    tabs.open(tab("/deep/nested/whatever-long-name.tsx"));
    tabs.open(tab("/a.ts"));
    tabs.open(tab("/deep/another/really/long/name.ts"));
    mountPanel(tabs);
    // Geometry lands after the commit but before the queued pass reads.
    setWidths(labels()[1]!, 300, 100);
    setWidths(labels()[2]!, 100, 100);
    setWidths(labels()[3]!, 101, 100);
    await settled();
    expect(clippedTitles()).toEqual(["/deep/nested/whatever-long-name.tsx", "/deep/another/really/long/name.ts"]);
  });

  it("a second pass after a reorder re-decides from the labels, not from the last verdict", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/a.ts"));
    tabs.open(tab("/b.ts"));
    mountPanel(tabs);
    setWidths(labels()[0]!, 300, 100); // /a.ts clips
    setWidths(labels()[1]!, 100, 100); // /b.ts fits
    await settled();
    expect(clippedTitles()).toEqual(["/a.ts"]);
    // Swap both verdicts AND the order in one go: only a fresh measurement of
    // the moved labels lands the expected answer.
    setWidths(labels()[0]!, 100, 100);
    setWidths(labels()[1]!, 300, 100);
    tabs.move("/b.ts", "/a.ts"); // strip: /b.ts, /a.ts
    await settled();
    expect(wrappers().map(titleOf)).toEqual(["/b.ts", "/a.ts"]);
    expect(clippedTitles()).toEqual(["/b.ts"]);
  });

  it("every decision follows a shown-state measurement (class stripped first), never the last-observed width", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/flip.ts"));
    tabs.open(tab("/fit.ts"));
    mountPanel(tabs);
    const ro = FakeRO.instances[0]!;
    // Clips only while the × is in flow (150 of 100 shown, 200 hidden): a pass
    // that read the hidden state would strip the class and un-hide the ×.
    flipWidths(labels()[0]!, wrappers()[0]!, 150, 100, 200);
    setWidths(labels()[1]!, 50, 100);
    await settled();
    expect(wrappers()[0]!.classList.contains("clipped")).toBe(true);
    clipReads = 0;
    ro.fire(); // a second pass, starting from the hidden state
    expect(wrappers()[0]!.classList.contains("clipped")).toBe(true); // no flicker, no loop
    expect(clipReads).toBe(1); // one read per label per pass, not a re-measure spiral

    // Mirror shape: fits when shown, would "clip" if measured hidden. A stale
    // class must die there and never come back.
    setWidths(labels()[1]!, 150, 200);
    wrappers()[1]!.classList.add("clipped");
    ro.fire();
    expect(wrappers()[1]!.classList.contains("clipped")).toBe(false);
  });

  it("one observer on the strip element, never per label; the pass never writes the store", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/a.ts"));
    mountPanel(tabs);
    expect(FakeRO.instances).toHaveLength(1);
    expect(FakeRO.instances[0]!.targets).toEqual([strip()]);
    let notifies = 0;
    tabs.subscribe(() => notifies++);
    setWidths(labels()[0]!, 400, 100); // the panel narrowed
    FakeRO.instances[0]!.fire();
    expect(clippedTitles()).toEqual(["/a.ts"]);
    setWidths(labels()[0]!, 100, 100); // and widened back
    FakeRO.instances[0]!.fire();
    expect(clippedTitles()).toEqual([]);
    expect(notifies).toBe(0); // classList only: a store write here would loop
    expect(FakeRO.instances).toHaveLength(1);
  });

  it("activation re-stamps the verdict the diff's class sync wiped; an unchanged re-render measures nothing", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/a.ts"));
    tabs.open(tab("/b.ts")); // active
    const { rerender } = mountPanel(tabs);
    flipWidths(labels()[0]!, wrappers()[0]!, 300, 100, 200);
    setWidths(labels()[1]!, 100, 100);
    await settled();
    expect(clippedTitles()).toEqual(["/a.ts"]);

    clipReads = 0;
    rerender(); // same tabs, same active: the strip is byte-identical
    await settled();
    expect(clipReads).toBe(0); // no forced layout for a patch that changed nothing

    labels()[0]!.click(); // the flip rewrites the wrapper's class over the stamp
    await settled();
    expect(tabs.get().activeId).toBe("/a.ts");
    expect(wrappers()[0]!.classList.contains("active")).toBe(true);
    expect(wrappers()[0]!.classList.contains("clipped")).toBe(true); // re-stamped
    expect(clipReads).toBeGreaterThan(0);
  });

  it("the observer re-measures live and dies with the strip (collapse included)", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/deep/nested/whatever-long-name.tsx"));
    const { setCollapsed } = mountPanel(tabs);
    const ro = FakeRO.instances[0]!;
    setWidths(labels()[0]!, 300, 100);
    await settled();
    expect(clippedTitles()).toEqual(["/deep/nested/whatever-long-name.tsx"]);
    setCollapsed(true);
    expect(container!.querySelector("#workbench-tabs")).toBe(null);
    expect(ro.disconnects).toBe(1);
    expect(() => ro.fire()).not.toThrow(); // a late callback on a dead strip is a no-op
    setCollapsed(false);
    setWidths(labels()[0]!, 300, 100); // the fresh node, fresh geometry
    await settled();
    expect(FakeRO.instances).toHaveLength(2); // the new node got its own observer
    expect(FakeRO.instances[1]!.targets).toEqual([strip()]);
    expect(clippedTitles()).toEqual(["/deep/nested/whatever-long-name.tsx"]);
    expect(ro.disconnects).toBe(1); // the dead one stayed dead
  });

  it("the synthetic files seat is inert: no × to hide, no class, no crash", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("/a.ts"));
    mountPanel(tabs, { wireTree: true, onOpenFiles: () => {} });
    const seat = document.querySelector("#wtab-files") as HTMLElement;
    setWidths(seat, 900, 10); // clip it hard
    setWidths(labels()[1]!, 300, 100);
    await settled();
    expect(seat.parentElement!.classList.contains("clipped")).toBe(false);
    expect(seat.parentElement!.querySelector(".workbench-tab-close")).toBe(null);
    expect(clippedTitles()).toEqual(["/a.ts"]); // the neighbor still decides
  });

  it("a stored files tab is inert the same way", async () => {
    const tabs = createWorkbenchStore();
    tabs.open(tab("files", "files"));
    tabs.open(tab("/deep/nested/whatever-long-name.tsx"));
    mountPanel(tabs);
    setWidths(labels()[0]!, 900, 10);
    setWidths(labels()[1]!, 300, 100);
    await settled();
    expect(wrappers()[0]!.classList.contains("clipped")).toBe(false);
    expect(wrappers()[0]!.querySelector(".workbench-tab-close")).toBe(null);
    expect(clippedTitles()).toEqual(["/deep/nested/whatever-long-name.tsx"]);
  });
});
