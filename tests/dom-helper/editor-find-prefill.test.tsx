/// <reference lib="dom" />
// Find-prefill wiring (the hotkey path): a NON-EMPTY SINGLE-LINE selection
// seeds the query input VERBATIM on Ctrl+F and the match walk runs on it;
// a caret or a multi-line selection leaves the persisted query EXACTLY
// untouched. The pure half (selectionPrefill) and the regex replace-capture
// engine are pinned in editor-find.test.ts.

import { describe, it, expect, afterEach } from "bun:test";
import { FileEditor } from "@extensions/webui/ui/files/editor/editor.tsx";
import {
  bufferFromContent,
  selectRange,
  type EditorSession,
  type TextBuffer,
} from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

let current: Mounted | null = null;

afterEach(() => {
  current?.unmount();
  current = null;
});

let paths = 0;
const nextPath = (): string => `/rootA/efindp/f${paths++}.txt`;

const sess = (path: string, buffer: TextBuffer): EditorSession => ({ path, buffer, baseMtimeMs: 1, saving: false });

/** Mount the editor feeding every commit back through the mount (the app's
 *  render route). `reseat` pushes a buffer from the OUTSIDE -- the same
 *  route a click takes -- so a test can set the selection between hotkeys. */
function mountLive(path: string, buffer: TextBuffer): { host: HTMLElement; reseat(b: TextBuffer): void } {
  const holder: { session: EditorSession } = { session: sess(path, buffer) };
  function commit(_p: string, next: EditorSession): void {
    holder.session = next;
    render();
  }
  function render(): void {
    current!.render(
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
      />,
    );
  }
  const host = document.createElement("div");
  current = mount(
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
    />,
    host as unknown as DomNode,
  );
  return {
    host: host as unknown as HTMLElement,
    reseat: (b: TextBuffer): void => commit(path, { ...holder.session, buffer: b }),
  };
}

const ta = (host: HTMLElement): HTMLElement => host.querySelector(".editor-input") as unknown as HTMLElement;
const hotkey = (host: HTMLElement, key: string, mods: Record<string, unknown> = {}): boolean =>
  ta(host).dispatchEvent({ type: "keydown", key, ...mods } as unknown as Event);
const field = (host: HTMLElement, sel: string): HTMLElement & { value: string } =>
  host.querySelector(sel) as unknown as HTMLElement & { value: string };
const typeInto = (host: HTMLElement, sel: string, text: string): void => {
  const box = field(host, sel);
  box.value = text;
  box.dispatchEvent({ type: "input" } as unknown as Event);
};
const countText = (host: HTMLElement): string => host.querySelector(".editor-find-count")?.textContent ?? "";
const caretAt = (b: TextBuffer, line: number, col: number): TextBuffer => ({
  ...b,
  sels: [{ anchor: { line, col }, head: { line, col } }],
  primary: 0,
});

describe("find prefill on the hotkey (widget wiring)", () => {
  it("a non-empty single-line selection seeds the query VERBATIM (no trim) and walks it", () => {
    const path = nextPath();
    const buf = selectRange(bufferFromContent("x alpha y\n alpha z\n"), { line: 0, col: 1 }, { line: 0, col: 8 });
    const { host } = mountLive(path, buf);
    expect(hotkey(host, "f", { ctrlKey: true })).toBe(false); // native find refused
    expect(field(host, ".editor-find-query").value).toBe(" alpha "); // the literal span, spaces kept
    // The walk ran on the seed: 2 occurrences; the caret head sits at the
    // selection's end, so the re-aim lands the current match on line 2.
    expect(countText(host)).toBe("2 of 2");
    expect(host.querySelectorAll(".editor-sel").length).toBe(1);
  });

  it("a plain selection seeds too; the walk re-aims at/after the caret, not the file top", () => {
    const path = nextPath();
    const buf = selectRange(bufferFromContent("ab ab ab\n"), { line: 0, col: 3 }, { line: 0, col: 5 });
    const { host } = mountLive(path, buf);
    hotkey(host, "f", { ctrlKey: true });
    expect(field(host, ".editor-find-query").value).toBe("ab");
    expect(countText(host)).toBe("3 of 3");
  });

  it("a caret leaves the persisted query EXACTLY untouched", () => {
    const path = nextPath();
    const { host, reseat } = mountLive(path, bufferFromContent("one two one\nthree two\n"));
    hotkey(host, "f", { ctrlKey: true });
    typeInto(host, ".editor-find-query", "two");
    expect(countText(host)).toBe("1 of 2");
    // Escape closes and KEEPS the match selected, so re-seat a plain caret
    // the way a click would, THEN press the hotkey again.
    field(host, ".editor-find-query").dispatchEvent({ type: "keydown", key: "Escape" } as unknown as Event);
    reseat(caretAt(bufferFromContent("one two one\nthree two\n"), 1, 5));
    hotkey(host, "f", { ctrlKey: true });
    expect(field(host, ".editor-find-query").value).toBe("two"); // preserved, not cleared
    expect(countText(host)).toBe("2 of 2"); // re-aimed from the new caret (line 1 rides the second match)
  });

  it("a multi-line selection leaves the persisted query untouched (find is per-line)", () => {
    const path = nextPath();
    const { host, reseat } = mountLive(path, bufferFromContent("one two\nthree two\n"));
    hotkey(host, "f", { ctrlKey: true });
    typeInto(host, ".editor-find-query", "two");
    field(host, ".editor-find-query").dispatchEvent({ type: "keydown", key: "Escape" } as unknown as Event);
    reseat(selectRange(bufferFromContent("one two\nthree two\n"), { line: 0, col: 1 }, { line: 1, col: 3 }));
    hotkey(host, "f", { ctrlKey: true });
    expect(field(host, ".editor-find-query").value).toBe("two");
    expect(countText(host)).toBe("2 of 2"); // the walk re-aimed at/after the selection head, the query unchanged
  });
});
