/// <reference lib="dom" />
// Performance contract pins for the editor minimap rail: zero layout reads in
// the render/scroll-repaint/drag-move hot paths, a once-per-press mousedown
// snapshot, cached marks/cursor group vnodes that bail out of the JSX diff on
// scroll, bounded ~2px mark buckets, and rail-height caching that skips the
// redundant mount repaint when the height equals the fallback. Geometry is
// injected through the real channels (clientHeight / scroll events / a fake
// rect at press time) and reads are counted per node; no mock.module.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { FileEditor, editorMinimapCacheEntry } from "@extensions/webui/ui/files/editor/editor.tsx";
import {
  bufferFromContent,
  setCaret,
  type EditorSession,
  type TextBuffer,
} from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { marksAtom } from "@extensions/webui/ui/files/status.ts";
import type { GutterMark } from "@utils/diff.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

class FakeRO {
  static instances: FakeRO[] = [];
  observed: unknown[] = [];
  private cb: () => void;

  constructor(cb: () => void) {
    this.cb = cb;
    FakeRO.instances.push(this);
  }

  observe(el: unknown): void {
    this.observed.push(el);
  }

  disconnect(): void {
    this.observed.length = 0;
  }

  fire(): void {
    this.cb();
  }
}

let savedRO: unknown;
const globalBag = globalThis as unknown as { ResizeObserver?: unknown };

let current: Mounted | null = null;
afterEach(() => {
  current?.unmount();
  current = null;
  marksAtom({});
  if (savedRO === undefined) delete globalBag.ResizeObserver;
  else globalBag.ResizeObserver = savedRO;
});

beforeEach(() => {
  savedRO = globalBag.ResizeObserver;
  FakeRO.instances.length = 0;
  globalBag.ResizeObserver = FakeRO;
});

let paths = 0;
const nextPath = (): string => `/rootA/mmperf/f${paths++}.ts`;

interface Rect {
  x: number;
  y: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const rectAt = (top: number, height: number, left = 0, width = 26): Rect => ({
  x: left,
  y: top,
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
});

const styleNumber = (el: Element, prop: string): number => {
  const raw = el.getAttribute("style") ?? "";
  const m = new RegExp(`(?:^|;)${prop}:([^;]+)`).exec(raw);
  return m ? parseFloat(m[1]!) : NaN;
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const fireRO = (): void => {
  const ro = FakeRO.instances[FakeRO.instances.length - 1];
  if (!ro) throw new Error("expected a ResizeObserver instance");
  ro.fire();
};

function mountEditor(buffer: TextBuffer, opts: { wrap?: boolean; marks?: (GutterMark | null)[] } = {}): {
  path: string;
  host: HTMLElement;
  commits: EditorSession[];
  rerender: (nextBuffer?: TextBuffer, nextWrap?: boolean) => void;
} {
  const path = nextPath();
  if (opts.marks) marksAtom({ [path]: opts.marks });
  let wrap = opts.wrap === true;
  const holder = { session: { path, buffer, baseMtimeMs: 1, saving: false } as EditorSession };
  const commits: EditorSession[] = [];
  const node = (): JSX.Element => (
    <FileEditor
      path={path}
      session={holder.session}
      lang="typescript"
      guessed="typescript"
      showWs={false}
      wrap={wrap}
      onCommit={(_p: string, next: EditorSession): void => {
        commits.push(next);
        holder.session = next;
        render();
      }}
      onSave={noop}
      onReload={noop}
      onToggleWs={noop}
      onToggleWrap={noop}
    />
  );
  const render = (): void => {
    current!.render(node());
  };
  const host = document.createElement("div");
  current = mount(node(), host as unknown as DomNode);
  return {
    path,
    host: host as unknown as HTMLElement,
    commits,
    rerender: (nextBuffer?: TextBuffer, nextWrap?: boolean): void => {
      if (nextBuffer) holder.session = { ...holder.session, buffer: nextBuffer };
      if (nextWrap !== undefined) wrap = nextWrap;
      render();
    },
  };
}

interface Reads {
  railRect: number;
  railClientHeight: number;
  vpScrollHeight: number;
  vpClientHeight: number;
}

/** Count layout reads on the rail rect + viewport scroll/client heights. */
function instrumentReads(
  rail: HTMLElement,
  vp: HTMLElement,
  rect: Rect,
  vpMetrics: { scrollHeight: number; clientHeight: number },
): Reads {
  const reads: Reads = { railRect: 0, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 };
  Object.defineProperty(rail, "getBoundingClientRect", {
    configurable: true,
    value: (): Rect => {
      reads.railRect++;
      return rect;
    },
  });
  let railH = (rail as unknown as { clientHeight?: number }).clientHeight ?? 0;
  Object.defineProperty(rail, "clientHeight", {
    configurable: true,
    get(): number {
      reads.railClientHeight++;
      return railH;
    },
    set(v: number): void {
      railH = v;
    },
  });
  let sh = vpMetrics.scrollHeight;
  Object.defineProperty(vp, "scrollHeight", {
    configurable: true,
    get(): number {
      reads.vpScrollHeight++;
      return sh;
    },
    set(v: number): void {
      sh = v;
    },
  });
  let ch = vpMetrics.clientHeight;
  Object.defineProperty(vp, "clientHeight", {
    configurable: true,
    get(): number {
      reads.vpClientHeight++;
      return ch;
    },
    set(v: number): void {
      ch = v;
    },
  });
  return reads;
}

const resetReads = (reads: Reads): void => {
  reads.railRect = 0;
  reads.railClientHeight = 0;
  reads.vpScrollHeight = 0;
  reads.vpClientHeight = 0;
};

interface Writes {
  marks: number;
  cursors: number;
  thumb: number;
  other: number;
}

/** Count setAttribute patches inside the minimap track subtree (patched
 *  without createElement/remove instrumentation, so cache bailouts show up as
 *  zero writes on the static spans and one style write on the thumb). */
function instrumentWrites(rail: HTMLElement): Writes {
  const writes: Writes = { marks: 0, cursors: 0, thumb: 0, other: 0 };
  const track = rail.querySelector(".editor-minimap-track")!;
  for (const el of [track, ...track.querySelectorAll("*")]) {
    const cls = el.getAttribute("class") ?? "";
    const bucket: keyof Writes = cls.includes("editor-minimap-mark")
      ? "marks"
      : cls.includes("editor-minimap-cursor")
        ? "cursors"
        : cls.includes("editor-minimap-thumb")
          ? "thumb"
          : "other";
    const target = el as unknown as { setAttribute(name: string, value: string): void };
    const original = target.setAttribute.bind(el);
    target.setAttribute = (name: string, value: string): void => {
      if (name === "style" || name === "class") writes[bucket]++;
      original(name, value);
    };
  }
  return writes;
}

const resetWrites = (writes: Writes): void => {
  writes.marks = 0;
  writes.cursors = 0;
  writes.thumb = 0;
  writes.other = 0;
};

describe("editor minimap perf: layout-read discipline", () => {
  it("idle render and scroll repaint read no rail rect or viewport scroll/client height", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement;
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & { clientHeight: number };
    vp.clientHeight = 200;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    const reads = instrumentReads(rail, vp, rectAt(0, 104), { scrollHeight: 2000, clientHeight: 200 });

    m.rerender();
    expect(reads).toEqual({ railRect: 0, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 });

    // A genuine scroll event delivers scrollTop/viewportH (the editor keeps
    // that semantics); the repaint it triggers must not read layout either.
    resetReads(reads);
    vp.dispatchEvent({
      type: "scroll",
      currentTarget: { scrollTop: 400, clientHeight: 200, clientWidth: 0 },
    } as unknown as Event);
    expect(reads).toEqual({ railRect: 0, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 });

    // With the event's own currentTarget too, the only clientHeight read is
    // onScroll's (kept semantics); the repaint it triggers reads nothing.
    resetReads(reads);
    (vp as unknown as { scrollTop: number }).scrollTop = 240;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    expect(reads.railRect).toBe(0);
    expect(reads.railClientHeight).toBe(0);
    expect(reads.vpScrollHeight).toBe(0);
    expect(reads.vpClientHeight).toBe(1);
  });

  it("mousedown reads the rail rect once and drag moves perform zero DOM reads", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement;
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & {
      scrollTop: number;
      clientHeight: number;
    };
    vp.clientHeight = 200;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    const reads = instrumentReads(rail, vp, rectAt(100, 202), { scrollHeight: 2000, clientHeight: 200 });

    resetReads(reads);
    rail.dispatchEvent({
      type: "mousedown",
      currentTarget: rail,
      clientX: 250,
      clientY: 102 + 99, // halfway down the inner track
    } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(900, 5);
    expect(reads).toEqual({ railRect: 1, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 });
    expect(editorMinimapCacheEntry(m.path)!.hasDragSnapshot).toBe(true);

    resetReads(reads);
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 300 } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(1800, 5);
    expect(reads).toEqual({ railRect: 0, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 });

    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 100 } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(0, 5);
    expect(reads).toEqual({ railRect: 0, railClientHeight: 0, vpScrollHeight: 0, vpClientHeight: 0 });

    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    expect(editorMinimapCacheEntry(m.path)!.hasDragSnapshot).toBe(false);
  });

  it("a mid-drag resize clears the snapshot so moves stop scrubbing stale geometry", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & {
      scrollTop: number;
      clientHeight: number;
    };
    vp.clientHeight = 200;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    const reads = instrumentReads(rail, vp, rectAt(100, 202), { scrollHeight: 2000, clientHeight: 200 });

    rail.dispatchEvent({
      type: "mousedown",
      currentTarget: rail,
      clientY: 102 + 99,
    } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(900, 5);

    rail.clientHeight = 302;
    fireRO(); // viewport/rail resize while the drag is held
    expect(editorMinimapCacheEntry(m.path)!.hasDragSnapshot).toBe(false);
    resetReads(reads);
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 300 } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(900, 5); // stale snapshot cleared; next press re-reads
    expect(reads.railRect).toBe(0);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);

    // A fresh press re-reads the rail once and resumes scrubbing.
    resetReads(reads);
    rail.dispatchEvent({ type: "mousedown", currentTarget: rail, clientY: 102 + 99 } as unknown as Event);
    expect(reads.railRect).toBe(1);
    expect(vp.scrollTop).toBeCloseTo(900, 5);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
  });

  it("resize updates the cached rail height and repaints; non-resize renders keep it", async () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    await flush();
    const commitsBefore = m.commits.length;
    rail.clientHeight = 104; // inner 100px
    fireRO();
    expect(m.commits.length).toBeGreaterThan(commitsBefore);
    expect(editorMinimapCacheEntry(m.path)!.railH).toBe(104);
    const thumb = m.host.querySelector(".editor-minimap-thumb")!;
    // content 100*20=2000, cached viewport fallback 600, inner rail 100 ->
    // 600/2000*100 = 30px (not the 600px fallback rail's 178.8px).
    expect(styleNumber(thumb, "height")).toBeCloseTo(30, 5);
  });

  it("a mount rail height equal to the fallback does not trigger a redundant repaint", async () => {
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    rail.clientHeight = 600; // 30 rows: equals the fallback before the ref reads it
    Object.defineProperty(rail, "getBoundingClientRect", {
      configurable: true,
      value: () => rectAt(0, 600),
    });
    await flush();
    expect(m.commits.length).toBe(0);
  });
});

describe("editor minimap perf: cached vnode groups", () => {
  const largeFixture = (total: number): { buffer: TextBuffer; marks: (GutterMark | null)[] } => {
    const lines = Array.from({ length: total }, (_, i) => `line ${i} some source text`);
    const marks: (GutterMark | null)[] = new Array(total).fill(null);
    for (let i = 0; i < total; i++) {
      const kind = Math.floor(i / 100) % 3;
      marks[i] = kind === 0 ? "deleted-before" : kind === 1 ? "modified" : "added";
    }
    return { buffer: bufferFromContent(lines.join("\n") + "\n"), marks };
  };

  it("20k-line warm scroll reuses both static groups and patches only the thumb", () => {
    const total = 20_000;
    const { buffer, marks } = largeFixture(total);
    const t0 = performance.now();
    const m = mountEditor(buffer, { marks });
    const coldMs = performance.now() - t0;
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & {
      clientHeight: number;
      scrollTop: number;
    };
    vp.clientHeight = 400;
    vp.scrollTop = 0;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    rail.clientHeight = 402;
    fireRO();
    const setupMs = performance.now() - t0;

    const markSpans = rail.querySelectorAll(".editor-minimap-mark");
    const cursorSpans = rail.querySelectorAll(".editor-minimap-cursor");
    expect(markSpans.length).toBeGreaterThan(0);
    expect(markSpans.length).toBeLessThanOrEqual(200); // ceil(inner 398 / 2)
    expect(cursorSpans.length).toBe(1);
    const firstMark = markSpans[0]!;
    const firstCursor = cursorSpans[0]!;
    const cold = editorMinimapCacheEntry(m.path)!;
    expect(cold.bands.length).toBe(markSpans.length);
    expect(cold.ticks.length).toBe(1);
    const writes = instrumentWrites(rail);
    resetWrites(writes);
    const t1 = performance.now();
    vp.scrollTop = 4000;
    vp.dispatchEvent({
      type: "scroll",
      currentTarget: { scrollTop: 4000, clientHeight: 400, clientWidth: 0 },
    } as unknown as Event);
    const scrollMs = performance.now() - t1;

    expect(writes.marks).toBe(0);
    expect(writes.cursors).toBe(0);
    expect(writes.other).toBe(0);
    expect(writes.thumb).toBe(1);
    expect(rail.querySelector(".editor-minimap-mark")).toBe(firstMark);
    expect(rail.querySelector(".editor-minimap-cursor")).toBe(firstCursor);
    const warm = editorMinimapCacheEntry(m.path)!;
    expect(warm.marksNode).toBe(cold.marksNode);
    expect(warm.cursorNode).toBe(cold.cursorNode);
    expect(warm.stats.marksHits).toBe(cold.stats.marksHits + 1);
    expect(warm.stats.cursorHits).toBe(cold.stats.cursorHits + 1);
    expect(warm.stats.marksMisses).toBe(cold.stats.marksMisses);
    expect(warm.stats.cursorMisses).toBe(cold.stats.cursorMisses);
    console.log(
      `[minimap-perf] 20k marked: cold-mount=${coldMs.toFixed(1)}ms setup=${(setupMs - coldMs).toFixed(1)}ms ` +
        `warm-scroll=${scrollMs.toFixed(2)}ms mark-spans=${markSpans.length} writes(marks=${writes.marks},` +
        `cursors=${writes.cursors},thumb=${writes.thumb})`,
    );
  });

  it("a caret move rebuilds only the cursor group; the marks group is reused", () => {
    const total = 20_000;
    const { buffer, marks } = largeFixture(total);
    const m = mountEditor(buffer, { marks });
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & { clientHeight: number };
    vp.clientHeight = 400;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    rail.clientHeight = 402;
    fireRO();
    const markSpans = rail.querySelectorAll(".editor-minimap-mark");
    expect(markSpans.length).toBeGreaterThan(0);
    const firstMark = markSpans[0]!;
    const before = editorMinimapCacheEntry(m.path)!;
    const writes = instrumentWrites(rail);
    resetWrites(writes);

    const next = setCaret(buffer, { line: 10_000, col: 0 });
    m.rerender(next);

    expect(writes.marks).toBe(0);
    expect(writes.other).toBe(0);
    expect(rail.querySelector(".editor-minimap-mark")).toBe(firstMark);
    expect(rail.querySelector(".editor-minimap-cursor.is-primary")).not.toBeNull();
    // Cursor moved down the rail, so its group patched the tick style.
    expect(writes.cursors).toBeGreaterThan(0);
    const after = editorMinimapCacheEntry(m.path)!;
    expect(after.marksNode).toBe(before.marksNode);
    expect(after.cursorNode).not.toBe(before.cursorNode);
    expect(after.stats.marksHits).toBe(before.stats.marksHits + 1);
    expect(after.stats.marksMisses).toBe(before.stats.marksMisses);
    expect(after.stats.cursorMisses).toBe(before.stats.cursorMisses + 1);
    expect(after.stats.cursorHits).toBe(before.stats.cursorHits);
  });

  it("marks, wrap and rail-resize changes rebuild the affected group nodes", async () => {
    const total = 100;
    const lines = Array.from({ length: total }, (_, i) => `line ${i}`);
    const marks: (GutterMark | null)[] = Array.from({ length: total }, (_, i): GutterMark =>
      i % 3 === 0 ? "deleted-before" : i % 3 === 1 ? "modified" : "added",
    );
    const m = mountEditor(bufferFromContent(lines.join("\n")), { marks });
    const rail = m.host.querySelector(".editor-minimap") as unknown as HTMLElement & { clientHeight: number };
    const vp = m.host.querySelector(".editor-viewport") as unknown as HTMLElement & { clientHeight: number };
    vp.clientHeight = 200;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    rail.clientHeight = 104;
    fireRO();

    // Marks change: marks group rebuilds, cursor group is reused.
    const base = editorMinimapCacheEntry(m.path)!;
    marksAtom({ [m.path]: Array.from({ length: total }, () => "modified" as GutterMark) });
    m.rerender();
    const afterMarks = editorMinimapCacheEntry(m.path)!;
    expect(afterMarks.marksNode).not.toBe(base.marksNode);
    expect(afterMarks.cursorNode).toBe(base.cursorNode);
    expect(afterMarks.stats.marksMisses).toBe(base.stats.marksMisses + 1);
    expect(afterMarks.stats.cursorHits).toBe(base.stats.cursorHits + 1);
    expect(rail.querySelector(".editor-minimap-modified")).not.toBeNull();
    expect(rail.querySelector(".editor-minimap-deleted")).toBeNull();

    // Wrap toggle: row geometry changes -> both groups rebuild.
    m.rerender(undefined, true);
    await flush();
    const afterWrap = editorMinimapCacheEntry(m.path)!;
    expect(afterWrap.marksNode).not.toBe(afterMarks.marksNode);
    expect(afterWrap.cursorNode).not.toBe(afterMarks.cursorNode);
    expect(afterWrap.stats.marksMisses).toBeGreaterThan(afterMarks.stats.marksMisses);
    expect(afterWrap.stats.cursorMisses).toBeGreaterThan(afterMarks.stats.cursorMisses);

    // Rail resize: cached height changes -> both groups rebuild at the new
    // resolution.
    rail.clientHeight = 204;
    fireRO();
    const afterResize = editorMinimapCacheEntry(m.path)!;
    expect(afterResize.railH).toBe(204);
    expect(afterResize.marksNode).not.toBe(afterWrap.marksNode);
    expect(afterResize.cursorNode).not.toBe(afterWrap.cursorNode);
    expect(afterResize.stats.marksMisses).toBeGreaterThan(afterWrap.stats.marksMisses);
    expect(afterResize.stats.cursorMisses).toBeGreaterThan(afterWrap.stats.cursorMisses);
  });
});
