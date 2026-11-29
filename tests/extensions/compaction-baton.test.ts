// Direct seam tests for the BatonStore (src/extensions/compaction/baton.ts):
// the file-mirror format, the per-session isolation guard, and the drop
// lifecycle. The end-to-end stash/replay doctrine stays pinned at the hook
// level in compaction-strategy-pass-the-baton.test.ts; these tests pin the
// store's own interface so the rules can be checked without booting the
// extension.

import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { Message } from "@core/context/message.ts";
import { BatonStore, formatBatonPlanMessage } from "@extensions/compaction/baton.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-baton-store-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));

function msg(role: string, content: string): Message {
  return new Message({ role, content });
}

describe("BatonStore.stash", () => {
  it("writes the <session-id>.baton.json mirror and a fresh live entry", async () => {
    const dir = join(TMP, "stash");
    process.env.HOTDOG_SESSIONS_DIR = dir;
    const store = new BatonStore();
    const popped = [msg("user", "do it"), msg("assistant", "done")];

    await store.stash("s1", popped);

    const entry = store.get("s1");
    expect(entry).toBeDefined();
    expect(entry!.popped).toEqual(popped);
    expect(entry!.replayPending).toBe(false);

    const file = JSON.parse(readFileSync(join(dir, "s1.baton.json"), "utf8"));
    expect(file.session_id).toBe("s1");
    expect(typeof file.ts).toBe("string");
    expect(file.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
  });

  it("a crafted session id skips the mirror but keeps the live entry (in-process fallback)", async () => {
    const dir = join(TMP, "unsafe");
    process.env.HOTDOG_SESSIONS_DIR = dir;
    const store = new BatonStore();

    // Same shape a hostile resume payload could carry: join() would place
    // the file OUTSIDE the sessions dir. The id guard must refuse it.
    await store.stash("../escape", [msg("user", "x")]);

    expect(existsSync(join(dir, "../escape.baton.json"))).toBe(false);
    expect(existsSync(join(TMP, "escape.baton.json"))).toBe(false);
    // The live entry stays: replay only needs the map, and the hostile id
    // keys the entry to itself.
    expect(store.get("../escape")).toBeDefined();
  });

  it("a missing session id stashes nothing", async () => {
    const store = new BatonStore();
    await store.stash(null, [msg("user", "x")]);
    expect(store.get(null)).toBeUndefined();
  });
});

describe("BatonStore.mirror", () => {
  it("rewrites the file without disturbing replayPending (shared entry)", async () => {
    const dir = join(TMP, "mirror");
    process.env.HOTDOG_SESSIONS_DIR = dir;
    const store = new BatonStore();
    await store.stash("s1", [msg("user", "old")]);

    const entry = store.get("s1")!;
    entry.replayPending = true; // TURN_END arms the replay on the stored object
    entry.popped = [msg("user", "fresh")];
    await store.mirror("s1", entry.popped);

    expect(store.get("s1")!.replayPending).toBe(true);
    const file = JSON.parse(readFileSync(join(dir, "s1.baton.json"), "utf8"));
    expect(file.messages[0].content).toBe("fresh");
  });
});

describe("BatonStore.drop", () => {
  it("forgets the live entry and unlinks the mirror; repeated drops are quiet", async () => {
    const dir = join(TMP, "drop");
    process.env.HOTDOG_SESSIONS_DIR = dir;
    const store = new BatonStore();
    await store.stash("s1", [msg("user", "x")]);

    await store.drop({ sessionId: "s1" });
    expect(store.get("s1")).toBeUndefined();
    expect(existsSync(join(dir, "s1.baton.json"))).toBe(false);

    // Already gone: nothing throws.
    await store.drop({ sessionId: "s1" });
    await store.drop({});
  });
});

describe("formatBatonPlanMessage", () => {
  it("carries the handoff contract: title, status summary, continuation note", () => {
    const plan = formatBatonPlanMessage("Shipped the parser.");
    expect(plan).toContain("# Baton handoff");
    expect(plan).toContain("## Status");
    expect(plan).toContain("Shipped the parser.");
    expect(plan).toContain("appended below verbatim");
  });
});
