// notes-store (experimental): tool + store behavior on a real filesystem.
// The extension's create() ignores its core handle, so the hooks are driven
// directly and the tools are exercised through execute() with a real
// ToolContext -- no core double, no mock.module. HOTDOG_DATA_DIR is pinned
// to a fresh temp dir for the file's lifetime (the codemode-bridge fixture
// pattern), so every write lands in scratch and the sidecar paths are
// asserted against the mounted root.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolContext } from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { createCommandRegistry } from "@core/extensions/registries.ts";
import { ToolRegistry } from "@core/extensions/tool-registry.ts";
import { create as createNotesStore } from "@experimental/notes-store/index.ts";
import {
  MAX_ENTRIES,
  NotesStore,
  NotesStoreRegistry,
  TOTAL_MAX_BYTES,
  VALUE_MAX_BYTES,
  notesStoreDir,
  notesStorePath,
} from "@experimental/notes-store/store.ts";
import { NoteTool, NotesTool, RecallTool } from "@experimental/notes-store/tools.ts";

const savedDataDir = process.env.HOTDOG_DATA_DIR;
let dataRoot = "";

beforeAll(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "hotdog-notes-store-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

function ctxFor(sessionId: string | null): ToolContext {
  const ctx = new ToolContext();
  if (sessionId !== null) ctx.set("agent", { sessionId });
  return ctx;
}

function noteInput(key: unknown, value: unknown): string {
  return JSON.stringify({ key, value });
}

describe("notes-store tools (note/recall/notes)", () => {
  it("round-trips a value verbatim, including specials", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const recall = new RecallTool(stores);
    const ctx = ctxFor("s-roundtrip");

    const tricky = 'line one\nline two\t"quoted" -- emoji: 🌭 \\ backslash';
    const stored = await note.execute(noteInput("plan.a-1", tricky), ctx);
    expect(stored.isOk()).toBe(true);
    expect(stored.output).toContain("plan.a-1");

    const back = await recall.execute(JSON.stringify({ key: "plan.a-1" }), ctx);
    expect(back.isOk()).toBe(true);
    expect(back.output).toBe(tricky);
  });

  it("notes() lists keys and sizes but never the values", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const notes = new NotesTool(stores);
    const ctx = ctxFor("s-list");
    const secret = "SEKRET-VALUE-do-not-leak";
    await note.execute(noteInput("alpha", secret), ctx);
    await note.execute(noteInput("beta", "x".repeat(100)), ctx);

    const out = await notes.execute(null, ctx);
    expect(out.isOk()).toBe(true);
    expect(out.output).not.toContain(secret);
    expect(out.output).not.toContain("xxxx");
    const doc = JSON.parse(out.output) as {
      count: number;
      totalBytes: number;
      entries: Array<{ key: string; bytes: number }>;
    };
    expect(doc.count).toBe(2);
    expect(doc.entries.map((e) => e.key)).toEqual(["alpha", "beta"]);
    expect(doc.entries[0]!.bytes).toBe(Buffer.byteLength(secret, "utf8"));
    expect(doc.entries[1]!.bytes).toBe(100);
    expect(doc.totalBytes).toBe(doc.entries.reduce((s, e) => s + e.bytes, 0) + "alpha".length + "beta".length);
  });

  it("stores the empty string and recalls it as an empty value, not a miss", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const recall = new RecallTool(stores);
    const ctx = ctxFor("s-empty");
    expect((await note.execute(noteInput("blank", ""), ctx)).isOk()).toBe(true);
    const back = await recall.execute(JSON.stringify({ key: "blank" }), ctx);
    expect(back.isOk()).toBe(true);
    expect(back.output).toBe("");
  });

  it("recall of an unknown key is a clear not-found error with a hint", async () => {
    const stores = new NotesStoreRegistry();
    const recall = new RecallTool(stores);
    const out = await recall.execute(JSON.stringify({ key: "nope" }), ctxFor("s-miss"));
    expect(out.isErr()).toBe(true);
    expect(out.error).toContain("nope");
    expect(out.hint).toContain("notes");
  });

  it("every tool refuses a context without a session", async () => {
    const stores = new NotesStoreRegistry();
    const ctx = ctxFor(null);
    const noSession = "no agent session id";
    expect((await new NoteTool(stores).execute(noteInput("k", "v"), ctx)).error).toContain(noSession);
    expect((await new RecallTool(stores).execute(JSON.stringify({ key: "k" }), ctx)).error).toContain(noSession);
    expect((await new NotesTool(stores).execute(null, ctx)).error).toContain(noSession);
  });

  it("a hostile session id is refused, never used as a path", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const out = await note.execute(noteInput("k", "v"), ctxFor("../../escape"));
    expect(out.isErr()).toBe(true);
    expect(out.error).toContain("notes-store:");
  });
});

describe("notes-store key grammar", () => {
  const bad = [
    "",
    "9lives",
    "_underscore-first",
    ".dot-first",
    "-dash-first",
    "has space",
    "has/slash",
    "has:colon",
    "tab\there",
    `k${"x".repeat(64)}`, // 65 chars
  ];

  it("rejects malformed keys on note and recall", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const recall = new RecallTool(stores);
    const ctx = ctxFor("s-grammar");
    for (const key of bad) {
      const noted = await note.execute(noteInput(key, "v"), ctx);
      expect(noted.isErr()).toBe(true);
      expect(noted.error).toContain("notes-store:");
      const recalled = await recall.execute(JSON.stringify({ key }), ctx);
      expect(recalled.isErr()).toBe(true);
    }
    const listing = JSON.parse((await new NotesTool(stores).execute(null, ctx)).output) as {
      count: number;
    };
    expect(listing.count).toBe(0);
  });

  it("accepts the grammar boundaries", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const recall = new RecallTool(stores);
    const ctx = ctxFor("s-grammar-ok");
    const good = ["a", "Z", "a.b-c_d0", "k".repeat(64), "a1".padEnd(64, "9")];
    for (const key of good) {
      expect((await note.execute(noteInput(key, "v"), ctx)).isOk()).toBe(true);
      expect((await recall.execute(JSON.stringify({ key }), ctx)).output).toBe("v");
    }
  });

  it("rejects non-string key/value arguments", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-types");
    expect((await note.execute(noteInput(42, "v"), ctx)).isErr()).toBe(true);
    expect((await note.execute(noteInput("k", 42), ctx)).isErr()).toBe(true);
    expect((await note.execute("", ctx)).isErr()).toBe(true);
  });
});

describe("notes-store caps", () => {
  it("enforces the 64 KiB value cap in UTF-8 bytes", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-cap-value");
    const atCap = "x".repeat(VALUE_MAX_BYTES);
    expect((await note.execute(noteInput("big", atCap), ctx)).isOk()).toBe(true);
    // Multi-byte: 32768 two-byte runes are exactly 64 KiB; one more breaks it.
    expect((await note.execute(noteInput("mb", "é".repeat(VALUE_MAX_BYTES / 2)), ctx)).isOk()).toBe(true);
    const over = await note.execute(noteInput("mb2", "é".repeat(VALUE_MAX_BYTES / 2 + 1)), ctx);
    expect(over.isErr()).toBe(true);
    expect(over.error).toContain(String(VALUE_MAX_BYTES));
  });

  it("enforces the 200-entry cap but still allows overwrites at the cap", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-cap-count");
    for (let i = 0; i < MAX_ENTRIES; i++) {
      expect((await note.execute(noteInput(`k${i}`, "v"), ctx)).isOk()).toBe(true);
    }
    const over = await note.execute(noteInput("overflow", "v"), ctx);
    expect(over.isErr()).toBe(true);
    expect(over.error).toContain(String(MAX_ENTRIES));
    // An existing key is not a new entry: overwriting at the cap still works.
    expect((await note.execute(noteInput("k0", "updated"), ctx)).isOk()).toBe(true);
  });

  it("enforces the 1 MiB total cap and does not double-count overwrites", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-cap-total");
    // 16 x 64 KiB values = exactly 1 MiB of value bytes (keys add a little,
    // so fill to the total cap with one entry under the value cap).
    const chunk = "x".repeat(VALUE_MAX_BYTES - 16); // leave room for key bytes
    for (let i = 0; i < 16; i++) {
      expect((await note.execute(noteInput(`k${i}`, chunk), ctx)).isOk()).toBe(true);
    }
    const over = await note.execute(noteInput("extra", "y".repeat(1024)), ctx);
    expect(over.isErr()).toBe(true);
    expect(over.error).toContain(String(TOTAL_MAX_BYTES));
    // Replacing a stored entry with another full-size one keeps the total flat.
    const replaced = await note.execute(noteInput("k0", chunk), ctx);
    expect(replaced.isOk()).toBe(true);
  });
});

describe("notes-store overwrite semantics", () => {
  it("replaces in place: one entry, new value, position kept, totals flat", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const recall = new RecallTool(stores);
    const notes = new NotesTool(stores);
    const ctx = ctxFor("s-overwrite");
    await note.execute(noteInput("first", "v1"), ctx);
    await note.execute(noteInput("second", "v2"), ctx);
    await note.execute(noteInput("first", "longer-v2"), ctx);

    expect((await recall.execute(JSON.stringify({ key: "first" }), ctx)).output).toBe("longer-v2");
    const doc = JSON.parse((await notes.execute(null, ctx)).output) as {
      count: number;
      entries: Array<{ key: string }>;
    };
    expect(doc.count).toBe(2);
    expect(doc.entries.map((e) => e.key)).toEqual(["first", "second"]);
  });
});

describe("notes-store persistence and isolation", () => {
  it("survives a restart: a fresh registry re-reads the sidecar", async () => {
    const ctx = ctxFor("s-resume");
    await new NoteTool(new NotesStoreRegistry()).execute(noteInput("persisted", "still here"), ctxFor("s-resume"));

    // "Restart": brand-new registry (and store) over the same session id.
    const restarted = new NotesStoreRegistry();
    const back = await new RecallTool(restarted).execute(JSON.stringify({ key: "persisted" }), ctx);
    expect(back.isOk()).toBe(true);
    expect(back.output).toBe("still here");

    const raw = JSON.parse(await readFile(notesStorePath("s-resume"), "utf8")) as {
      v: number;
      entries: Array<[string, string]>;
    };
    expect(raw.v).toBe(1);
    expect(raw.entries).toContainEqual(["persisted", "still here"]);
    expect(notesStorePath("s-resume").startsWith(notesStoreDir())).toBe(true);
    expect(notesStorePath("s-resume").startsWith(dataRoot)).toBe(true);
  });

  it("never crosses sessions: a second id starts empty", async () => {
    await new NoteTool(new NotesStoreRegistry()).execute(noteInput("mine", "secret-a"), ctxFor("s-iso-a"));
    const other = new NotesStoreRegistry();
    const recall = new RecallTool(other);
    const notes = new NotesTool(other);
    const ctx = ctxFor("s-iso-b");
    expect((await recall.execute(JSON.stringify({ key: "mine" }), ctx)).isErr()).toBe(true);
    const doc = JSON.parse((await notes.execute(null, ctx)).output) as { count: number };
    expect(doc.count).toBe(0);
  });

  it("SESSION_END reclaims the cache without touching the file; resume re-reads it", async () => {
    const inst = createNotesStore({} as never);
    const sessionId = "s-session-end";
    await new NoteTool(new NotesStoreRegistry()).execute(noteInput("kept", "value"), ctxFor(sessionId));

    const end = (inst.hooks as Record<string, (p: unknown) => unknown>)[HOOKS.SESSION_END];
    expect(typeof end).toBe("function");
    await end!({ sessionId });

    // The sidecar is untouched by the reclaim...
    const raw = JSON.parse(await readFile(notesStorePath(sessionId), "utf8")) as {
      entries: Array<[string, string]>;
    };
    expect(raw.entries).toContainEqual(["kept", "value"]);
    // ...and a fresh open (the resume path) reads it back.
    const store = await NotesStore.open(sessionId);
    expect(store.get("kept")).toBe("value");
  });

  it("a corrupt snapshot starts empty and the next note repairs the file", async () => {
    const sessionId = "s-corrupt";
    mkdirSync(notesStoreDir(), { recursive: true });
    writeFileSync(notesStorePath(sessionId), "{ not json at all", "utf8");
    const store = await NotesStore.open(sessionId);
    expect(store.count()).toBe(0);
    expect(store.get("anything")).toBeUndefined();
    expect(await store.note("healed", "ok")).toBe(null);
    const repaired = await NotesStore.open(sessionId);
    expect(repaired.get("healed")).toBe("ok");
  });
});

describe("notes-store concurrency", () => {
  it("concurrent notes all land; the document stays valid", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-concurrent");
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => note.execute(noteInput(`k${i}`, `v${i}`), ctx)),
    );
    for (const r of results) expect(r.isOk()).toBe(true);
    const store = await stores.for("s-concurrent");
    expect(store.count()).toBe(8);
    const raw = JSON.parse(await readFile(notesStorePath("s-concurrent"), "utf8")) as {
      entries: Array<[string, string]>;
    };
    expect(raw.entries).toHaveLength(8);
  });

  it("concurrent overwrites of one key settle on a single valid entry", async () => {
    const stores = new NotesStoreRegistry();
    const note = new NoteTool(stores);
    const ctx = ctxFor("s-concurrent-ow");
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) => note.execute(noteInput("same", `v${i}`), ctx)),
    );
    for (const r of results) expect(r.isOk()).toBe(true);
    const store = await stores.for("s-concurrent-ow");
    expect(store.count()).toBe(1);
    const raw = JSON.parse(await readFile(notesStorePath("s-concurrent-ow"), "utf8")) as {
      entries: Array<[string, string]>;
    };
    expect(raw.entries).toHaveLength(1);
    expect(raw.entries[0]![0]).toBe("same");
  });
});

describe("notes-store /notes command", () => {
  async function bootCommand() {
    const inst = createNotesStore({} as never);
    const registry = createCommandRegistry();
    const register = (inst.hooks as Record<string, (p: unknown) => unknown>)[HOOKS.COMMANDS_REGISTER];
    await register!({ registry, agent: {} });
    return registry.get("notes")!;
  }

  it("matches only the notes command forms", async () => {
    const def = await bootCommand();
    expect(def.matches?.("notes")).toBe(true);
    expect(def.matches?.("notes my.key")).toBe(true);
    expect(def.matches?.("note")).toBe(false);
    expect(def.matches?.("notesx")).toBe(false);
  });

  it("lists keys and sizes without arguments", async () => {
    await new NoteTool(new NotesStoreRegistry()).execute(
      noteInput("cmd.key", "hello"),
      ctxFor("s-cmd"),
    );
    const def = await bootCommand();
    const result = await def.handler!({ sessionId: "s-cmd" } as never, "notes");
    expect(result.action).toBe(ACTIONS.DISPLAY);
    expect(result.content).toContain("cmd.key");
    expect(result.content).toContain("5 bytes");
    expect(result.content).not.toContain("hello");
  });

  it("shows one value on /notes <key>, errors on a miss", async () => {
    await new NoteTool(new NotesStoreRegistry()).execute(
      noteInput("show.me", "the-value"),
      ctxFor("s-cmd2"),
    );
    const def = await bootCommand();
    const hit = await def.handler!({ sessionId: "s-cmd2" } as never, "notes show.me");
    expect(hit.action).toBe(ACTIONS.DISPLAY);
    expect(hit.content).toBe("the-value");
    const miss = await def.handler!({ sessionId: "s-cmd2" } as never, "notes absent");
    expect(miss.action).toBe(ACTIONS.ERROR);
    expect(miss.error).toContain("absent");
  });

  it("empty store lists as empty; no session is an error", async () => {
    const def = await bootCommand();
    const empty = await def.handler!({ sessionId: "s-cmd-empty" } as never, "notes");
    expect(empty.action).toBe(ACTIONS.DISPLAY);
    expect(empty.content).toContain("empty");
    const noSession = await def.handler!({} as never, "notes");
    expect(noSession.action).toBe(ACTIONS.ERROR);
  });
});

describe("notes-store extension wiring", () => {
  it("TOOLS_REGISTER declares exactly the three tools", async () => {
    const inst = createNotesStore({} as never);
    const registry = new ToolRegistry();
    const register = (inst.hooks as Record<string, (r: ToolRegistry) => Promise<void>>)[
      HOOKS.TOOLS_REGISTER
    ];
    await register!(registry);
    expect([...registry.tools.keys()].sort()).toEqual(["note", "notes", "recall"]);
    // note() is the only writer; recall/notes are read-only.
    expect(registry.tools.get("note")!.metadata.sideEffects).toBe(true);
    expect(registry.tools.get("recall")!.metadata.sideEffects).toBe(false);
    expect(registry.tools.get("notes")!.metadata.sideEffects).toBe(false);
    for (const tool of registry.tools.values()) {
      expect(tool.toToolDef()).not.toBeNull();
    }
  });
});
