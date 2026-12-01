/// <reference lib="dom" />
// Regression pins for dragging OUTSIDE the editor box. The press lands on a
// row (or the empty sheet), and from there the pointer leaves the box: the
// drag must stay alive. beginDrag attaches the move/up listeners to the
// document for the gesture's duration, so a mousemove dispatched there keeps
// extending the selection -- clamped to the last valid line/column past the
// content edges -- and a mouseup dispatched there ends the drag cleanly: no
// half-held state, no selection growing under the next innocent move. The
// old shape bound move/up to the viewport (and a mouseleave KILLED a held
// drag), so every event past the box edge died with it.

import { describe, it, expect, afterEach } from "bun:test";
import { FileEditor } from "@extensions/webui/ui/files/editor/editor.tsx";
import { bufferFromContent, type EditorSession, type TextBuffer, type Pos } from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";

const noop = (): void => {};

let current: Mounted | null = null;

afterEach(() => {
  current?.unmount();
  current = null;
});

let paths = 0;
const nextPath = (): string => `/rootA/edrag/f${paths++}.ts`;

const sess = (path: string, buffer: TextBuffer): EditorSession => ({ path, buffer, baseMtimeMs: 1, saving: false });

/** Mount the editor and feed every commit straight back through the mount
 *  (the app's render route): the live slots the drag handlers read stay
 *  current between dispatched events. */
function mountLive(path: string, buffer: TextBuffer): {
  host: HTMLElement;
  commits: EditorSession[];
} {
  const commits: EditorSession[] = [];
  const commit = (_p: string, next: EditorSession): void => {
    commits.push(next);
    current!.render(
      <FileEditor
        path={path}
        session={next}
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
  };
  const host = document.createElement("div");
  current = mount(
    <FileEditor
      path={path}
      session={sess(path, buffer)}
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
  return { host: host as unknown as HTMLElement, commits };
}

const rowEl = (host: HTMLElement, line1: number) => host.querySelector(`.editor-line[data-line="${line1}"]`);

/** The primary selection of the last commit, as [anchor, head]. */
const primary = (commits: EditorSession[]): [Pos, Pos] => {
  const buf = commits[commits.length - 1]!.buffer;
  const sel = buf.sels[buf.primary]!;
  return [sel.anchor, sel.head];
};

// The test DOM has no layout: the documented zero-rect fallback puts the
// viewport/code origin at (0,0), so client coords hit-test directly with the
// fallback cell width (8px) and the shared EDIT_LINE_H (20px) row pitch.

describe("editor drag past the box edge", () => {
  it("a row-anchored drag keeps extending on document moves, clamped past the bottom/right", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const rows0 = rowEl(host, 1)!;
    // Press row 1 at column 1 (x=8 = one fallback cell).
    rows0.dispatchEvent({ type: "mousedown", currentTarget: rows0, clientX: 8, clientY: 5 } as unknown as Event);
    expect(commits).toHaveLength(1);
    expect(primary(commits)).toEqual([{ line: 0, col: 1 }, { line: 0, col: 1 }]);

    // Pointer LEAVES the box below: a document-dispatched move (the element
    // heard nothing -- that was the bug) keeps extending, clamped to the
    // last line.
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 16, clientY: 100000 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 0, col: 1 }, { line: 2, col: 2 }]);

    // Further out past the right edge: the column clamps to the target
    // line's own length, never a phantom column.
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 99999, clientY: 45 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 0, col: 1 }, { line: 2, col: 5 }]);
    // Painted through: all three rows carry selection rects.
    expect(host.querySelectorAll(".editor-line .editor-sel").length).toBe(3);

    // Release outside the editor entirely: the drag ends at this up.
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    const seen = commits.length;
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 0, clientY: 0 } as unknown as Event);
    expect(commits.length).toBe(seen); // no phantom held state
  });

  it("the top/left edges clamp to (0,0) instead of dying at the border", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const row1 = rowEl(host, 2)!;
    row1.dispatchEvent({ type: "mousedown", currentTarget: row1, clientX: 16, clientY: 25 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 1, col: 2 }, { line: 1, col: 2 }]);

    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: -4000, clientY: -4000 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 1, col: 2 }, { line: 0, col: 0 }]);

    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
  });

  it("a drag started in the empty sheet below the last line drags back up through the document", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const viewport = host.querySelector(".editor-viewport")!;
    // Press below the content: the caret anchors at the buffer's END.
    viewport.dispatchEvent({ type: "mousedown", clientX: 400, clientY: 100000 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 2, col: 5 }, { line: 2, col: 5 }]);

    // Drag up past the TOP edge: the head clamps to (0, col) and the range
    // rides through every row.
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 8, clientY: -9999 } as unknown as Event);
    expect(primary(commits)).toEqual([{ line: 2, col: 5 }, { line: 0, col: 1 }]);
    expect(host.querySelectorAll(".editor-line .editor-sel").length).toBe(3);

    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
  });

  it("the alt+shift box drag keeps rebuilding on document moves and ends on a document up", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const row0 = rowEl(host, 1)!;
    row0.dispatchEvent({
      type: "mousedown",
      currentTarget: row0,
      altKey: true,
      shiftKey: true,
      clientX: 16,
      clientY: 5,
    } as unknown as Event);
    expect(commits.length).toBeGreaterThanOrEqual(1);

    // Box drag out past the bottom-right: the box rebuilds down to the last
    // line, each caret clamped to its own line's length (no padding).
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 99999, clientY: 100000 } as unknown as Event);
    const box = commits[commits.length - 1]!.buffer;
    expect(box.sels.map((s) => [s.head.line, s.head.col])).toEqual([[0, 5], [1, 10], [2, 5]]);

    // Release anywhere: the box drag is over -- no further rebuilds.
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    const seen = commits.length;
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 8, clientY: 5 } as unknown as Event);
    expect(commits.length).toBe(seen);
  });

  it("a mouseup over the viewport releases the document listeners too", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const row0 = rowEl(host, 1)!;
    const viewport = host.querySelector(".editor-viewport")!;
    row0.dispatchEvent({ type: "mousedown", currentTarget: row0, clientX: 8, clientY: 5 } as unknown as Event);
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 16, clientY: 25 } as unknown as Event);
    const before = primary(commits);
    expect(before[1]).toEqual({ line: 1, col: 2 });

    viewport.dispatchEvent({ type: "mouseup", currentTarget: viewport } as unknown as Event);
    const seen = commits.length;
    // The release removed the document listener as well: a stray document
    // move with a phantom buttons flag must not extend anything.
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 0, clientY: 100000 } as unknown as Event);
    // And a move over the editor itself ends nothing further either (the
    // drag flag is down).
    viewport.dispatchEvent({ type: "mousemove", currentTarget: viewport, buttons: 1, clientX: 0, clientY: 100000 } as unknown as Event);
    expect(commits.length).toBe(seen);
    expect(primary(commits)).toEqual(before);
  });

  it("unmounting mid-drag leaves no live document listeners behind", () => {
    const path = nextPath();
    const { host, commits } = mountLive(path, bufferFromContent("alpha\nbeta gamma\ndelta"));
    const row0 = rowEl(host, 1)!;
    row0.dispatchEvent({ type: "mousedown", currentTarget: row0, clientX: 8, clientY: 5 } as unknown as Event);
    const seen = commits.length;
    current!.unmount();
    current = null;
    // The box is gone; the drag must have been ended with it, so the
    // document move finds nothing to extend (and nothing leaks to the next
    // test's document moves).
    document.dispatchEvent({ type: "mousemove", buttons: 1, clientX: 8, clientY: 100000 } as unknown as Event);
    document.dispatchEvent({ type: "mouseup" } as unknown as Event);
    expect(commits.length).toBe(seen);
  });
});
