// searchFiles handler tests (quick-open): the query is path TEXT and never
// reaches the filesystem, so every reply path must be root-relative with
// the configured roots the only absolute spellings that ride back. Caps
// (results / scanned / depth) each attest truncated; a fully-covered walk
// omits the flag. Fixtures: multi-root + outside dir + deny hits +
// cap-shaped dirs.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { MAX_IGNORE_FILE_BYTES } from "@utils/file-search.ts";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { MAX_SEARCH_QUERY_CHARS } from "@extensions/websocket/constants.ts";
import {
  C2S,
  S2C,
  MAX_SEARCH_FILES_RESULTS,
  MAX_SEARCH_FILES_SCANNED,
  MAX_SEARCH_FILES_DEPTH,
  type SearchFilesResultWire,
} from "@extensions/websocket/protocol.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import { createWsMockWs } from "../mocks/websocket.ts";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-search-"));
const ROOT_A = join(TMP, "roots", "rootA");
const ROOT_B = join(TMP, "roots", "rootB");
const OUTSIDE = join(TMP, "outside");
const ROOT_PAD = join(TMP, "roots", "padroot"); // scanned-cap fixture (its own core)
const ROOT_DEEP = join(TMP, "roots", "deeproot"); // depth-cap fixture (its own core)
const ROOT_NOISE = join(TMP, "roots", "noiseroot"); // ignore-layer fixture (its own core)
const ROOT_NM_ONLY = join(TMP, "roots", "nmonlyroot"); // its ONLY ignore-matching dir is node_modules

// The ignore file rides the RESOLVED config dir (resolveConfigDir's env hop).
// tests/setup.ts pins HOTDOG_CONFIG_DIR to the bundled example for hermetic
// resolution; this suite redirects it at a scratch config dir it owns (never
// /etc/hotdog) and restores it on teardown.
const CFG = mkdtempSync(join(TMP_PARENT, "hotdog-search-cfg-"));
const IGNORE_FILE = join(CFG, "hotdog.ignore");
const savedConfigDir = process.env.HOTDOG_CONFIG_DIR;
process.env.HOTDOG_CONFIG_DIR = CFG;

beforeAll(() => {
  mkdirSync(join(ROOT_A, "sub"), { recursive: true });
  mkdirSync(join(ROOT_B, "manymatch"), { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });

  writeFileSync(join(ROOT_A, "Alpha.TXT"), "a\n"); // case-insensitivity rides the name itself
  writeFileSync(join(ROOT_A, "gamma-one.txt"), "g\n");
  writeFileSync(join(ROOT_A, "sub", "gamma-two.log"), "g\n");
  writeFileSync(join(ROOT_B, "gamma-three.md"), "g\n");
  writeFileSync(join(ROOT_B, "zeta-top1.txt"), "z\n");

  mkdirSync(join(ROOT_A, ".ssh"), { recursive: true });
  writeFileSync(join(ROOT_A, ".ssh", "id_searchable"), "SENTINEL-SSHKEY\n");
  writeFileSync(join(ROOT_A, ".envkeys"), "SENTINEL-ENVKEYS\n");
  mkdirSync(join(ROOT_A, ".git"), { recursive: true });
  writeFileSync(join(ROOT_A, ".git", "config-searchable"), "SENTINEL-GIT\n");

  // Path-shaped query fixtures (mirroring the repo's own layout): the
  // decoys pin segment tiering/ordering (a top-level index2.ts, a shallower
  // tests/index.ts) and a..b.txt keeps the ".." sweep non-vacuous.
  writeFileSync(join(ROOT_A, "index2.ts"), "decoy\n");
  mkdirSync(join(ROOT_A, "tests", "dom-helper"), { recursive: true });
  writeFileSync(join(ROOT_A, "tests", "dom-helper", "index.ts"), "index\n");
  writeFileSync(join(ROOT_A, "tests", "index.ts"), "index\n");
  writeFileSync(join(ROOT_A, "a..b.txt"), "dots\n");

  writeFileSync(join(OUTSIDE, "out-secret.txt"), "SENTINEL-OUTSIDE\n");
  symlinkSync(OUTSIDE, join(ROOT_A, "notes-link")); // link to a DIR: a leaf name here, never descended
  symlinkSync(join(OUTSIDE, "out-secret.txt"), join(ROOT_A, "escape-link.txt"));

  // Result cap: MAX+5 zeta files past the two root-level ones in rootB.
  for (let i = 0; i < MAX_SEARCH_FILES_RESULTS + 5; i++) {
    writeFileSync(join(ROOT_B, "manymatch", `zeta${String(i).padStart(3, "0")}.txt`), "z\n");
  }

  // Scanned cap: the cap+5 pads sort BEFORE the needle, so the walk dies
  // before it, and rootB is never reached (break-out is global).
  mkdirSync(ROOT_PAD, { recursive: true });
  for (let i = 0; i < MAX_SEARCH_FILES_SCANNED + 5; i++) {
    writeFileSync(join(ROOT_PAD, `pad${String(i).padStart(6, "0")}.txt`), "p\n");
  }
  writeFileSync(join(ROOT_PAD, "pinneedle.txt"), "p\n");

  // Depth cap: leaf8 sits exactly at MAX_SEARCH_FILES_DEPTH (visible); the
  // a-chain then buries leaf9 one level past the refusal.
  let deep = ROOT_DEEP;
  for (let d = 1; d <= MAX_SEARCH_FILES_DEPTH; d++) {
    deep = join(deep, `a${d}`);
    mkdirSync(deep, { recursive: true });
  }
  writeFileSync(join(deep, "leaf8.txt"), "d\n");
  mkdirSync(join(deep, "a9"), { recursive: true });
  writeFileSync(join(deep, "a9", "leaf9.txt"), "SENTINEL-DEEP\n");

  // Ignore layer: node_modules/ and vendor/ (both default-ignored) sit next
  // to a plain src/ and a "needle" dir no default pattern covers. The .ssh
  // dir INSIDE node_modules pins that lifting is UX, not security: deny still
  // bites in a lifted dir.
  mkdirSync(join(ROOT_NOISE, "node_modules", "react"), { recursive: true });
  writeFileSync(join(ROOT_NOISE, "node_modules", "react", "ping.js"), "n\n");
  mkdirSync(join(ROOT_NOISE, "node_modules", ".ssh"), { recursive: true });
  writeFileSync(join(ROOT_NOISE, "node_modules", ".ssh", "id_noise"), "SENTINEL-NOISE-SSH\n");
  mkdirSync(join(ROOT_NOISE, "vendor", "acme"), { recursive: true });
  writeFileSync(join(ROOT_NOISE, "vendor", "acme", "libnoise.js"), "v\n");
  mkdirSync(join(ROOT_NOISE, "src"), { recursive: true });
  writeFileSync(join(ROOT_NOISE, "src", "appnoise.ts"), "s\n");
  mkdirSync(join(ROOT_NOISE, "needle"), { recursive: true });
  writeFileSync(join(ROOT_NOISE, "needle", "dossier.txt"), "h\n");

  // The fully-lifted attestation fixture: node_modules is the ONLY dir the
  // defaults match, so a query that lifts it sees a walk with nothing skipped.
  mkdirSync(join(ROOT_NM_ONLY, "node_modules", "zip"), { recursive: true });
  writeFileSync(join(ROOT_NM_ONLY, "node_modules", "zip", "zapnm.js"), "z\n");
  writeFileSync(join(ROOT_NM_ONLY, "plain.txt"), "p\n");
});

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.HOTDOG_CONFIG_DIR;
  else process.env.HOTDOG_CONFIG_DIR = savedConfigDir;
  rmSync(TMP, { recursive: true, force: true });
});

const coreAB = { resolved: { workspaceRoots: [ROOT_A, ROOT_B] } } as unknown as CoreContext;
const corePad = { resolved: { workspaceRoots: [ROOT_PAD] } } as unknown as CoreContext;
const coreDeep = { resolved: { workspaceRoots: [ROOT_DEEP] } } as unknown as CoreContext;
const coreNoise = { resolved: { workspaceRoots: [ROOT_NOISE] } } as unknown as CoreContext;
const coreNmOnly = { resolved: { workspaceRoots: [ROOT_NM_ONLY] } } as unknown as CoreContext;

const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;

/** Route one C2S against a chosen core and return the raw reply strings. */
async function send(
  msg: Record<string, unknown>,
  core: CoreContext = coreAB,
): Promise<string[]> {
  const ws = createWsMockWs();
  await routeMessage(ws, msg as never, {} as never, undefined, bridgeStub, core);
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  return ws.messages;
}

async function search(query: unknown, core: CoreContext = coreAB, requestId = 1): Promise<SearchFilesResultWire> {
  const replies = await send({ type: C2S.SEARCH_FILES, query, requestId }, core);
  expect(replies).toHaveLength(1);
  return JSON.parse(replies[0]!) as SearchFilesResultWire;
}

// ── Matching semantics ───────────────────────────────────────────────────────

describe("searchFiles matching", () => {
  it("case-insensitive substring over the NAME (the file itself is spelled Alpha.TXT)", async () => {
    for (const q of ["alpha", "ALPHA", "lPhA"]) {
      const r = await search(q);
      expect(r.error).toBeUndefined();
      expect(r.matches).toEqual([{ root: ROOT_A, path: "Alpha.TXT" }]);
      expect("truncated" in r).toBe(false); // covered walk: honest all-clear
    }
  });

  it("roots coverage: one query spans every configured root, per-root relative paths", async () => {
    // A typed query's walk spends its budget on what the word names: the file
    // whose own name starts with it leads rootA, and rootA's whole tree still
    // precedes rootB's.
    const r = await search("gamma");
    expect(r.matches).toEqual([
      { root: ROOT_A, path: "gamma-one.txt" },
      { root: ROOT_A, path: join("sub", "gamma-two.log") },
      { root: ROOT_B, path: "gamma-three.md" },
    ]);
  });

  it("denylisted entries never match (.ssh/.git dirs never descended, .env* omitted)", async () => {
    const hits = await search("id_searchable");
    expect(hits.matches).toEqual([]);
    expect(hits.error).toBeUndefined();
    const env = await search("envkeys");
    expect(env.matches).toEqual([]);
    const git = await search("config-searchable");
    expect(git.matches).toEqual([]);
    const raw = JSON.stringify([hits, env, git]);
    expect(raw).not.toContain("SENTINEL-SSHKEY");
    expect(raw).not.toContain("SENTINEL-ENVKEYS");
    expect(raw).not.toContain("SENTINEL-GIT");
  });

  it("symlinks match as LEAF NAMES and are never followed: no escape target is walked, no absolute outside spelling rides back", async () => {
    const r = await search("notes-link");
    expect(r.matches).toEqual([{ root: ROOT_A, path: "notes-link" }]);
    const raw = JSON.stringify(r);
    expect(raw).not.toContain(OUTSIDE);
    expect(raw).not.toContain("SENTINEL-OUTSIDE");
  });

  // ── Path-shaped queries ─────────────────────────────────────────────────

  it("@dom-helper/: one segment after dropping the empty tail lists every file under any dom-helper dir", async () => {
    const r = await search("dom-helper/");
    expect(r.matches).toEqual([{ root: ROOT_A, path: join("tests", "dom-helper", "index.ts") }]);
    expect("truncated" in r).toBe(false);
  });

  it("@tests/ind: ordered segments match across skipped middle dirs (dom-helper skipped, index.ts hit)", async () => {
    const r = await search("tests/ind");
    // "ind" is the word still being typed, so the file it names as its own
    // prefix leads; the top-level index2.ts decoy has no "tests" segment and
    // stays out.
    expect(r.matches).toEqual([
      { root: ROOT_A, path: join("tests", "index.ts") },
      { root: ROOT_A, path: join("tests", "dom-helper", "index.ts") },
    ]);
  });

  it("segment ORDER is enforced: the reversed query matches nothing on that fixture", async () => {
    const r = await search("ind/tests");
    expect(r.matches).toEqual([]);
  });

  it("empty segments are dropped: 'tests//ind' behaves like 'tests/ind'", async () => {
    const slashes = await search("tests//ind");
    expect(slashes.matches).toEqual([
      { root: ROOT_A, path: join("tests", "index.ts") },
      { root: ROOT_A, path: join("tests", "dom-helper", "index.ts") },
    ]);
  });

  it("per-segment case-insensitivity: 'TESTS/InD' matches like 'tests/ind'", async () => {
    const r = await search("TESTS/InD");
    expect(r.matches).toEqual([
      { root: ROOT_A, path: join("tests", "index.ts") },
      { root: ROOT_A, path: join("tests", "dom-helper", "index.ts") },
    ]);
  });

  it("a query segment '..' is matched as plain substring DATA: a file literally named a..b.txt rides back root-relative, no traversal", async () => {
    const r = await search("..");
    expect(r.matches).toEqual([{ root: ROOT_A, path: "a..b.txt" }]);
    const raw = JSON.stringify(r);
    expect(raw).not.toContain("SENTINEL");
    expect(raw).not.toContain(OUTSIDE);
    for (const m of r.matches!) {
      expect(m.root).toBe(ROOT_A);
      expect(m.path.startsWith("/")).toBe(false);
      expect(m.path.split(/[/\\]/)).not.toContain(".."); // the dots live INSIDE one name, never a hop
    }
  });

  it("a query that SPELS a path or a glob matches nothing -- and cannot aim the walk: every reply path stays root-relative", async () => {
    for (const q of ["../outside/out-secret", "/etc/passwd", OUTSIDE, "a/b", "*.txt", "gamma*", "tests/../index.ts"]) {
      const r = await search(q);
      expect(r.matches).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("SENTINEL");
    }
    // Positive control on REAL matches: roots are the configured spellings,
    // paths relative.
    const r = await search("gamma");
    for (const m of r.matches!) {
      expect([ROOT_A, ROOT_B]).toContain(m.root);
      expect(m.path.startsWith("/")).toBe(false);
      expect(m.path.split(/[/\\]/)).not.toContain("..");
    }
  });

  it("empty/whitespace/non-string queries refuse honestly with no matches field", async () => {
    for (const q of ["", "   ", 42, null]) {
      const r = await search(q);
      expect(typeof r.error).toBe("string");
      expect("matches" in r).toBe(false);
      expect("truncated" in r).toBe(false);
    }
  });
});

// ── Caps and their attestations ──────────────────────────────────────────────

describe("searchFiles caps", () => {
  it(`results cap (${MAX_SEARCH_FILES_RESULTS}): the head of the walk ships, truncated attests`, async () => {
    const r = await search("zeta");
    expect(r.matches).toHaveLength(MAX_SEARCH_FILES_RESULTS);
    expect(r.truncated).toBe(true);
    // The cap cuts the TAIL, not a slice of it: the head is the root's own
    // zeta-named file (the word names it as its own prefix), then the
    // manymatch/ dir's alphabetically-first zetas.
    expect(r.matches![0]).toEqual({ root: ROOT_B, path: "zeta-top1.txt" });
    expect(r.matches![1]).toEqual({ root: ROOT_B, path: join("manymatch", "zeta000.txt") });
    expect(r.matches![199]).toEqual({ root: ROOT_B, path: join("manymatch", "zeta198.txt") });
  });

  it(`the grown match set still binds the results cap: a DIR-name segment query caps at ${MAX_SEARCH_FILES_RESULTS}`, async () => {
    // Pre-path-matching "manymatch" matched ZERO files (no file is named
    // that); now the dir segment drags all 205 zetas into the match set.
    const dir = await search("manymatch");
    expect(dir.matches).toHaveLength(MAX_SEARCH_FILES_RESULTS);
    expect(dir.truncated).toBe(true);
    expect(dir.matches![0]).toEqual({ root: ROOT_B, path: join("manymatch", "zeta000.txt") });
    const multi = await search("manymatch/zeta");
    expect(multi.matches).toHaveLength(MAX_SEARCH_FILES_RESULTS);
    expect(multi.truncated).toBe(true);
  });

  it(`scanned cap (${MAX_SEARCH_FILES_SCANNED}): the walk dies mid-dir and never reaches the later root`, async () => {
    const r = await search("pinneedle", corePad);
    // The pads sort before the needle: the scan cap trips first, the needle
    // is never reached, and the reply says so instead of lying "no match".
    expect(r.matches).toEqual([]);
    expect(r.truncated).toBe(true);
  });

  it(`depth cap (${MAX_SEARCH_FILES_DEPTH}): files at the limit answer; deeper dirs attest truncated`, async () => {
    const visible = await search("leaf8", coreDeep);
    expect(visible.matches).toHaveLength(1);
    expect(visible.matches![0]!.path.split(/[/\\]/)).toHaveLength(MAX_SEARCH_FILES_DEPTH + 1); // a1..a8 + the file
    // truncated rides here too: the refused a9 descent is coverage loss the
    // client must see even though THIS needle answered.
    expect(visible.truncated).toBe(true);

    const buried = await search("leaf9", coreDeep);
    expect(buried.matches).toEqual([]);
    expect(buried.truncated).toBe(true);
    expect(JSON.stringify(buried)).not.toContain("SENTINEL-DEEP");

    // Path-shaped query over the same fixture: the multi-segment walk
    // matches "a1/leaf8" exactly as the single segment does, and the
    // refused a9 descent still attests truncated.
    const shaped = await search("a1/leaf8", coreDeep);
    expect(shaped.matches).toHaveLength(1);
    expect(shaped.truncated).toBe(true);
    expect(JSON.stringify(shaped)).not.toContain("SENTINEL-DEEP");
  });
});

// ── Ignore layer (noise dirs, lift, hotdog.ignore) ──────────────────────────

/** Write hotdog.ignore in the scratch config dir, or remove it. */
function writeIgnore(content: string | null): void {
  if (content === null) {
    rmSync(IGNORE_FILE, { recursive: true, force: true }); // file or dir: gone
    return;
  }
  writeFileSync(IGNORE_FILE, content);
}

describe("searchFiles ignore layer", () => {
  afterEach(() => writeIgnore(null));

  it("default noise dirs are hidden and the skip is attested, not a coverage loss", async () => {
    // "ping" only lives under node_modules; "libnoise" only under vendor/
    // (neither query names the ignored dir in either substring direction).
    const nm = await search("ping", coreNoise);
    expect(nm.matches).toEqual([]);
    expect(nm.ignored).toBe(true);
    expect("truncated" in nm).toBe(false); // DELIBERATE exclusion, never coverage loss
    const vendor = await search("libnoise", coreNoise);
    expect(vendor.matches).toEqual([]);
    expect(vendor.ignored).toBe(true);
    // src/ still answers, and the hint stands: the walk skipped the noise
    // dirs for this query.
    const src = await search("appnoise", coreNoise);
    expect(src.matches).toEqual([{ root: ROOT_NOISE, path: join("src", "appnoise.ts") }]);
    expect(src.ignored).toBe(true);
  });

  it("the query lifts a noise dir in either substring direction; its files then match normally", async () => {
    for (const q of ["node_mod", "node_modules", "node_modules/react"]) {
      const r = await search(q, coreNoise);
      expect(r.matches).toEqual([
        { root: ROOT_NOISE, path: join("node_modules", "react", "ping.js") },
      ]);
      expect("truncated" in r).toBe(false);
    }
    // Lifted descent matches by the normal segment-subsequence semantics.
    const shaped = await search("node_mod/ping", coreNoise);
    expect(shaped.matches).toEqual([
      { root: ROOT_NOISE, path: join("node_modules", "react", "ping.js") },
    ]);
  });

  it("plain 'react' does NOT lift node_modules: the segment names a dir INSIDE the ignored dir, not the ignored dir itself", async () => {
    const r = await search("react", coreNoise);
    expect(r.matches).toEqual([]);
    expect(r.ignored).toBe(true);
  });

  it("deny still bites inside a lifted dir: lifting is UX, not security", async () => {
    const r = await search("node_mod", coreNoise);
    expect(JSON.stringify(r)).not.toContain("SENTINEL-NOISE-SSH");
    expect(JSON.stringify(r)).not.toContain("id_noise");
    const direct = await search("node_mod/id_noise", coreNoise);
    expect(direct.matches).toEqual([]);
  });

  it("a skipped-only walk keeps truncated ABSENT and sets ignored; a fully-lifted query does NOT set ignored falsely", async () => {
    const hidden = await search("nothingmatcheshere", coreNoise);
    expect(hidden.matches).toEqual([]);
    expect("truncated" in hidden).toBe(false);
    expect(hidden.ignored).toBe(true);

    // ROOT_NM_ONLY's only ignore-matching dir is node_modules -- a query that
    // lifts it skips nothing, so no hint: the flag tracks ACTUAL skips.
    const lifted = await search("node_mod", coreNmOnly);
    expect(lifted.matches).toEqual([
      { root: ROOT_NM_ONLY, path: join("node_modules", "zip", "zapnm.js") },
    ]);
    expect("ignored" in lifted).toBe(false);
    expect("truncated" in lifted).toBe(false);
  });

  it("ignored subtrees do not count toward the scanned cap: the walk survives past a huge node_modules", async () => {
    // ROOT_NOISE gains a node_modules/fat with cap+5 files: without the
    // ignore skip the scan cap trips before src/ is reached (ROOT_NOISE's
    // queue order puts node_modules first: dirs sort ahead, "node_modules" <
    // "src"); with the skip costing no scanned tally, the real file answers.
    const fat = join(ROOT_NOISE, "node_modules", "fat");
    mkdirSync(fat, { recursive: true });
    try {
      for (let i = 0; i < MAX_SEARCH_FILES_SCANNED + 5; i++) {
        writeFileSync(join(fat, `pad${i}.txt`), "p\n");
      }
      const r = await search("appnoise", coreNoise);
      expect(r.matches).toEqual([{ root: ROOT_NOISE, path: join("src", "appnoise.ts") }]);
      expect("truncated" in r).toBe(false);
      expect(r.ignored).toBe(true);
    } finally {
      rmSync(fat, { recursive: true, force: true });
    }
  }, 60_000);

  it("hotdog.ignore in the config dir adds a pattern beyond the defaults", async () => {
    writeIgnore("needle/\n");
    const hidden = await search("dossier", coreNoise);
    expect(hidden.matches).toEqual([]);
    expect(hidden.ignored).toBe(true);
    const named = await search("needle/dossier", coreNoise);
    expect(named.matches).toEqual([
      { root: ROOT_NOISE, path: join("needle", "dossier.txt") },
    ]);
  });

  it("a file NEGATION re-includes a default-ignored dir (merge order: defaults first, file rules win)", async () => {
    writeIgnore("!node_modules/\n");
    const r = await search("zapnm", coreNmOnly); // does NOT name node_modules -- pure re-include
    expect(r.matches).toEqual([
      { root: ROOT_NM_ONLY, path: join("node_modules", "zip", "zapnm.js") },
    ]);
    expect("ignored" in r).toBe(false);
  });

  it("the file is READ PER REQUEST: an edit lands on the next search, no restart", async () => {
    writeIgnore("needle/\n");
    const before = await search("dossier", coreNoise);
    expect(before.matches).toEqual([]);
    expect(before.ignored).toBe(true);
    writeIgnore("!needle/\nsrc/\n"); // last match wins: needle re-included, src newly hidden
    const after = await search("dossier", coreNoise);
    expect(after.matches).toEqual([
      { root: ROOT_NOISE, path: join("needle", "dossier.txt") },
    ]);
    const srcHidden = await search("appnoise", coreNoise);
    expect(srcHidden.matches).toEqual([]);
    expect(srcHidden.ignored).toBe(true);
  });

  it("a missing file means defaults only; an unreadable one behaves the same and never crashes", async () => {
    writeIgnore(null);
    const r = await search("appnoise", coreNoise);
    expect(r.matches).toEqual([{ root: ROOT_NOISE, path: join("src", "appnoise.ts") }]);
    // Unreadable: a DIRECTORY named hotdog.ignore (EISDIR on read).
    writeIgnore(null);
    mkdirSync(IGNORE_FILE);
    try {
      const e = await search("appnoise", coreNoise);
      expect(e.matches).toEqual([{ root: ROOT_NOISE, path: join("src", "appnoise.ts") }]); // defaults still in force
    } finally {
      rmSync(IGNORE_FILE, { recursive: true, force: true });
    }
  });
});

// ── Correlation and routing ──────────────────────────────────────────────────

describe("searchFiles correlation", () => {
  it("requestId echoes; a non-number id drops out of the frame entirely", async () => {
    const r = await search("alpha", coreAB, 42);
    expect(r.type).toBe(S2C.SEARCH_FILES_RESULT);
    expect(r.requestId).toBe(42);
    const replies = await send({ type: C2S.SEARCH_FILES, query: "alpha", requestId: "nope" });
    expect(JSON.parse(replies[0]!).requestId).toBeUndefined();
  });

  it("replies go to the requesting socket only", async () => {
    const asker = createWsMockWs();
    const bystander = createWsMockWs();
    await routeMessage(asker, { type: C2S.SEARCH_FILES, query: "alpha", requestId: 7 } as never, {} as never, undefined, bridgeStub, coreAB);
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
    expect(asker.messages).toHaveLength(1);
    expect(bystander.messages).toHaveLength(0);
  });

  it("the pre-auth gate treats the new type exactly like the existing ones", async () => {
    // message-routing's gate fires BEFORE the dispatch table: with auth
    // middleware and no token, the frame never reaches the handler.
    const ws = createWsMockWs();
    const gate = { validateToken: () => false } as never;
    await routeMessage(ws, { type: C2S.SEARCH_FILES, query: "alpha", requestId: 1 } as never, {} as never, gate, bridgeStub, coreAB);
    expect(ws.messages).toHaveLength(1);
    expect(JSON.parse(ws.messages[0]!)).toEqual({
      type: S2C.AUTH_ERROR,
      code: "auth_required",
      message: "Authentication required",
    });
  });
});

// ── Nested .gitignore (subtree semantics inside the walked tree) ────────────

const ROOT_NEST = join(TMP, "roots", "nestroot");
const ROOT_GN = join(TMP, "roots", "gnroot"); // every skip here is nested-only
const coreNest = { resolved: { workspaceRoots: [ROOT_NEST] } } as unknown as CoreContext;
const coreGn = { resolved: { workspaceRoots: [ROOT_GN] } } as unknown as CoreContext;

describe("searchFiles nested .gitignore", () => {

  beforeAll(() => {
    // ROOT_NEST: the root file gates the tree; pkg/.gitignore owns only its
    // subtree; sub re-includes one name the root file excluded; logs is
    // ignored whole (its own re-include is never read); pkg/locked hides a
    // .ssh sentinel behind a nested rule; node_modules pins the defaults.
    mkdirSync(ROOT_NEST, { recursive: true });
    writeFileSync(join(ROOT_NEST, ".gitignore"), "dist/\n*.log\nlogs/\n");
    writeFileSync(join(ROOT_NEST, "keep-top.log"), "x\n");
    mkdirSync(join(ROOT_NEST, "generated"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "generated", "top-gen.js"), "x\n");
    mkdirSync(join(ROOT_NEST, "dist"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "dist", "deep-one.txt"), "x\n");
    mkdirSync(join(ROOT_NEST, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "node_modules", "pkg", "mod-ns.js"), "x\n");
    mkdirSync(join(ROOT_NEST, "tmp"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "tmp", "top-me.txt"), "x\n");

    mkdirSync(join(ROOT_NEST, "pkg"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", ".gitignore"), "tmp\n/generated\nlocked\n");
    mkdirSync(join(ROOT_NEST, "pkg", "tmp"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", "tmp", "hid-me.txt"), "x\n");
    mkdirSync(join(ROOT_NEST, "pkg", "generated"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", "generated", "buried-x.js"), "x\n");
    mkdirSync(join(ROOT_NEST, "pkg", "deep", "generated"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", "deep", "generated", "deep-inside.js"), "x\n");
    mkdirSync(join(ROOT_NEST, "pkg", "dist"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", "dist", "deep-two.txt"), "x\n");
    writeFileSync(join(ROOT_NEST, "pkg", "dist", ".gitignore"), "*.txt\n"); // lives only under a lifted descent
    mkdirSync(join(ROOT_NEST, "pkg", "locked", ".ssh"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "pkg", "locked", ".ssh", "id_locked"), "SENTINEL-NESTED-SSH\n");
    writeFileSync(join(ROOT_NEST, "pkg", "locked", "note-locked.md"), "x\n");

    mkdirSync(join(ROOT_NEST, "sub"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "sub", ".gitignore"), "!keep.log\n");
    writeFileSync(join(ROOT_NEST, "sub", "keep.log"), "x\n");
    writeFileSync(join(ROOT_NEST, "sub", "other.log"), "x\n");

    mkdirSync(join(ROOT_NEST, "logs"), { recursive: true });
    writeFileSync(join(ROOT_NEST, "logs", ".gitignore"), "!important.txt\n");
    writeFileSync(join(ROOT_NEST, "logs", "important.txt"), "x\n");

    // ROOT_GN: no default- or root-file-matchable name anywhere, so the
    // `ignored` attestation there can only come from a nested skip. g2's
    // ".gitignore" is a DIRECTORY: unreadable as a file means no layer.
    mkdirSync(ROOT_GN, { recursive: true });
    writeFileSync(join(ROOT_GN, "open.txt"), "x\n");
    mkdirSync(join(ROOT_GN, "pkg"), { recursive: true });
    writeFileSync(join(ROOT_GN, "pkg", ".gitignore"), "*.hush\n");
    writeFileSync(join(ROOT_GN, "pkg", "secret.hush"), "x\n");
    mkdirSync(join(ROOT_GN, "g2", ".gitignore"), { recursive: true });
    writeFileSync(join(ROOT_GN, "g2", "see-me.txt"), "x\n");
  });

  it("the root .gitignore gates the tree: an unanchored dist/ hides a dist at any depth", async () => {
    for (const q of ["deep-one", "deep-two"]) {
      const r = await search(q, coreNest);
      expect(r.matches).toEqual([]);
      expect(r.ignored).toBe(true);
      expect("truncated" in r).toBe(false);
    }
  });

  it("a nested file applies only inside its subtree: \"tmp\" in pkg/.gitignore spares the top-level tmp", async () => {
    const hidden = await search("hid-me", coreNest);
    expect(hidden.matches).toEqual([]);
    expect(hidden.ignored).toBe(true);
    const top = await search("top-me", coreNest);
    expect(top.matches).toEqual([{ root: ROOT_NEST, path: join("tmp", "top-me.txt") }]);
  });

  it("a nested anchored pattern anchors to its OWN directory, not the root", async () => {
    const buried = await search("buried", coreNest); // pkg/generated hidden by "/generated"
    expect(buried.matches).toEqual([]);
    expect(buried.ignored).toBe(true);
    const rootLevel = await search("top-gen", coreNest); // root's own generated/ untouched
    expect(rootLevel.matches).toEqual([{ root: ROOT_NEST, path: join("generated", "top-gen.js") }]);
    const deeper = await search("deep-inside", coreNest); // pkg/deep/generated/ survives (an unanchored rule would not spare it)
    expect(deeper.matches).toEqual([
      { root: ROOT_NEST, path: join("pkg", "deep", "generated", "deep-inside.js") },
    ]);
  });

  it("a deeper file re-includes a name a higher file excluded; the un-negated sibling stays hidden", async () => {
    // The query names the DIR, not the file: keep.log can only survive the
    // root file's *.log through sub/.gitignore's !keep.log (a query naming
    // the file would LIFT it and prove nothing). other.log has no negation
    // and is skipped; the walk's skips attest ignored.
    const r = await search("sub", coreNest);
    expect(r.matches).toEqual([
      { root: ROOT_NEST, path: join("sub", ".gitignore") },
      { root: ROOT_NEST, path: join("sub", "keep.log") },
    ]);
    expect(r.ignored).toBe(true);
  });

  it("no re-include across an ignored directory: logs/.gitignore is never read; only a lift reaches the file", async () => {
    const hidden = await search("important", coreNest);
    expect(hidden.matches).toEqual([]);
    expect(hidden.ignored).toBe(true);
    const lifted = await search("logs/important", coreNest);
    expect(lifted.matches).toEqual([{ root: ROOT_NEST, path: join("logs", "important.txt") }]);
  });

  it("the query lift bypasses nested rules: children of a lifted dir are not ignore-checked", async () => {
    // pkg/dist/.gitignore says *.txt -- a check that ran under the lifted
    // pkg/dist descent would hide deep-two.txt.
    const r = await search("dist/deep-two", coreNest);
    expect(r.matches).toEqual([
      { root: ROOT_NEST, path: join("pkg", "dist", "deep-two.txt") },
    ]);
    // The bare dir query lifts both dist dirs; the nested .gitignore file
    // itself stays a normal searchable leaf.
    const both = await search("dist", coreNest);
    expect(both.matches).toEqual([
      { root: ROOT_NEST, path: join("dist", "deep-one.txt") },
      { root: ROOT_NEST, path: join("pkg", "dist", ".gitignore") },
      { root: ROOT_NEST, path: join("pkg", "dist", "deep-two.txt") },
    ]);
  });

  it("the ignored attestation fires on a nested-only skip; an unreadable nested file is simply no layer", async () => {
    const r = await search("open", coreGn);
    expect(r.matches).toEqual([{ root: ROOT_GN, path: "open.txt" }]);
    expect(r.ignored).toBe(true); // secret.hush: skipped by pkg/.gitignore ALONE
    expect("truncated" in r).toBe(false);
    const lifted = await search("secret", coreGn); // the file exists; only the rule hid it
    expect(lifted.matches).toEqual([{ root: ROOT_GN, path: join("pkg", "secret.hush") }]);
    // g2's ".gitignore" is a directory (EISDIR): no layer, no crash.
    const g2 = await search("see-me", coreGn);
    expect(g2.matches).toEqual([{ root: ROOT_GN, path: join("g2", "see-me.txt") }]);
  });

  it("deny rules still apply inside a nested-lifted subtree", async () => {
    const r = await search("locked", coreNest);
    expect(r.matches).toEqual([
      { root: ROOT_NEST, path: join("pkg", "locked", "note-locked.md") },
    ]);
    const raw = JSON.stringify(r);
    expect(raw).not.toContain("SENTINEL-NESTED-SSH");
    expect(raw).not.toContain("id_locked");
    const direct = await search("locked/id_locked", coreNest);
    expect(direct.matches).toEqual([]);
  });

  it("the nested layer does not disturb the defaults: node_modules stays skipped with no nested file speaking", async () => {
    const r = await search("mod-ns", coreNest);
    expect(r.matches).toEqual([]);
    expect(r.ignored).toBe(true);
    expect("truncated" in r).toBe(false);
  });
});

// ── respectIgnores: the palette's whole-layer opt-out ───────────────────────

describe("searchFiles respectIgnores", () => {
  afterEach(() => writeIgnore(null));

  async function searchWith(
    query: string,
    core: CoreContext,
    respectIgnores: unknown,
  ): Promise<SearchFilesResultWire> {
    const replies = await send({ type: C2S.SEARCH_FILES, query, requestId: 1, respectIgnores }, core);
    expect(replies).toHaveLength(1);
    return JSON.parse(replies[0]!) as SearchFilesResultWire;
  }

  it("false walks the default-ignored dirs and never attests ignored", async () => {
    const nm = await searchWith("ping", coreNoise, false);
    expect(nm.matches).toEqual([
      { root: ROOT_NOISE, path: join("node_modules", "react", "ping.js") },
    ]);
    expect("ignored" in nm).toBe(false); // layer off = nothing was skipped
    expect("truncated" in nm).toBe(false);
    const fat = await searchWith("appnoise", coreNoise, false); // node_modules/vendor crossed, src still answers
    expect(fat.matches).toEqual([{ root: ROOT_NOISE, path: join("src", "appnoise.ts") }]);
    expect("ignored" in fat).toBe(false);
  });

  it("false silences the sidecar AND the nested .gitignore files (they are not read at all)", async () => {
    writeIgnore("needle/\n");
    const sidecar = await searchWith("dossier", coreNoise, false);
    expect(sidecar.matches).toEqual([
      { root: ROOT_NOISE, path: join("needle", "dossier.txt") },
    ]);
    expect("ignored" in sidecar).toBe(false);
    // Files hidden by the root file and by nested rules all answer.
    for (const [q, p] of [
      ["deep-two", join("pkg", "dist", "deep-two.txt")],
      ["hid-me", join("pkg", "tmp", "hid-me.txt")],
      ["important", join("logs", "important.txt")], // a skipped whole dir: its own file is never read
      ["other", join("sub", "other.log")],
    ] as const) {
      const r = await searchWith(q, coreNest, false);
      expect(r.matches).toEqual([{ root: ROOT_NEST, path: p }]);
      expect("ignored" in r).toBe(false);
    }
  });

  it("deny is NOT the toggle: denied entries stay hidden and never descended with the layer off", async () => {
    const inside = await searchWith("id_noise", coreNoise, false);
    expect(inside.matches).toEqual([]);
    expect(JSON.stringify(inside)).not.toContain("SENTINEL-NOISE-SSH");
    const nestedLocked = await searchWith("locked/id_locked", coreNest, false);
    expect(nestedLocked.matches).toEqual([]);
    expect(JSON.stringify(nestedLocked)).not.toContain("SENTINEL-NESTED-SSH");
    // The ignored dir itself is now entered without any lift -- and still deny-filtered inside.
    const locked = await searchWith("locked", coreNest, false);
    expect(locked.matches).toEqual([
      { root: ROOT_NEST, path: join("pkg", "locked", "note-locked.md") },
    ]);
    expect(JSON.stringify(locked)).not.toContain("SENTINEL-NESTED-SSH");
  });

  it("only boolean false opts out: true, absent, and non-booleans keep today's walk", async () => {
    for (const v of [true, "false", 0, null]) {
      const r = await searchWith("ping", coreNoise, v);
      expect(r.matches).toEqual([]);
      expect(r.ignored).toBe(true);
    }
    const legacy = await search("ping", coreNoise); // the old helper sends no field at all
    expect(legacy.matches).toEqual([]);
    expect(legacy.ignored).toBe(true);
  });
});

// ── Oversized ignore files (H1 read caps) ──────────────────────────────────

describe("searchFiles oversized ignore files", () => {
  afterEach(() => writeIgnore(null));
  const padTo = (content: string, targetBytes: number): string =>
    content + "z".repeat(targetBytes - content.length - 1) + "\n";
  const ROOT_OVS = join(TMP, "roots", "ovsroot");
  const coreOvs = { resolved: { workspaceRoots: [ROOT_OVS] } } as unknown as CoreContext;

  beforeAll(() => {
    mkdirSync(join(ROOT_OVS, "sub"), { recursive: true });
    writeFileSync(join(ROOT_OVS, "sub", ".gitignore"), padTo("*.hush\n", MAX_IGNORE_FILE_BYTES + 1));
    writeFileSync(join(ROOT_OVS, "sub", "quiet-ovs.hush"), "x\n");
  });

  it("an oversized nested .gitignore yields no layer end-to-end", async () => {
    const r = await search("quiet-ovs", coreOvs);
    expect(r.matches).toEqual([{ root: ROOT_OVS, path: join("sub", "quiet-ovs.hush") }]);
    expect("ignored" in r).toBe(false); // the unread file skipped nothing
  });

  it("an oversized hotdog.ignore is not read: the sidecar pattern does not bind, defaults do", async () => {
    writeIgnore(padTo("needle/\n", MAX_IGNORE_FILE_BYTES + 1));
    const r = await search("dossier", coreNoise); // sidecar skipped: needle/dossier.txt answers
    expect(r.matches).toEqual([{ root: ROOT_NOISE, path: join("needle", "dossier.txt") }]);
    writeIgnore("needle/\n"); // control: the same rule in-size still hides it
    const hidden = await search("dossier", coreNoise);
    expect(hidden.matches).toEqual([]);
  });
});

// ── Query clamp (MAX_SEARCH_QUERY_CHARS) ────────────────────────────────────

describe("searchFiles query clamp", () => {
  const ROOT_LONG = join(TMP, "roots", "longroot");
  const coreLong = { resolved: { workspaceRoots: [ROOT_LONG] } } as unknown as CoreContext;
  const D1 = "p".repeat(250);
  const D2 = "q".repeat(250);
  const LEAF = "mn".repeat(127); // every "mn"-repeat prefix is a substring of it

  beforeAll(() => {
    mkdirSync(join(ROOT_LONG, D1, D2), { recursive: true });
    writeFileSync(join(ROOT_LONG, D1, D2, LEAF), "L\n");
  });

  it("an oversized query is CLAMPED, not errored: the reply answers on the kept prefix", async () => {
    // Uncut, the 1000-char tail segment matches NO path segment (the leaf
    // name is 254 chars). The clamped query keeps D1/D2 plus the first
    // (MAX_SEARCH_QUERY_CHARS - 502) chars of the tail, which the leaf
    // contains -- so an answer here pins the slice, and the reply equals
    // what the kept prefix alone answers.
    const oversized = `${D1}/${D2}/` + "mn".repeat(500);
    const r = await search(oversized, coreLong);
    expect(r.error).toBeUndefined();
    expect(r.matches).toEqual([{ root: ROOT_LONG, path: join(D1, D2, LEAF) }]);
    expect("truncated" in r).toBe(false);
    const sliced = await search(oversized.slice(0, MAX_SEARCH_QUERY_CHARS), coreLong);
    expect(r.matches).toEqual(sliced.matches);
  });

  it("clamping is a slice, not a wildcard: an in-cap query still has to match", async () => {
    const r = await search(`${D1}/${D2}/zz`, coreLong);
    expect(r.error).toBeUndefined();
    expect(r.matches).toEqual([]);
  });

  it("a frame-sized query answers empty and honest", async () => {
    const r = await search("z".repeat(1024 * 1024), coreLong);
    expect(r.error).toBeUndefined();
    expect(r.matches).toEqual([]);
  });

  it("the empty-query posture is untouched: a long all-whitespace query is still the honest error", async () => {
    const r = await search(" ".repeat(MAX_SEARCH_QUERY_CHARS * 4), coreLong);
    expect(typeof r.error).toBe("string");
    expect("matches" in r).toBe(false);
  });
});
