/// <reference lib="dom" />
// DOM pins for the editor minimap scrollbar rail: stage structure and ARIA,
// bounded diff-mark projection from marksAtom, multi-caret ticks, wrap-aware
// positions, scrollbar thumb geometry, click/drag scrolling, no caret/selection
// or focus side effects, zero-rect safety, and listener cleanup on mouseup /
// unmount. Geometry uses the fake element rect override (the dom-helper has no
// layout); no mock.module anywhere.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { FileEditor } from "@extensions/webui/ui/files/editor/editor.tsx";
import {
  altClickCaret,
  bufferFromContent,
  selectRange,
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

beforeEach(() => {
  savedRO = globalBag.ResizeObserver;
  FakeRO.instances.length = 0;
  globalBag.ResizeObserver = FakeRO;
});

afterEach(() => {
  current?.unmount();
  current = null;
  marksAtom({});
  if (savedRO === undefined) delete globalBag.ResizeObserver;
  else globalBag.ResizeObserver = savedRO;
});

let paths = 0;
const nextPath = (): string => `/rootA/minimap/f${paths++}.ts`;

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

function fakeRect(el: Element, r: Rect): void {
  Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: () => r });
}

const fireRO = (): void => {
  const ro = FakeRO.instances[FakeRO.instances.length - 1];
  if (!ro) throw new Error("expected a ResizeObserver instance");
  ro.fire();
};

/** Adopt a new rail height through the real resize channel (clientHeight +
 *  the viewport ResizeObserver callback repaint). */
const setRailHeight = (rail: Element, height: number): void => {
  (rail as unknown as { clientHeight: number }).clientHeight = height;
  fireRO();
};

const armRail = (rail: Element, r: Rect): void => {
  (rail as unknown as { clientHeight: number }).clientHeight = r.height;
  fakeRect(rail, r);
  fireRO();
};

const styleNumber = (el: Element, prop: string): number => {
  const raw = el.getAttribute("style") ?? "";
  const m = new RegExp(`(?:^|;)${prop}:([^;]+)`).exec(raw);
  return m ? parseFloat(m[1]!) : NaN;
};

const styleText = (el: Element, prop: string): string => {
  const raw = el.getAttribute("style") ?? "";
  const m = new RegExp(`(?:^|;)${prop}:([^;]+)`).exec(raw);
  return m ? m[1]! : "";
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

function mountEditor(
  buffer: TextBuffer,
  opts: { wrap?: boolean } = {},
): {
  path: string;
  host: HTMLElement;
  commits: EditorSession[];
  session: () => EditorSession;
  rerender: (nextBuffer?: TextBuffer, nextWrap?: boolean) => void;
} {
  const path = nextPath();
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
    session: () => holder.session,
    rerender: (nextBuffer?: TextBuffer, nextWrap?: boolean): void => {
      if (nextBuffer) holder.session = { ...holder.session, buffer: nextBuffer };
      if (nextWrap !== undefined) wrap = nextWrap;
      render();
    },
  };
}

const armViewport = (host: HTMLElement, clientHeight = 200): HTMLElement => {
  const vp = host.querySelector(".editor-viewport") as unknown as HTMLElement & {
    clientHeight: number;
    scrollTop: number;
  };
  vp.clientHeight = clientHeight;
  vp.scrollTop = 0;
  vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
  return vp as unknown as HTMLElement;
};

const docListenerCount = (type: string): number =>
  ((document as unknown as { listeners: Map<string, Set<unknown>> }).listeners.get(type)?.size ?? 0);

describe("editor minimap rail: DOM structure + accessibility", () => {
  it("sits beside the viewport in a flex stage and always renders cursor + thumb", () => {
    const { host } = mountEditor(bufferFromContent("alpha\nbravo\ncharlie\n"));
    const stage = host.querySelector(".editor-stage")!;
    expect(stage).not.toBeNull();
    expect(stage.children).toHaveLength(2);
    expect(stage.children[0]!.classList.contains("editor-viewport")).toBe(true);
    expect(stage.children[1]!.classList.contains("editor-minimap")).toBe(true);

    const rail = stage.children[1]!;
    expect(rail.getAttribute("role")).toBe("scrollbar");
    expect(rail.getAttribute("aria-orientation")).toBe("vertical");
    expect((rail.getAttribute("aria-label") ?? "").toLowerCase()).toContain("minimap");
    // The rail carries no title tooltip: the aria-label and the visible
    // thumb are the whole affordance.
    expect(rail.hasAttribute("title")).toBe(false);
    expect(rail.getAttribute("aria-valuemin")).toBe("0");
    expect(rail.getAttribute("aria-valuemax")).toBe("0");
    expect(rail.getAttribute("aria-valuenow")).toBe("0");
    const track = rail.querySelector(".editor-minimap-track")!;
    expect(track).not.toBeNull();
    expect(track.getAttribute("aria-hidden")).toBe("true");
    const marksGroup = rail.querySelector(".editor-minimap-marks")!;
    const cursorsGroup = rail.querySelector(".editor-minimap-cursors")!;
    expect(marksGroup).not.toBeNull();
    expect(cursorsGroup).not.toBeNull();
    expect(marksGroup.parentNode).toBe(track);
    expect(cursorsGroup.parentNode).toBe(track);
    expect(rail.querySelectorAll(".editor-minimap-mark").length).toBe(0);
    expect(rail.querySelectorAll(".editor-minimap-cursor").length).toBe(1);
    expect(cursorsGroup.querySelectorAll(".editor-minimap-cursor").length).toBe(1);
    expect(rail.querySelector(".editor-minimap-cursor.is-primary")).not.toBeNull();
    expect(rail.querySelector(".editor-minimap-thumb")).not.toBeNull();
    // Editor text stays a sibling of the rail, never under it.
    expect(rail.querySelector(".editor-viewport")).toBeNull();
    expect(rail.querySelector(".editor-line")).toBeNull();
  });
});

describe("editor minimap rail: marks", () => {
  it("added/modified/deleted-before marks render with their own classes", () => {
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    marksAtom({ [m.path]: ["added", "modified", "deleted-before"] });
    setRailHeight(rail, 104);
    m.rerender();
    const marks = rail.querySelectorAll(".editor-minimap-mark");
    expect(marks.length).toBeGreaterThanOrEqual(3);
    expect(rail.querySelector(".editor-minimap-marks .editor-minimap-mark")!.classList.contains("editor-minimap-mark")).toBe(true);
    expect(rail.querySelector(".editor-minimap-marks .editor-minimap-added")).not.toBeNull();
    expect(rail.querySelector(".editor-minimap-marks .editor-minimap-modified")).not.toBeNull();
    expect(rail.querySelector(".editor-minimap-marks .editor-minimap-deleted")).not.toBeNull();
    expect(rail.querySelector(".editor-minimap-cursors .editor-minimap-cursor.is-primary")).not.toBeNull();
    for (const el of marks) {
      expect(el.getAttribute("aria-hidden") ?? null).toBeNull(); // track is aria-hidden
      expect(Number.isFinite(styleNumber(el, "top"))).toBe(true);
      expect(Number.isFinite(styleNumber(el, "height"))).toBe(true);
    }
  });

  it("dense file marks stay bounded by the rail pixel height", () => {
    const total = 2000;
    const content = Array.from({ length: total }, (_, i) => `line ${i}`).join("\n");
    marksAtom({});
    const m = mountEditor(bufferFromContent(content));
    marksAtom({
      [m.path]: Array.from({ length: total }, (_, i): GutterMark | null =>
        i % 7 === 0 ? "deleted-before" : i % 3 === 0 ? "modified" : i % 2 === 0 ? "added" : null,
      ),
    });
    const rail = m.host.querySelector(".editor-minimap")!;
    setRailHeight(rail, 42); // inner rail 38px -> ceil(38/2)=19 buckets
    m.rerender();
    const marks = rail.querySelectorAll(".editor-minimap-mark");
    expect(marks.length).toBeGreaterThan(0);
    expect(marks.length).toBeLessThanOrEqual(19);
  });
});

describe("editor minimap rail: cursor ticks", () => {
  it("multi-caret selections produce a tick per caret row with one primary class", () => {
    let buf = bufferFromContent("aaa\nbbb\nccc\nddd\neee");
    buf = setCaret(buf, { line: 0, col: 0 });
    buf = altClickCaret(buf, { line: 2, col: 1 });
    buf = altClickCaret(buf, { line: 4, col: 1 });
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    setRailHeight(rail, 104);
    m.rerender();
    const cursors = rail.querySelectorAll(".editor-minimap-cursor");
    expect(cursors.length).toBe(3);
    expect(rail.querySelectorAll(".editor-minimap-cursors .editor-minimap-cursor").length).toBe(3);
    expect(rail.querySelectorAll(".editor-minimap-cursor.is-primary").length).toBe(1);
    expect(rail.querySelectorAll(".editor-minimap-cursor:not(.is-primary)").length).toBe(2);
    const primary = rail.querySelector(".editor-minimap-cursor.is-primary")!;
    expect(styleText(primary, "height")).toBe("2px");
    const secondary = rail.querySelector(".editor-minimap-cursor:not(.is-primary)")!;
    expect(styleText(secondary, "height")).toBe("1px");
  });

  it("a line range keeps the caret head tick (selection span stays optional/subtle)", () => {
    const buf = selectRange(bufferFromContent("aaa\nbbb\nccc\nddd"), { line: 0, col: 1 }, { line: 2, col: 2 });
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    setRailHeight(rail, 104);
    m.rerender();
    expect(rail.querySelectorAll(".editor-minimap-cursor").length).toBe(1);
    expect(rail.querySelector(".editor-minimap-cursor.is-primary")).not.toBeNull();
  });
});

describe("editor minimap rail: wrap geometry", () => {
  it("wrap mode moves a later line's tick to its visual-row position", async () => {
    const buf = setCaret(bufferFromContent("ab\nabcdefghij\nc"), { line: 2, col: 0 });
    const m = mountEditor(buf, { wrap: true });
    // Fake the wrap-capacity probe: K=4 cells per row -> line 2 is one row,
    // but the preceding 10-char line spans 3 visual rows (tops [0,1,4,5]).
    const probeCode = m.host.querySelector(".editor-wrap-probe .editor-code")!;
    Object.defineProperty(probeCode, "offsetHeight", {
      configurable: true,
      get() {
        return ((probeCode as unknown as { textContent: string }).textContent ?? "").length > 4 ? 40 : 20;
      },
    });
    await flush();
    const rail = m.host.querySelector(".editor-minimap")!;
    setRailHeight(rail, 54); // inner 50px
    const wrappedTop = styleNumber(rail.querySelector(".editor-minimap-cursor.is-primary")!, "top");
    expect(wrappedTop).toBeCloseTo(2 + (4 / 5) * 50, 1); // visual row 4 of 5

    m.rerender(undefined, false);
    const unwrappedTop = styleNumber(m.host.querySelector(".editor-minimap-cursor.is-primary")!, "top");
    expect(unwrappedTop).toBeCloseTo(2 + (2 / 3) * 50, 1); // logical line 2 of 3
    expect(Math.abs(wrappedTop - unwrappedTop)).toBeGreaterThan(1);
  });
});

describe("editor minimap rail: viewport thumb", () => {
  it("thumb height/position follow viewportH, content height, and scrollTop", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    const vp = armViewport(m.host, 200) as unknown as HTMLElement & { scrollTop: number };
    setRailHeight(rail, 104); // inner 100px
    const thumb = (): Element => m.host.querySelector(".editor-minimap-thumb")!;
    expect(styleNumber(thumb(), "height")).toBeCloseTo(10, 5); // 100 * 200/2000
    expect(styleNumber(thumb(), "top")).toBeCloseTo(2, 5);

    vp.scrollTop = 900; // half of maxScroll 1800
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    expect(styleNumber(thumb(), "height")).toBeCloseTo(10, 5);
    expect(styleNumber(thumb(), "top")).toBeCloseTo(2 + 0.5 * 90, 5);

    vp.scrollTop = 1800;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    expect(styleNumber(thumb(), "top")).toBeCloseTo(2 + 90, 5);
  });

  it("file shrink clamps the parked scroll and refreshes total rows + thumb", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    const vp = armViewport(m.host, 200) as unknown as HTMLElement & {
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
    };
    setRailHeight(rail, 104);
    vp.scrollTop = 1800;
    vp.dispatchEvent({ type: "scroll", currentTarget: vp } as unknown as Event);
    m.rerender();
    const thumb = (): Element => m.host.querySelector(".editor-minimap-thumb")!;
    expect(styleNumber(thumb(), "top")).toBeCloseTo(92, 5);

    const short = bufferFromContent(Array.from({ length: 5 }, (_, i) => `row ${i}`).join("\n"));
    // Real contract: content height is totalRows x EDIT_LINE_H (5*20=100),
    // never the viewport's injected scrollHeight (stale 9999 here).
    vp.scrollHeight = 9999;
    m.rerender(short);
    expect(vp.scrollTop).toBe(0);
    expect(styleNumber(thumb(), "top")).toBeCloseTo(2, 5);
    expect(styleNumber(thumb(), "height")).toBeCloseTo(100, 5); // full inner rail
    expect(rail.getAttribute("aria-valuemax")).toBe("0");
  });
});

describe("editor minimap rail: pointer scroll interaction", () => {
  const setup = (): {
    m: ReturnType<typeof mountEditor>;
    rail: Element;
    vp: HTMLElement & { scrollTop: number; scrollHeight: number; clientHeight: number };
  } => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    const rail = m.host.querySelector(".editor-minimap")!;
    const vp = armViewport(m.host, 200) as unknown as HTMLElement & {
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
    };
    armRail(rail, rectAt(100, 202)); // inner top 102, height 198
    return { m, rail, vp };
  };

  it("mousedown jumps proportionally, drag scrubs via document mousemove, mouseup ends it", () => {
    const { m, rail, vp } = setup();
    const before = docListenerCount("mousemove");
    const down = rail.dispatchEvent({
      type: "mousedown",
      currentTarget: rail,
      clientX: 250,
      clientY: 102 + 99, // halfway down the inner track
    } as unknown as Event);
    expect(down).toBe(false); // preventDefault on press
    expect(vp.scrollTop).toBeCloseTo(900, 5); // 0.5 * maxScroll(1800)
    expect(docListenerCount("mousemove")).toBe(before + 1);

    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 300 } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(1800, 5);
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 100 } as unknown as Event);
    expect(vp.scrollTop).toBeCloseTo(0, 5);

    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    expect(docListenerCount("mousemove")).toBe(before);
    expect(docListenerCount("mouseup")).toBe(0);
    const seen = m.commits.length;
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 102 + 99 } as unknown as Event);
    expect(m.commits.length).toBe(seen); // listeners removed
    expect(vp.scrollTop).toBeCloseTo(0, 5);
  });

  it("rail press does not move the caret/selection, focus, or blur the textarea", () => {
    const longBuf = [
      "alpha",
      "bravo",
      "charlie",
      ...Array.from({ length: 97 }, (_, i) => `tail ${i}`),
    ].join("\n");
    const buf = selectRange(bufferFromContent(longBuf), { line: 0, col: 1 }, { line: 1, col: 2 });
    const m = mountEditor(buf);
    const ta = m.host.querySelector(".editor-input") as unknown as HTMLElement & {
      focus(o?: unknown): void;
      blur(): void;
    };
    ta.focus();
    expect(document.activeElement).toBe(ta as unknown as Element);
    let focusCalls = 0;
    let blurCalls = 0;
    const realFocus = ta.focus.bind(ta);
    const realBlur = ta.blur.bind(ta);
    ta.focus = (o?: unknown): void => {
      focusCalls++;
      realFocus(o);
    };
    ta.blur = (): void => {
      blurCalls++;
      realBlur();
    };
    const rail = m.host.querySelector(".editor-minimap")!;
    const vp = armViewport(m.host, 200);
    armRail(rail, rectAt(100, 202));
    const baseline = m.session();

    rail.dispatchEvent({ type: "mousedown", currentTarget: rail, clientY: 201 } as unknown as Event);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);

    expect(focusCalls).toBe(0);
    expect(blurCalls).toBe(0);
    expect(document.activeElement).toBe(ta as unknown as Element);
    expect(m.session().buffer).toBe(baseline.buffer);
    expect(m.session().buffer.sels).toEqual(baseline.buffer.sels);
    expect(m.session().buffer.primary).toBe(baseline.buffer.primary);
    expect((vp as unknown as { scrollTop: number }).scrollTop).toBeGreaterThan(0);
  });

  it("zero-rect rail is a safe no-op (no throw, no scroll, no commit)", () => {
    const buf = bufferFromContent(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"));
    const m = mountEditor(buf);
    armViewport(m.host, 200);
    m.rerender();
    const rail = m.host.querySelector(".editor-minimap")!;
    expect(rail.getBoundingClientRect().height).toBe(0);
    const seen = m.commits.length;
    expect(() => {
      rail.dispatchEvent({ type: "mousedown", currentTarget: rail, clientY: 50 } as unknown as Event);
      document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    }).not.toThrow();
    expect(m.commits.length).toBe(seen);
  });

  it("unmounting mid-drag removes the document listeners (no leak across remounts)", () => {
    const { rail, m } = setup();
    const before = docListenerCount("mousemove");
    rail.dispatchEvent({ type: "mousedown", currentTarget: rail, clientY: 201 } as unknown as Event);
    expect(docListenerCount("mousemove")).toBe(before + 1);
    const seen = m.commits.length;
    current!.unmount();
    current = null;
    expect(docListenerCount("mousemove")).toBe(before);
    expect(docListenerCount("mouseup")).toBe(0);
    expect(() => {
      document.dispatchEvent({ type: "mousemove", buttons: 1, clientY: 300 } as unknown as Event);
      document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    }).not.toThrow();
    expect(m.commits.length).toBe(seen);
  });
});
