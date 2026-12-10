// The split-mode completion-ignore toggle: Alt+I (spelled ESC+i by the raw
// decoder; no collision in the split editor's key map) flips a
// session-scoped flag that rides every later provider request as
// ctx.respectIgnores === false -- landing on the next request with no popup
// open, re-running the visible span when one is. The legacy readline
// completer never grows the field.

import { describe, it, expect, afterAll } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { TMP_PARENT } from "../mocks/io.ts";
import { OutputBridge } from "@extensions/ui-interactive-cli/split-bridge.ts";
import { GridTerminal, FakeClock, MemoryKeySource } from "@utils/cli/renderer/index.ts";
import { runInteractiveSession } from "@extensions/ui-interactive-cli/index.ts";
import { buildEditorCompleter, buildReadlineCompleter } from "@extensions/ui-interactive-cli/completions.ts";
import type { CompletionContext } from "@core/completion.ts";
import type { SignalHost, TeardownSignal } from "@utils/cli/renderer/seams.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-cli-ignores-"));

class FakeSignalHost implements SignalHost {
  handlers: Record<TeardownSignal, (() => void)[]> = { SIGTERM: [], SIGHUP: [], SIGQUIT: [] };
  exits: number[] = [];
  on(signal: TeardownSignal, cb: () => void): () => void {
    this.handlers[signal].push(cb);
    return () => {
      this.handlers[signal] = this.handlers[signal].filter((h) => h !== cb);
    };
  }
  exit(code: number): void {
    this.exits.push(code);
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

async function withStubbedSessionManager(sm: unknown, fn: () => Promise<void>): Promise<void> {
  const { SessionManager: SM } = await import("@core/session/index.ts");
  const original = SM.create;
  (SM as unknown as { create: unknown }).create = async () => sm;
  try {
    await fn();
  } finally {
    (SM as unknown as { create: unknown }).create = original;
  }
}

interface Rig {
  bridge: OutputBridge;
  keys: MemoryKeySource;
  clock: FakeClock;
  done: Promise<void>;
  seenCtxs: CompletionContext[];
}

function makeRig(
  provider?: (ctx: CompletionContext) => Promise<Array<{ value: string; display?: string }>>,
): Rig {
  const term = new GridTerminal({ rows: 24, cols: 80 });
  const clock = new FakeClock();
  const sig = new FakeSignalHost();
  const bridge = new OutputBridge({ terminal: term, clock, signalHost: sig, statusPalette: null });
  bridge.mount();
  const keys = new MemoryKeySource();

  const seenCtxs: CompletionContext[] = [];
  const completionDouble = {
    register: () => () => {},
    request: async (ctx: CompletionContext) => {
      seenCtxs.push(ctx);
      return provider ? await provider(ctx) : [];
    },
    handlerCount: () => 0,
    clear: () => {},
  };

  const agent = {
    sessionId: "s1",
    commandRegistry: { names: () => ["test"] },
    modelRegistry: {},
    getMessages: () => [],
  };
  const sm = {
    getAgent: () => agent,
    sessionId: () => "s1",
    isSessionRunning: () => false,
    getBus: () => ({ run: async () => {} }),
    getTaskManager: () => null,
    executeCommand: async () => undefined,
    onSessionEvents: () => () => {},
    interrupt: () => {},
    cancel: () => {},
    enqueue: () => {},
    sessionIds: () => ["s1"],
    getSessionInfo: () => ({ id: "s1", model: "test-model" }),
  };
  const core = {
    resolved: { model: "test-model", theme: "dark", profileName: "test", modelRegistry: {} },
    config: { uiInteractiveCli: { shellMode: false, pasteMarkerMinChars: 80, renderer: "split" } },
    hooks: { on: () => {}, notifyHooks: () => {} },
    completion: completionDouble,
    extensions: { get: () => undefined, getAll: () => [], cleanup: () => {} },
    createLlmClient: () => ({ resolveProviderSettings: () => ({ url: "http://test", apiKey: null }) }),
  };

  const done = withStubbedSessionManager(sm, async () => {
    await runInteractiveSession({}, core as never, { bridge, keySource: keys });
  });
  return { bridge, keys, clock, done, seenCtxs };
}

describe("split-mode ignore toggle: alt-i -> ctx -> next request", () => {
  it("Alt+I flips the flag into every subsequent provider request; each flip logs one transcript line", async () => {
    const rig = makeRig();
    await rig.done;
    rig.clock.runAll();

    // A path-shaped word + Tab fires the provider round.
    rig.keys.push("a/");
    rig.keys.push("\t"); // ctrl-I == Tab; the popup request runs the providers
    await tick();
    rig.clock.runAll();
    expect(rig.seenCtxs.length).toBeGreaterThanOrEqual(1);
    expect("respectIgnores" in rig.seenCtxs[0]!).toBe(false); // default: the field is absent
    expect(rig.bridge.transcriptLog.some((l) => l.includes("ignores off"))).toBe(false); // ON paints nothing

    // Flip OFF: one honest transcript line (the popup has no footer seam).
    rig.keys.push("\x1bi"); // ESC + i decodes as alt-i
    await tick();
    expect(rig.bridge.transcriptLog.some((l) => l.includes("ignores off -- Alt+I re-enables"))).toBe(true);

    // The NEXT request carries the posture.
    rig.keys.push("\t");
    await tick();
    rig.clock.runAll();
    const off = rig.seenCtxs.at(-1)!;
    expect(off.respectIgnores).toBe(false);

    // Flip back: requests respect again, and the ON line rides the transcript.
    rig.keys.push("\x1bi");
    await tick();
    expect(rig.bridge.transcriptLog.some((l) => l.includes("ignores on -- Alt+I includes them"))).toBe(true);
    rig.keys.push("b/");
    rig.keys.push("\t");
    await tick();
    rig.clock.runAll();
    expect("respectIgnores" in rig.seenCtxs.at(-1)!).toBe(false);
  }, 20_000);
});

describe("plain typing is not stolen by the chord", () => {
  // A bare "i" (no ESC prefix) lands in the buffer as text: the alt-i
  // binding covers exactly the unhandled seam, nothing wider.
  it('typing "i" reaches the buffer and never touches the posture', async () => {
    const rig = makeRig();
    await rig.done;
    rig.clock.runAll();
    rig.keys.push("i");
    await tick();
    rig.clock.runAll();
    expect(rig.bridge.editor!.text).toBe("i");
    expect(rig.bridge.transcriptLog.some((l) => l.includes("ignores"))).toBe(false);
  }, 20_000);
});

describe("completer cache follows the posture (unit)", () => {
  it("buildEditorCompleter keys its provider cache by the ignore posture: a flip misses, no stale rows", async () => {
    const seen: CompletionContext[] = [];
    const core = {
      completion: {
        register: () => () => {},
        request: async (ctx: CompletionContext) => {
          seen.push(ctx);
          return [{ value: `x-${ctx.respectIgnores === false ? "off" : "on"}` }, { value: "x-share" }];
        },
      },
    } as never;
    const view = {
      text: "a/",
      cursor: 2,
      openPopup: () => {},
    } as never;
    let respects = true;
    const completer = buildEditorCompleter(
      { getAgent: () => ({}) } as never,
      core,
      () => view,
      false,
      { respectIgnores: () => respects },
    );
    const cold = completer("a/", 0);
    await tick();
    expect(seen).toHaveLength(1);
    expect("respectIgnores" in seen[0]!).toBe(false);
    expect(cold).toBeUndefined(); // cold cache: no rows on the first Tab
    const warm = completer("a/", 0); // warm cache answers synchronously (the established posture)
    expect(warm!.some((r) => r.label === "x-on")).toBe(true);
    await tick();

    respects = false;
    const flipped = completer("a/", 0);
    // The flip must NOT serve the old posture's cached rows: the new key is
    // cold, so this call answers without the "x-on" row.
    expect(flipped === undefined || !flipped.some((r) => r.label === "x-on")).toBe(true);
    await tick();
    const last = seen.at(-1)!;
    expect(last.respectIgnores).toBe(false);
  });
});

describe("legacy readline path stays byte-identical", () => {
  it("buildReadlineCompleter never grows the ctx field and never sees the toggle", async () => {
    const seen: CompletionContext[] = [];
    const core = {
      completion: {
        request: async (ctx: CompletionContext) => {
          seen.push(ctx);
          return [{ value: "src/main.ts" }];
        },
      },
    } as never;
    const sm = { getAgent: () => ({ sessionId: "s", commandRegistry: { names: () => [] } }) };
    const completer = buildReadlineCompleter(sm as never, core);
    const result = await new Promise<[string[], string]>((resolve) => {
      completer("Read @src/ma", (_err, res) => resolve(res));
    });
    expect(seen).toHaveLength(1);
    expect("respectIgnores" in seen[0]!).toBe(false);
    expect(result[0]).toEqual(["src/main.ts"]);
    expect(result[1]).toBe("@src/ma");
  });
});

// ── Flip WHILE the popup is open: the visible rows re-answer now ──────────

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("alt-i with an open popup: decoder byte -> flip -> refreshOpenPopup", () => {
  it("re-runs the current span through the provider seam; a shrunk list clamps the selection", async () => {
    const rig = makeRig(async (ctx) =>
      ctx.respectIgnores === false
        ? [{ value: "ab-1" }, { value: "ab-2" }]
        : [{ value: "ab-1" }, { value: "ab-2" }, { value: "ab-3" }],
    );
    await rig.done;
    rig.clock.runAll();

    rig.keys.push("ab");
    rig.keys.push("\t"); // cold round: the provider reply opens the popup
    await tick();
    rig.clock.runAll();
    const view = rig.bridge.editor!;
    expect(view.popupOpen).toBe(true);
    expect(view.popupRows(80).join("\n")).toContain("ab-3");

    rig.keys.push("\t"); // popup open: Tab cycles the selection
    rig.keys.push("\t");
    rig.clock.runAll();
    expect(view.popup.selectedIndex).toBe(2);

    rig.keys.push("\x1bi"); // flip ON -> OFF while the popup is OPEN (raw ESC+i byte)
    await tick();
    rig.clock.runAll();
    expect(rig.seenCtxs.at(-1)!.respectIgnores).toBe(false); // the re-run rode the seam
    expect(view.popupOpen).toBe(true);
    const rows = view.popupRows(80).join("\n");
    expect(rows).not.toContain("ab-3"); // the old posture's extra row is gone
    expect(rows).toContain("ab-1");
    expect(view.popup.selectedIndex).toBeLessThan(view.popup.matchCount); // clamped, never past the end
    expect(rig.bridge.transcriptLog.some((l) => l.includes("ignores off"))).toBe(true);
  }, 20_000);

  it("an empty result closes the popup honestly (no dead rows linger)", async () => {
    const rig = makeRig(async (ctx) =>
      ctx.respectIgnores === false ? [] : [{ value: "ab-1" }, { value: "ab-2" }],
    );
    await rig.done;
    rig.clock.runAll();

    rig.keys.push("ab");
    rig.keys.push("\t");
    await tick();
    rig.clock.runAll();
    expect(rig.bridge.editor!.popupOpen).toBe(true);

    rig.keys.push("\x1bi");
    await tick();
    rig.clock.runAll();
    expect(rig.bridge.editor!.popupOpen).toBe(false);
    expect(rig.bridge.editor!.popupRows(80)).toEqual([]);
  }, 20_000);

  it("a keystroke during the in-flight re-run supersedes the reply; no double-respawn storm", async () => {
    const gate = deferred<Array<{ value: string }>>();
    const rig = makeRig(async (ctx) => {
      if (ctx.respectIgnores === false) return gate.promise;
      return [{ value: "abc-1" }, { value: "abc-2" }];
    });
    await rig.done;
    rig.clock.runAll();

    rig.keys.push("ab");
    rig.keys.push("\t");
    await tick();
    rig.clock.runAll();
    const view = rig.bridge.editor!;
    expect(view.popupOpen).toBe(true);

    rig.keys.push("\x1bi"); // flip -> OFF: the re-run is in flight (gated reply)
    expect(rig.seenCtxs.filter((c) => c.respectIgnores === false)).toHaveLength(1);
    rig.keys.push("\x1bi"); // flip back ON (warm cache answers; no new request)
    rig.keys.push("\x1bi"); // flip OFF again WHILE still in flight: no second respawn
    expect(rig.seenCtxs.filter((c) => c.respectIgnores === false)).toHaveLength(1);

    rig.keys.push("c"); // typed mid-flight: the span moved, the reply is now stale
    await tick();
    gate.resolve([{ value: "abd-9" }, { value: "abe-8" }]);
    await tick();
    rig.clock.runAll();
    const rows = view.popupRows(80).join("\n");
    expect(view.popupOpen).toBe(true);
    expect(rows).toContain("abc-1");
    expect(rows).not.toContain("abd-9"); // the superseded reply never repainted
  }, 20_000);
});
// ── A flip WHILE the provider round is in flight ──────────────────────────
// The posture rides the cache key, but the reply lands later: a late answer
// gathered under the old posture must not repaint a popup the user is now
// reading under the new one. (The cache write itself stands -- it lands under
// the key it was gathered under, so only a same-posture request can serve it.)

describe("posture flip mid-flight: the late reply does not repaint under the new posture", () => {
  it("an OFF reply resolving while the posture is back ON leaves the popup unpainted", async () => {
    const onGate = deferred<Array<{ value: string }>>();
    const offGate = deferred<Array<{ value: string }>>();
    const core = {
      completion: {
        request: (ctx: CompletionContext) =>
          ctx.respectIgnores === false ? offGate.promise : onGate.promise,
      },
    } as never;
    const painted: string[][] = [];
    const view = {
      text: "ab",
      cursor: 2,
      openPopup: (rows: Array<{ label: string }>) => painted.push(rows.map((r) => r.label)),
    } as never;
    let respects = true;
    const completer = buildEditorCompleter(
      { getAgent: () => ({}) } as never,
      core,
      () => view,
      false,
      { respectIgnores: () => respects },
    );
    completer("ab", 0); // ON round in flight
    respects = false;
    completer("ab", 0); // the flip fires a second round under OFF (different cache key)
    respects = true; // and back ON before either reply lands
    offGate.resolve([{ value: "node_modules/react" }]);
    await tick();
    expect(painted).toEqual([]); // the old posture's rows never repaint the ON popup
    onGate.resolve([{ value: "src/main.ts" }]);
    await tick();
    expect(painted).toEqual([["src/main.ts"]]); // same posture: the reply repaints as usual
  });

  it("an OFF reply resolving while the posture is still OFF repaints normally", async () => {
    const offGate = deferred<Array<{ value: string }>>();
    const core = {
      completion: { request: () => offGate.promise },
    } as never;
    const painted: string[][] = [];
    const view = {
      text: "ab",
      cursor: 2,
      openPopup: (rows: Array<{ label: string }>) => painted.push(rows.map((r) => r.label)),
    } as never;
    let respects = true;
    const completer = buildEditorCompleter(
      { getAgent: () => ({}) } as never,
      core,
      () => view,
      false,
      { respectIgnores: () => respects },
    );
    respects = false;
    completer("ab", 0);
    offGate.resolve([{ value: "node_modules/react" }]);
    await tick();
    expect(painted).toEqual([["node_modules/react"]]);
  });
});