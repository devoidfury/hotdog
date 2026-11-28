// codemode bridge store family (split from codemode-bridge.test.ts):
// store/load rows through the real store.jsonl and the byte+count quota
// budget. Real bridge, real store, mounted data dir.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  readFile,
} from "node:fs/promises";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  CodemodeBridge,
} from "@experimental/codemode/bridge.ts";
import {
  readStoreState,
  storeFilePath,
} from "@experimental/codemode/journal.ts";
import {
  STORE_KEY_MAX_BYTES,
  STORE_MAX_ENTRIES,
  STORE_TOTAL_MAX_BYTES,
  STORE_VALUE_MAX_BYTES,
} from "@experimental/codemode/options.ts";
import {
  mountCodemodeDataDir,
  freshState,
  makeSeam,
  dataRoot,
} from "../fixtures/codemode-bridge.ts";

mountCodemodeDataDir();

const bridge = new CodemodeBridge();

describe("codemode store/load (B3 §3.5 store row)", () => {
  it("store/load round-trip with read-your-writes; success commits to the store journal; later runs see it", async () => {
    const runA = await bridge.run({
      code: [
        'await store("k", { n: 7 });',
        'const v = await load("k");',
        'const missing = await load("nope");',
        "return JSON.stringify([v.n, missing === null]);",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(runA.error).toBeNull();
    expect(runA.value).toBe("[7,true]");
    const committed = await readStoreState();
    expect(committed.get("k")?.value).toEqual({ n: 7 });
    // The backing file is the journal the header points at.
    expect(storeFilePath()).toBe(join(dataRoot(), "codemode", "store.jsonl"));
    const raw = await readFile(storeFilePath(), "utf8");
    expect(raw).toContain('"ev":"store_set"');
    expect(raw).toContain('"key":"k"');

    const runB = await bridge.run({
      code: 'return JSON.stringify(await load("k"));',
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(runB.value).toBe('{"n":7}');
  });

  it("writes commit on script SUCCESS only: a throwing script's store vanishes", async () => {
    const run = await bridge.run({
      code: 'await store("ghost", 1); throw new Error("nope");',
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(run.ok).toBe(false);
    const state = await readStoreState();
    expect(state.has("ghost")).toBe(false);
    const probe = await bridge.run({
      code: 'return JSON.stringify(await load("ghost"));',
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(probe.value).toBe("null"); // the failed store never happened
  });

  it("the 256 KiB per-value cap rejects the store call with the quota reason", async () => {
    const run = await bridge.run({
      code: [
        `const big = "x".repeat(${STORE_VALUE_MAX_BYTES + 40 * 1024});`,
        'const err = await store("big", big).catch((e) => e.message);',
        "return err;",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(run.error).toBeNull();
    expect(String(run.value)).toContain("per-value cap");
    expect(String(run.value)).toContain(String(STORE_VALUE_MAX_BYTES));
    const state = await readStoreState();
    expect(state.has("big")).toBe(false);
  });

  it(`the ${STORE_TOTAL_MAX_BYTES}-byte total cap bites across writes and names the total`, async () => {
    const run = await bridge.run({
      code: [
        'const chunk = "y".repeat(200000);', // each under the per-value cap
        "const errs = [];",
        "for (let i = 0; i < 6; i++) {",
        "  try { await store('t-' + i, chunk); } catch (e) { errs.push(e.message); }",
        "}",
        "return JSON.stringify(errs);",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(run.error).toBeNull();
    const errs = JSON.parse(String(run.value)) as string[];
    expect(errs).toHaveLength(1); // five fit under 1 MiB, the sixth does not
    expect(errs[0]).toContain("total store");
    expect(errs[0]).toContain(String(STORE_TOTAL_MAX_BYTES));
    const state = await readStoreState();
    expect(state.has("t-4")).toBe(true); // the successful five committed...
    expect(state.has("t-5")).toBe(false); // ...the refused one never exists
  });
});

// The 1 MiB store cap counts EVERYTHING a run commits -- key bytes, not just
// value bytes -- and the entry COUNT is bounded so per-line framing
// (runId/ts) cannot fan store.jsonl out to infinity on tiny values. Each
// test gets its own data dir so the committed baseline is empty.
describe("codemode store quota is a byte+count budget (J3 F4)", () => {
  let isoRoot: string | null = null;
  const savedDir = process.env.HOTDOG_DATA_DIR;
  beforeEach(() => {
    isoRoot = mkdtempSync(join(tmpdir(), "hotdog-store-quota-"));
    process.env.HOTDOG_DATA_DIR = isoRoot;
  });
  afterEach(() => {
    process.env.HOTDOG_DATA_DIR = savedDir;
    if (isoRoot) rmSync(isoRoot, { recursive: true, force: true });
    isoRoot = null;
  });

  it("an over-long key is refused on the key cap (no commit)", async () => {
    const run = await bridge.run({
      code: [
        `const bigKey = "k".repeat(${STORE_KEY_MAX_BYTES} + 500);`,
        'const err = await store(bigKey, { v: 1 }).catch((e) => e.message);',
        "return err;",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 30_000,
    });
    expect(run.error).toBeNull();
    expect(String(run.value)).toContain("key");
    expect(String(run.value)).toContain("cap");
    expect((await readStoreState()).size).toBe(0); // nothing staged, nothing committed
  });

  it("honest store() loop with 500KB keys cannot beat the total (j3-m6)", async () => {
    const run = await bridge.run({
      code: [
        "const errs = [];",
        "for (let i = 0; i < 400; i++) {",
        "  try { await store('k'.repeat(500000) + i, {}); } catch (e) { errs.push(e.message); }",
        "}",
        "return JSON.stringify(errs);",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 60_000,
    });
    expect(run.error).toBeNull();
    const errs = JSON.parse(String(run.value)) as string[];
    expect(errs).toHaveLength(400); // EVERY write refused -- keys are not free storage
    expect(errs[0]).toContain("key");
    const state = await readStoreState();
    expect(state.size).toBe(0);
    // store.jsonl stays tiny (framing on zero committed entries), NOT ~200 MB.
    const raw = await readFile(storeFilePath(), "utf8").catch(() => "");
    expect(raw.length).toBeLessThan(STORE_TOTAL_MAX_BYTES);
  });

  it("a raw store-frame flood with huge keys is refused; no commit, no RAM blowup (j3-m5)", async () => {
    const state = freshState();
    // 200 raw store frames, 1MB keys, tiny values -- bypassing the runner's
    // per-store pre-check. The host set() still refuses every one.
    const outcome = await bridge.run({
      code: [
        "const bigKey = 'z'.repeat(1024 * 1000);",
        "for (let i = 0; i < 200; i++) {",
        "  process.stdout.write(JSON.stringify({ t: 'store', id: 10000 + i, key: bigKey + i, value: 7 }) + '\\n');",
        "}",
        "return 'raw-store-flood';",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 60_000,
      dispatch: makeSeam(state),
    });
    expect(outcome.value).toBe("raw-store-flood");
    expect((await readStoreState()).size).toBe(0); // every frame refused
    const raw = await readFile(storeFilePath(), "utf8").catch(() => "");
    expect(raw.length).toBeLessThan(STORE_TOTAL_MAX_BYTES);
  });

  it("the total counts key bytes: many moderate keys still bite at 1 MiB", async () => {
    // Keys near the 1 KiB cap with tiny values: bytes are mostly key, so a
    // few hundred writes exhaust the total even though the VALUES are ~0.
    const run = await bridge.run({
      code: [
        "const key = 'q'.repeat(900);",
        "const errs = [];",
        "for (let i = 0; i < 1300; i++) {",
        "  try { await store(key + i, 1); } catch (e) { errs.push(e.message); }",
        "}",
        "return JSON.stringify({ ok: 1300 - errs.length, refused: errs.length, first: errs[0] || null });",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 60_000,
    });
    expect(run.error).toBeNull();
    const got = JSON.parse(String(run.value)) as { ok: number; refused: number; first: string | null };
    expect(got.ok).toBeGreaterThan(1000); // ~1075 nine-hundred-byte keys fit in 1 MiB...
    expect(got.ok).toBeLessThan(1200);
    expect(got.refused).toBeGreaterThan(0);
    expect(got.first).toMatch(/total store|entry count/);
    // The committed file stays bounded by total + per-entry framing, NOT 1300 * key.
    const raw = await readFile(storeFilePath(), "utf8").catch(() => "");
    expect(raw.length).toBeLessThan(STORE_TOTAL_MAX_BYTES + 1300 * 200 + 4096 * 4);
  });

  it(`the entry-count cap (${STORE_MAX_ENTRIES}) bites on tiny values before framing fans out`, async () => {
    // 1-byte values, short unique keys: bytes alone would allow ~1M entries;
    // the count cap stops the fan-out.
    const run = await bridge.run({
      code: [
        "const errs = [];",
        "for (let i = 0; i < 6000; i++) {",
        "  try { await store('n' + i, 1); } catch (e) { errs.push(e.message); }",
        "}",
        "return JSON.stringify({ ok: 6000 - errs.length, refused: errs.length, first: errs[0] || null });",
      ].join("\n"),
      toolNames: [],
      timeoutMs: 60_000,
    });
    expect(run.error).toBeNull();
    const got = JSON.parse(String(run.value)) as { ok: number; refused: number; first: string | null };
    expect(got.ok).toBe(STORE_MAX_ENTRIES);
    expect(got.refused).toBe(6000 - STORE_MAX_ENTRIES);
    expect(got.first).toContain("entries");
    const state = await readStoreState();
    expect(state.size).toBe(STORE_MAX_ENTRIES); // exactly the cap committed, no more
  });
});

