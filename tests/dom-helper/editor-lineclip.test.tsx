/// <reference lib="dom" />
// The clipboard/delimiter chords through the REAL keydown handler: Ctrl+C,
// Ctrl+X (selection vs. no selection) and an opener typed over a selection.
// The pure halves (lineCopyText, cutLines, the wrap outcome) are pinned in
// editor-buffer.test.ts; this file pins that the chords WIRE to them and
// that the with-selection paths did not move.

import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { FileEditor } from "@extensions/webui/ui/files/editor/editor.tsx";
import {
  bufferFromContent,
  contentOf,
  selectRange,
  setCaret,
  undo,
  type EditorSession,
  type TextBuffer,
} from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

let current: Mounted | null = null;
let copied: string | null = null;

/** The clipboard seam: copyText prefers navigator.clipboard, so a stub here
 *  sees exactly what the chord wrote -- no mock.module, the real code path.
 *  The global is swapped wholesale and the previous descriptor put back: the
 *  app suite's own afterEach deletes it, so nothing may assume it exists. */
let prevNav: PropertyDescriptor | undefined;

beforeEach(() => {
  copied = null;
  prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: (text: string): Promise<void> => { copied = text; return Promise.resolve(); } } },
  });
});

afterEach(() => {
  current?.unmount();
  current = null;
  if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
  else delete (globalThis as Record<string, unknown>).navigator;
  prevNav = undefined;
});

let paths = 0;
const nextPath = (): string => `/rootA/lc/f${paths++}.txt`;

/** Mount the editor feeding every commit back through the mount (the app's
 *  render route) -- the editor-find-prefill harness. */
function mountLive(buffer: TextBuffer): { host: HTMLElement; buf: () => TextBuffer; reseat(b: TextBuffer): void } {
  const path = nextPath();
  const holder: { session: EditorSession } = { session: { path, buffer, baseMtimeMs: 1, saving: false } };
  function commit(_p: string, next: EditorSession): void {
    holder.session = next;
    render();
  }
  const editor = (): JSX.Element => (
    <FileEditor
      path={path}
      session={holder.session}
      lang="typescript"
      guessed="typescript"
      showWs={false}
      wrap={false}
      onCommit={commit}
      onSave={noop}
      onReload={noop}
      onToggleWs={noop}
      onToggleWrap={noop}
    />
  );
  function render(): void {
    current!.render(editor());
  }
  const host = document.createElement("div");
  current = mount(editor(), host as unknown as DomNode);
  return {
    host: host as unknown as HTMLElement,
    buf: (): TextBuffer => holder.session.buffer,
    reseat: (b: TextBuffer): void => commit(path, { ...holder.session, buffer: b }),
  };
}

const ta = (host: HTMLElement): HTMLElement => host.querySelector(".editor-input") as unknown as HTMLElement;
const hotkey = (host: HTMLElement, key: string, mods: Record<string, unknown> = {}): boolean =>
  ta(host).dispatchEvent({ type: "keydown", key, ...mods } as unknown as Event);
const caretAt = (b: TextBuffer, line: number, col: number): TextBuffer => setCaret(b, { line, col });
const selOf = (b: TextBuffer, a: [number, number], z: [number, number]): TextBuffer =>
  selectRange(b, { line: a[0], col: a[1] }, { line: z[0], col: z[1] });

describe("Ctrl+C / Ctrl+X with a selection (the pre-existing path, pinned)", () => {
  it("copy writes the selection verbatim and touches nothing else", () => {
    const { host, buf } = mountLive(selOf(bufferFromContent("one\ntwo\n"), [0, 0], [0, 3]));
    expect(hotkey(host, "c", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("one");
    expect(contentOf(buf())).toBe("one\ntwo\n");
    expect(buf().undo).toHaveLength(0);
  });

  it("cut copies the selection and deletes it through the undo seam", () => {
    const { host, buf } = mountLive(selOf(bufferFromContent("one\ntwo\n"), [0, 0], [1, 0]));
    expect(hotkey(host, "x", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("one\n");
    expect(contentOf(buf())).toBe("two\n");
    expect(contentOf(undo(buf()))).toBe("one\ntwo\n");
  });

  it("a selection spanning lines copies with its newline", () => {
    const { host } = mountLive(selOf(bufferFromContent("one\ntwo\n"), [0, 2], [1, 1]));
    hotkey(host, "c", { ctrlKey: true });
    expect(copied).toBe("e\nt");
  });
});

describe("Ctrl+C / Ctrl+X with no selection (the whole line)", () => {
  it("copy takes the caret's line, indentation and all; the buffer does not move", () => {
    const { host, buf } = mountLive(caretAt(bufferFromContent("    indented\nnext\n"), 0, 4));
    expect(hotkey(host, "c", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("\n    indented");
    expect(contentOf(buf())).toBe("    indented\nnext\n");
    expect(buf().undo).toHaveLength(0); // a copy is never an edit
  });

  it("cut copies the line AND removes it, in one undo step", () => {
    const { host, buf } = mountLive(caretAt(bufferFromContent("one\ntwo\nthree\n"), 1, 1));
    expect(hotkey(host, "x", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("\ntwo");
    expect(contentOf(buf())).toBe("one\nthree\n");
    expect(buf().undo).toHaveLength(1);
    expect(contentOf(undo(buf()))).toBe("one\ntwo\nthree\n");
  });

  it("a blank line copies its leading newline and still CUTS -- the line is the selection", () => {
    const { host, buf } = mountLive(caretAt(bufferFromContent("one\n\nthree\n"), 1, 0));
    expect(hotkey(host, "c", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("\n");
    copied = null;
    expect(hotkey(host, "x", { ctrlKey: true })).toBe(false);
    expect(copied as string | null).toBe("\n"); // Ctrl+X writes the same payload as Ctrl+C
    expect(contentOf(buf())).toBe("one\nthree\n");
    expect(contentOf(undo(buf()))).toBe("one\n\nthree\n");
  });

  it("Ctrl+C and Ctrl+X on a lone empty line both copy the leading newline; the buffer stays put", () => {
    const { host, buf } = mountLive(caretAt(bufferFromContent(""), 0, 0));
    expect(hotkey(host, "c", { ctrlKey: true })).toBe(false);
    expect(copied).toBe("\n");
    copied = null;
    expect(hotkey(host, "x", { ctrlKey: true })).toBe(false);
    expect(copied as string | null).toBe("\n");
    expect(contentOf(buf())).toBe("");
    expect(buf().undo).toHaveLength(0);
  });
});

describe("an opener typed over a selection wraps it (widget wiring)", () => {
  it("( foo ) -- the selection survives around the wrapped text", () => {
    const { host, buf } = mountLive(selOf(bufferFromContent("foo bar baz"), [0, 4], [0, 7]));
    expect(hotkey(host, "(", {})).toBe(false);
    expect(contentOf(buf())).toBe("foo (bar) baz");
    // Spec change (owner): the wrap preserves the selection -- the range now
    // covers "bar" at its new offsets, instead of a caret collapsed at (0,5).
    expect(buf().sels[buf().primary]).toEqual({ anchor: { line: 0, col: 5 }, head: { line: 0, col: 8 } });
  });

  it("quotes wrap; a closer key still replaces", () => {
    const seed = (): TextBuffer => selOf(bufferFromContent("hi there"), [0, 3], [0, 8]);
    const { host, buf, reseat } = mountLive(seed());
    hotkey(host, '"', {});
    expect(contentOf(buf())).toBe('hi "there"');
    reseat(seed());
    hotkey(host, ")", {});
    expect(contentOf(buf())).toBe("hi )");
  });

  it("a caret still auto-closes (the wrap did not steal the empty-selection path)", () => {
    const { host, buf } = mountLive(caretAt(bufferFromContent("ab"), 0, 2));
    hotkey(host, "(", {});
    expect(contentOf(buf())).toBe("ab()");
  });
});
