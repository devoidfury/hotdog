/// <reference lib="dom" />
// Gutter pins: the DI gutter engine (files/status.ts), the row-cache
// mark fold in the editor, and the scroll micro-bench. The engine half is plain
// DI -- fake clock, fake blob bridge (the requestId-correlated socket read
// behind a counting stub), a diff wrapper that counts calls (the runGit
// choke-point idiom; no mock.module anywhere). The DOM half pins the trap the
// marks ride `sig` creates: mutating the marks of a cached
// line MUST repaint it, while UNMARKED lines keep byte-identical sig strings
// and a byte-identical .file-ln (the pre-gutter goldens below were rendered
// by the editor before marks existed, same fixture, no join).

import { describe, it, expect, afterEach } from "bun:test";
import {
  BASE_BLOB_CACHE_MAX,
  GUTTER_DEBOUNCE_MS,
  GUTTER_MAX_LINES,
  buildStatusJoin,
  createGutterEngine,
  marksAtom,
  statusLookup,
  type GutterEngine,
  type StatusJoin,
} from "@extensions/webui/ui/files/status.ts";
import { FileEditor, EDIT_LINE_H, ROW_CACHE_MAX, editorRowCacheEntry, editorRowCacheSize } from "@extensions/webui/ui/files/editor/editor.tsx";
import { bufferFromContent, type EditorSession, type TextBuffer } from "@extensions/webui/ui/files/editor/editor-buffer.ts";
import { diffLineStatuses, type GutterMark } from "@utils/diff.ts";
import { mount, type DomNode, type Mounted } from "@utils/jsx";
import { readFileSync, readdirSync } from "node:fs";

const noop = (): void => {};

// ── Engine harness: fake clock + counting fetch + counting diff ────────────

const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

type Timer = { id: number; at: number; cb: () => void; dead: boolean };

function fakeClock() {
  const timers: Timer[] = [];
  let now = 0;
  let seq = 0;
  return {
    setTimeoutFn: (cb: () => void, ms: number): unknown => {
      timers.push({ id: ++seq, at: now + ms, cb, dead: false });
      return seq;
    },
    clearTimeoutFn: (id: unknown): void => {
      const t = timers.find((x) => x.id === (id as number));
      if (t) t.dead = true;
    },
    /** Fire every due timer in temporal order, settling promises between. */
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (;;) {
        const due = timers
          .filter((t) => !t.dead && t.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        now = due.at;
        due.cb();
        await settle();
      }
      now = target;
      await settle();
    },
  };
}

const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);

function joinOf(entries: Array<{ p: string; g: string; t: string; h?: string }>): StatusJoin {
  return buildStatusJoin({
    repos: [{ key: "w", root: "/w", stale: false, truncated: false, entries }],
  });
}

function harness(opts: {
  join?: StatusJoin | null;
  /** oid -> base text, or null (the bridge's honest refusal shape). */
  blobs?: Record<string, string | null>;
  /** Hold every blob read until release() (pins the in-flight dedupe). */
  hold?: boolean;
} = {}) {
  const clock = fakeClock();
  let join = opts.join ?? null;
  const requested: string[] = [];
  const held: Array<() => void> = [];
  let diffCalls = 0;
  let marks: Record<string, (GutterMark | null)[]> = {};
  const blobText = (oid: string): string | null => {
    const blob = opts.blobs?.[oid];
    if (blob === null) return null; // refusal: the correlated-error shape
    return typeof blob === "string" ? blob : `base-of-${oid}`;
  };
  const engine: GutterEngine = createGutterEngine({
    requestBlob: (oid) => {
      requested.push(oid);
      if (opts.hold) {
        return new Promise((resolve) => {
          held.push(() => resolve(blobText(oid)));
        });
      }
      return Promise.resolve(blobText(oid));
    },
    join: () => join,
    diff: (a, b) => {
      diffCalls++;
      return diffLineStatuses(a, b);
    },
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onMarks: (m) => {
      marks = m;
    },
  });
  return {
    engine,
    clock,
    requested,
    diffCalls: () => diffCalls,
    marksOf: (path: string) => marks[path] ?? null,
    marksCount: () => Object.keys(marks).length,
    release: () => {
      const r = held.splice(0, held.length);
      for (const f of r) f();
    },
    setJoin: (j: StatusJoin | null) => {
      join = j;
    },
  };
}

/** An armed dirty file: join says /w/f.ts is modified with base oid OID_A. */
const dirtyJoin = () => joinOf([{ p: "f.ts", g: "M", t: "modified", h: OID_A }]);

const BASE = "alpha\nbravo\ncharlie\n";

const note = (engine: GutterEngine, path: string, text: string): void => {
  const buf = bufferFromContent(text);
  engine.noteBufferText(path, buf.lines, buf.endsNL);
};

// ── Engine: arm rule ──────────────────────────────────────────────────────

describe("gutter engine: arm rule", () => {
  it("modified/staged with h arms; every other tone and every h-less entry never arms", async () => {
    // "renamed" is not a shipped tone (the provider runs with rename
    // detection off); it stays on this list to pin that a stale-server
    // tone is junk the client never arms traffic for.
    for (const t of ["added", "deleted", "renamed", "conflict", "untracked", "submodule"]) {
      const h = harness({ join: joinOf([{ p: "f.ts", g: "X", t, h: OID_A }]) });
      note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
      await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
      expect(h.requested.length).toBe(0); // tone unarmed: zero blob traffic, ever
      expect(h.marksOf("/w/f.ts")).toBeNull();
    }
    // Armed tones need h too (empty repo / conflict / symlink entries lack it).
    for (const t of ["modified", "staged"] as const) {
      const h = harness({ join: joinOf([{ p: "f.ts", g: "M", t }]) });
      note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
      await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
      expect(h.requested.length).toBe(0);
      expect(h.marksOf("/w/f.ts")).toBeNull();
    }
    // staged + h arms (the base blob keeps marks stable across `git add`).
    const staged = harness({ join: joinOf([{ p: "f.ts", g: "M", t: "staged", h: OID_A }]), blobs: { [OID_A]: BASE } });
    note(staged.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    await staged.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(staged.marksOf("/w/f.ts")).toEqual([null, "modified", null, null]);
    // Rename detection is OFF, so a staged rename arrives as a delete of
    // the old path plus an add of the new; neither half arms a gutter.
    const pair = harness({
      join: joinOf([
        { p: "old.ts", g: "D", t: "deleted" },
        { p: "new.ts", g: "A", t: "added", h: OID_A },
      ]),
      blobs: { [OID_A]: BASE },
    });
    note(pair.engine, "/w/old.ts", "alpha\nCHANGED\ncharlie\n");
    note(pair.engine, "/w/new.ts", "alpha\nCHANGED\ncharlie\n");
    await pair.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(pair.requested.length).toBe(0);
    expect(pair.marksOf("/w/new.ts")).toBeNull();
  });

  it("no join (no frame ever seen) / clean entry: ZERO blob reads (dormant posture)", async () => {
    const dormant = harness({ join: null });
    note(dormant.engine, "/w/f.ts", BASE);
    await dormant.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(dormant.requested.length).toBe(0);

    // A CLEAN file (join has no entry for it): notes compute nothing.
    const clean = harness({ join: joinOf([]) });
    note(clean.engine, "/w/clean.ts", BASE);
    await clean.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(clean.requested.length).toBe(0);
    expect(clean.marksOf("/w/clean.ts")).toBeNull();
  });

  it("over 20000 lines is honest absence: no diff, no read, no marks", async () => {
    const h = harness({ join: dirtyJoin() });
    const big = "x\n".repeat(GUTTER_MAX_LINES + 1);
    note(h.engine, "/w/f.ts", big);
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.diffCalls()).toBe(0);
    expect(h.requested.length).toBe(0);
    expect(h.marksOf("/w/f.ts")).toBeNull();
  });
});

// ── Engine: debounce, fetch discipline, caches ─────────────────────────────

describe("gutter engine: debounce + blob reads", () => {
  it("20 edits inside the 250 ms window => EXACTLY ONE diffLineStatuses call (counter)", async () => {
    const h = harness({ join: dirtyJoin(), blobs: { [OID_A]: BASE } });
    for (let i = 0; i < 20; i++) {
      note(h.engine, "/w/f.ts", `alpha\nbravo ${i}\ncharlie\n`);
      await h.clock.advance(GUTTER_DEBOUNCE_MS - 1); // 249 ms apart: the timer re-arms, never fires
    }
    expect(h.diffCalls()).toBe(0);
    await h.clock.advance(1);
    await h.clock.advance(0);
    expect(h.diffCalls()).toBe(1);
    expect(h.marksOf("/w/f.ts")).toEqual([null, "modified", null, null]);
    // A scroll repaint hands over the IDENTICAL lines array: the timer is
    // untouched and no recompute rides it.
    const buf = bufferFromContent("alpha\nbravo 19\ncharlie\n");
    h.engine.noteBufferText("/w/f.ts", buf.lines, buf.endsNL); // different array: an edit...
    h.engine.noteBufferText("/w/f.ts", buf.lines, buf.endsNL); // ...same identity now: pure repaints
    await h.clock.advance(GUTTER_DEBOUNCE_MS * 4);
    expect(h.diffCalls()).toBe(2);
    expect(h.requested.length).toBe(1); // the base is immutable: read once, cached forever
  });

  it("a blob read asks for the bare oid; re-notes ride the cached base", async () => {
    const h = harness({ join: dirtyJoin(), blobs: { [OID_A]: BASE } });
    note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested).toEqual([OID_A]);
    note(h.engine, "/w/f.ts", "alpha\nCHANGED2\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(1);
  });

  it("a refused blob clears marks and negative-caches the oid: NO retry loop", async () => {
    const h = harness({ join: dirtyJoin(), blobs: { [OID_A]: null } });
    note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(1);
    expect(h.marksOf("/w/f.ts")).toBeNull();
    // Keep typing AND let snapshots land: the refused oid is attempted
    // once, ever -- never on a spin.
    for (let i = 0; i < 3; i++) {
      note(h.engine, "/w/f.ts", `alpha\nCHANGED ${i}\ncharlie\n`);
      await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
      h.engine.reevaluate();
      await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    }
    expect(h.requested.length).toBe(1);
    expect(h.diffCalls()).toBe(0);
  });

  it("two paths sharing one oid stay pending until the blob settles, then both mark", async () => {
    // The oid-keyed in-flight dedupe lives in the bridge (pinned in
    // workspace-status.test.tsx); the engine only owes: nothing publishes
    // before the read settles, everything does after.
    const join = joinOf([
      { p: "f.ts", g: "M", t: "modified", h: OID_A },
      { p: "g.ts", g: "M", t: "modified", h: OID_A },
    ]);
    const h = harness({ join, blobs: { [OID_A]: BASE }, hold: true });
    note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    note(h.engine, "/w/g.ts", "alpha\nCHANGED2\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.marksCount()).toBe(0); // nothing settled yet
    h.release();
    await settle();
    expect(h.marksCount()).toBe(2);
  });

  it("base cache is an LRU of 64: the 65th distinct oid evicts the oldest, the newest stays", async () => {
    const N = BASE_BLOB_CACHE_MAX + 1;
    const entries = Array.from({ length: N }, (_, i) => ({
      p: `f${i}.ts`,
      g: "M",
      t: "modified",
      h: i.toString(16).padStart(40, "0"),
    }));
    const h = harness({ join: joinOf(entries) });
    for (const e of entries) note(h.engine, `/w/${e.p}`, "alpha\nCHANGED\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(N);
    // The oldest oid left the cache: an edit to f0 refetches it.
    note(h.engine, "/w/f0.ts", "alpha\nCHANGED x\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(N + 1);
    // A recent one does not.
    note(h.engine, `/w/f${N - 1}.ts`, "alpha\nCHANGED x\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(N + 1);
  });

  it("snapshot churn on an immutable oid is zero work; a churned entry reuses the cached base", async () => {
    const h = harness({ join: dirtyJoin(), blobs: { [OID_A]: BASE } });
    note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(1);
    // Same entry, identical re-push (the refresh reply racing the generation
    // broadcast): marks survive, zero work.
    h.setJoin(dirtyJoin());
    h.engine.reevaluate();
    await settle();
    expect(h.requested.length).toBe(1);
    expect(h.marksOf("/w/f.ts")).not.toBeNull();
    // The entry churns (git add flips the tone) under the SAME base oid:
    // the oid is immutable content, so the cached bytes stay correct.
    h.setJoin(joinOf([{ p: "f.ts", g: "MM", t: "staged", h: OID_A }]));
    h.engine.reevaluate();
    await settle();
    note(h.engine, "/w/f.ts", "alpha\nCHANGED2\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(1);
    expect(h.marksOf("/w/f.ts")).not.toBeNull();
  });

  it("entry gone clears marks; a new h refetches and recomputes; a refused oid is attempted once, ever", async () => {
    const h = harness({ join: dirtyJoin(), blobs: { [OID_A]: BASE, [OID_B]: null } });
    note(h.engine, "/w/f.ts", "alpha\nCHANGED\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.marksOf("/w/f.ts")).not.toBeNull();
    // The commit landed: entry gone (clean) -> marks clear immediately.
    h.setJoin(joinOf([]));
    h.engine.reevaluate();
    await settle();
    expect(h.marksOf("/w/f.ts")).toBeNull();
    // Dirty again against a NEW base oid -> refetch.
    h.setJoin(joinOf([{ p: "f.ts", g: "M", t: "modified", h: OID_B }]));
    h.engine.reevaluate();
    await settle();
    expect(h.requested.length).toBe(2);
    expect(h.marksOf("/w/f.ts")).toBeNull(); // refused: honest absence
    // The same refused oid re-arms (a fresh frame repeats it): the refusal
    // is negative-cached, one attempt ever -- no retry spin.
    h.setJoin(joinOf([{ p: "f.ts", g: "MM", t: "modified", h: OID_B }]));
    h.engine.reevaluate();
    await settle();
    note(h.engine, "/w/f.ts", "alpha\nCHANGED3\ncharlie\n");
    await h.clock.advance(GUTTER_DEBOUNCE_MS + 1);
    expect(h.requested.length).toBe(2);
  });
});

// ── Join additions: base oid ──────────────────────────────────────────────

describe("join: base oid", () => {
  it("h rides file entries only -- derived dirs and untracked inheritance never carry it", () => {
    const join = buildStatusJoin({
      repos: [{
        key: "w",
        root: "/w",
        stale: false,
        truncated: false,
        entries: [
          { p: "src/a.ts", g: "M", t: "modified", h: OID_A },
          { p: "fresh/", g: "U", t: "untracked" },
        ],
      }],
    });
    expect(statusLookup(join, "/w/src/a.ts")).toEqual({ g: "M", t: "modified", h: OID_A });
    expect(statusLookup(join, "/w/src")?.h).toBeUndefined();
    expect(statusLookup(join, "/w")?.h).toBeUndefined();
    expect(statusLookup(join, "/w/fresh/new.txt")).toEqual({ g: "U", t: "untracked" });
  });

  it("junk h degrades to a badge with no gutter base (the same defensive stance as tone/glyph)", () => {
    const join = buildStatusJoin({
      repos: [
        {
          key: "w",
          root: "/w",
          stale: false,
          truncated: false,
          entries: [
            { p: "a.ts", g: "M", t: "modified", h: "XYZ" },
            { p: "b.ts", g: "M", t: "modified", h: "A".repeat(39) },
            { p: "c.ts", g: "M", t: "modified" },
          ],
        },
      ],
    });
    expect(statusLookup(join, "/w/a.ts")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/b.ts")).toEqual({ g: "M", t: "modified" });
    expect(statusLookup(join, "/w/c.ts")).toEqual({ g: "M", t: "modified" });
  });
});

// ── Editor DOM: the row-cache trap + the negative pin ──────────────────────

let current: Mounted | null = null;
let refMount: Mounted | null = null;

afterEach(() => {
  current?.unmount();
  current = null;
  refMount?.unmount();
  refMount = null;
  marksAtom({});
});

let paths = 0;
const nextPath = (): string => `/rootA/egutter/f${paths++}.ts`;

const sess = (path: string, buffer: TextBuffer): EditorSession => ({ path, buffer, baseMtimeMs: 1, saving: false });

const editorProps = (path: string, session: EditorSession, wrap = false) => (
  <FileEditor
    path={path}
    session={session}
    lang={undefined}
    guessed={undefined}
    showWs={false}
    wrap={wrap}
    onCommit={noop}
    onSave={noop}
    onReload={noop}
    onToggleWs={noop}
    onToggleWrap={noop}
  />
);

function mountEditor(path: string, buffer: TextBuffer, wrap = false): {
  host: HTMLElement;
  rerender: (buffer?: TextBuffer) => void;
} {
  const host = document.createElement("div");
  current = mount(editorProps(path, sess(path, buffer), wrap), host as unknown as DomNode);
  return {
    host: host as unknown as HTMLElement,
    rerender: (b = buffer) => current!.render(editorProps(path, sess(path, b), wrap)),
  };
}

const rowEl = (host: HTMLElement, line1: number) => host.querySelector(`.editor-line[data-line="${line1}"]`);
const stripPath = (host: HTMLElement, path: string): string =>
  ((host.querySelector(".editor") as Element).innerHTML).split(path).join("@@PATH@@");

// Pre-gutter goldens: the same fixture rendered before any status frame
// arrived, byte for byte.
const PLAIN_EDITOR = `<div class="editor-stage"><div class="editor-viewport"><div class="editor-canvas" style="height:60px"><textarea class="editor-input" data-bwignore="true" data-1p-ignore="true" data-lpignore="true" aria-label="Editing @@PATH@@" spellcheck="false" autocorrect="off" autocapitalize="off" wrap="off" style="left:0px;top:0px"></textarea><!----><div class="editor-window" style="top:0px"><div class="editor-line" data-line="1"><span class="file-ln" aria-hidden="true">1</span><code class="editor-code"><span class="editor-caret" style="left:0px;height:20px" aria-hidden="true"></span><span class="tk tk-default">alpha</span><!----></code></div><div class="editor-line" data-line="2"><span class="file-ln" aria-hidden="true">2</span><code class="editor-code"><!----><span class="tk tk-default">bravo</span><!----></code></div><div class="editor-line" data-line="3"><span class="file-ln" aria-hidden="true">3</span><code class="editor-code"><!----><span class="tk tk-default">charlie</span><!----></code></div></div></div><span class="editor-measure" aria-hidden="true">0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000</span></div><div class="editor-minimap" role="scrollbar" aria-orientation="vertical" aria-label="@@PATH@@ minimap scrollbar" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"><div class="editor-minimap-track" aria-hidden="true"><div class="editor-minimap-marks"></div><span class="editor-minimap-thumb" style="top:2px;height:596px"></span><div class="editor-minimap-cursors"><span class="editor-minimap-cursor is-primary" style="top:2px;height:2px"></span></div></div></div></div><!----><div class="file-view-bar editor-bar"><!----><span class="file-view-status" role="status">3 lines · saved</span><button type="button" class="icon-btn file-reload-btn editor-goto-btn" title="Caret position (row:col). Click to jump: N keeps the column, N:M sets both." aria-label="Caret at row 1, column 1. Jump to line.">1:1</button><!----><button type="button" class="icon-btn file-reload-btn editor-ws-btn" title="Toggle visible whitespace" aria-label="Toggle visible whitespace" aria-pressed="false"><svg viewbox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h0.01"></path><path d="M8 12h10"></path><path d="M15 8l4 4-4 4"></path></svg></button><button type="button" class="icon-btn file-reload-btn editor-wrap-btn" title="Toggle word wrap (soft wrap at the pane width)" aria-label="Toggle word wrap" aria-pressed="false"><svg viewbox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16"></path><path d="M4 12h13a3 3 0 1 1 0 6h-3"></path><path d="M15 15l-2.5 3L15 21"></path><path d="M4 18h4"></path></svg></button><button type="button" class="icon-btn file-reload-btn file-bar-reload" title="Re-read the file from the top" aria-label="Reload"><svg viewbox="0 0 24 24" width="16" height="16" aria-hidden="true" tabindex="-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="file-reload-glyph"><path d="M23 4v6h-6M20.49 15a9 9 0 1 1-2.13-9.36L23 10"></path></svg></button></div>`;

const PROBE_CELL = `<span class="file-ln">1</span><code class="editor-code"></code>`;

describe("editor gutter marks", () => {
  it("THE CACHE-BAIL PIN: mutating marks + sig rebuilds the row (NOT the cached vnode)", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host, rerender } = mountEditor(path, buf);
    const before = editorRowCacheEntry(path, 1);
    const untouched = editorRowCacheEntry(path, 2);
    expect(before).not.toBeUndefined();
    expect(untouched).not.toBeUndefined();
    expect(before!.sig.includes("|g")).toBe(false);

    marksAtom({ [path]: [null, "modified", null] });
    rerender();

    const after = editorRowCacheEntry(path, 1)!;
    expect(after.sig).toBe(`${before!.sig}|gm`); // the token appended -- nothing else moved
    expect(after.node).not.toBe(before!.node); // NOT the cached vnode
    const ln = rowEl(host, 2)!.querySelector(".file-ln")!;
    expect(ln.querySelector(".ws-mark.ws-mark-modified")).not.toBeNull();
    expect(ln.textContent).toBe("2"); // the number still reads through
    // Untouched rows stay cached (the marks flip is per-row, not per-render).
    const still = editorRowCacheEntry(path, 2)!;
    expect(still.node).toBe(untouched!.node);
    expect(still.sig).toBe(untouched!.sig);
    expect(rowEl(host, 3)!.querySelector(".ws-mark")).toBeNull();
  });

  it("every mark value folds its own token and class, and flipping marks re-paints", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host, rerender } = mountEditor(path, buf);
    marksAtom({ [path]: ["added", null, null] });
    rerender();
    expect(editorRowCacheEntry(path, 0)!.sig.endsWith("|ga")).toBe(true);
    expect(rowEl(host, 1)!.querySelector(".ws-mark-added")).not.toBeNull();
    marksAtom({ [path]: ["deleted-before", null, null] });
    rerender();
    expect(editorRowCacheEntry(path, 0)!.sig.endsWith("|gd")).toBe(true);
    expect(rowEl(host, 1)!.querySelector(".ws-mark-deleted")).not.toBeNull();
    expect(rowEl(host, 1)!.querySelector(".ws-mark-added")).toBeNull();
    // Marks cleared: the row falls back to the EXACT unmarked sig (no tail).
    marksAtom({});
    rerender();
    expect(editorRowCacheEntry(path, 0)!.sig.includes("|g")).toBe(false);
  });

  it("deleted-before rides its anchor row between lines, top of file included", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host, rerender } = mountEditor(path, buf);
    marksAtom({ [path]: ["deleted-before", null, "deleted-before"] });
    rerender();
    // i=0 => the FIRST row's top edge (the +B,0 with B=0 anchor); the mark
    // lives INSIDE the row's .file-ln cell (the 4em gutter carries it).
    expect(rowEl(host, 1)!.querySelector(".file-ln .ws-mark.ws-mark-deleted")).not.toBeNull();
    expect(rowEl(host, 2)!.querySelector(".ws-mark")).toBeNull();
    expect(rowEl(host, 3)!.querySelector(".file-ln .ws-mark.ws-mark-deleted")).not.toBeNull();
  });

  it("no status frame + no marks: the editor DOM equals the pre-gutter golden byte for byte, sigs carry NO token tail", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host } = mountEditor(path, buf);
    expect(stripPath(host, path)).toBe(PLAIN_EDITOR);
    const ln = rowEl(host, 1)!.querySelector(".file-ln")!;
    expect(ln.innerHTML).toBe("1");
    expect(ln.querySelector(".ws-mark")).toBeNull();
    expect(host.querySelectorAll(".ws-mark").length).toBe(0);
    // Exact sig strings (head row carries the caret; nothing carries |g).
    expect(editorRowCacheEntry(path, 0)!.sig).toBe("|c0:0||-|8");
    expect(editorRowCacheEntry(path, 1)!.sig).toBe("|||-|8");
    expect(editorRowCacheEntry(path, 2)!.sig).toBe("|||-|8");
  });

  it("wrap ON: marks render, the hidden probe row stays mark-free and shape-stable", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host, rerender } = mountEditor(path, buf, true);
    marksAtom({ [path]: [null, "modified", null] });
    rerender();
    const probe = host.querySelector(".editor-wrap-probe")!;
    expect(probe).not.toBeNull();
    expect(probe.querySelector(".ws-mark")).toBeNull();
    const probeShape = (probe as unknown as { innerHTML: string }).innerHTML;
    expect(probeShape).toBe(PROBE_CELL); // the 83263b2b probe markup, untouched
    expect(rowEl(host, 2)!.querySelector(".file-ln .ws-mark-modified")).not.toBeNull();
    rerender();
    expect((probe as unknown as { innerHTML: string }).innerHTML).toBe(probeShape);
    expect(editorRowCacheEntry(path, 1)!.sig.endsWith("|gm")).toBe(true);
  });

  it("the ws-mark family only: no provider-named class ever reaches the DOM or the shipped sources", () => {
    const path = nextPath();
    const buf = bufferFromContent("alpha\nbravo\ncharlie\n");
    const { host, rerender } = mountEditor(path, buf);
    marksAtom({ [path]: ["added", "modified", "deleted-before"] });
    rerender();
    expect(stripPath(host, path).match(/git-[a-z-]+/g)).toBeNull();
    // The stylesheet split: rules live in ui/styles/*.css behind the
    // styles.css entry -- the hygiene pin scans the rule files, not the index.
    const cssFiles = readdirSync("src/extensions/webui/ui/styles")
      .filter((f) => f.endsWith(".css"))
      .map((f) => `src/extensions/webui/ui/styles/${f}`);
    for (const file of [
      "src/extensions/webui/ui/files/editor/editor.tsx",
      "src/extensions/webui/ui/files/status.ts",
      ...cssFiles,
    ]) {
      const src = readFileSync(file, "utf8");
      expect(src.match(/\bgit\b/gi)).toBeNull();
      expect(src.match(/git-[a-z-]+/g)).toBeNull();
    }
  });
});

// ── Micro-bench: scroll a large marked fixture ────────────────────────────

describe("gutter DOM micro-bench (20k marked lines)", () => {
  it("scrolling allocates nothing beyond the ROW_CACHE_MAX bound", () => {
    const path = nextPath();
    const total = 20000;
    const buf = bufferFromContent(Array.from({ length: total }, (_, i) => `line ${i}`).join("\n") + "\n");
    const marks: (GutterMark | null)[] = new Array<GutterMark | null>(total).fill(null);
    for (let i = 0; i < total; i++) {
      marks[i] = i % 4 === 0 ? "modified" : i % 7 === 0 ? "added" : i % 11 === 0 ? "deleted-before" : null;
    }
    marksAtom({ [path]: marks });
    const { host, rerender } = mountEditor(path, buf);
    const viewport = host.querySelector(".editor-viewport") as unknown as HTMLElement & { clientHeight: number; scrollTop: number };
    viewport.clientHeight = 400;
    // Arm the viewport through the real channel (the scroll handler owns
    // viewportH); window = rows 0..31 from here on.
    viewport.scrollTop = 0;
    viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
    rerender();

    // Count DOM element allocations (the per-row allocation proxy: cached
    // rows bail the whole subtree, so an allocation means a row rebuilt).
    const doc = host.ownerDocument as unknown as { createElement: (t: string) => HTMLElement } | null;
    if (doc === null) throw new Error("bench needs the test document");
    const origCreate = doc.createElement.bind(doc);
    let created = 0;
    doc.createElement = (t: string): HTMLElement => {
      created++;
      return origCreate(t);
    };
    try {
      // (1) idle re-render (same scrollTop, same marks): the whole window
      // bails on the row cache -- zero allocations is the sharp bound.
      created = 0;
      rerender();
      const idle = created;

      // (2) an 8-line scroll: the window slides by two rows (start =
      // line - OVERSCAN(6)), so only those two entering subtrees are new.
      created = 0;
      viewport.scrollTop = 8 * EDIT_LINE_H;
      viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
      rerender();
      const twoRows = created;

      // (3) full sweep to the file end: bounded cache, bounded per step.
      created = 0;
      let maxCache = 0;
      const steps = 200;
      const t0 = performance.now();
      for (let s = 1; s <= steps; s++) {
        viewport.scrollTop = Math.min(s * 1950, (total - 20) * EDIT_LINE_H);
        viewport.dispatchEvent({ type: "scroll", currentTarget: viewport } as unknown as Event);
        rerender();
        maxCache = Math.max(maxCache, editorRowCacheSize(path));
      }
      const ms = performance.now() - t0;
      const sweep = created;

      expect(idle).toBe(0);
      expect(twoRows).toBeGreaterThan(0);
      expect(twoRows).toBeLessThanOrEqual(20); // two row subtrees (div/gutter/code/tokens), nothing more
      expect(maxCache).toBeLessThanOrEqual(ROW_CACHE_MAX);
      // 200 steps x a ~30-row window x a handful of elements each; anything
      // quadratic (file-length-scaled allocation) lands two orders up.
      expect(sweep).toBeLessThan(steps * 300);
      console.log(
        `[gutter-bench] 20k lines, viewport 400px: idle-rerender allocs=${idle}; ` +
        `8-line scroll allocs=${twoRows}; sweep=${steps} steps ` +
        `(${(sweep / steps).toFixed(1)} allocs/step) in ${ms.toFixed(0)}ms ` +
        `(${(ms / steps).toFixed(2)}ms/step); max row-cache size=${maxCache}/${ROW_CACHE_MAX}`,
      );
    } finally {
      doc.createElement = origCreate;
    }
  });
});
