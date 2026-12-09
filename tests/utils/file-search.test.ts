// Seam-level tests for utils/file-search.ts, called directly (no socket):
// matching, deny, the ignore layer (defaults + hotdog.ignore + nested
// .gitignore + lift-by-query), caps, and the truncated/ignored rules.
// Results are files, always -- ancestor dirs are the caller's job.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { Workspace } from "@utils/workspace.ts";
import {
  defaultTopIgnoreLayer,
  searchWorkspace,
  MAX_IGNORE_FILE_BYTES,
  MAX_IGNORE_WALK_COST,
  MAX_IGNORE_WALK_CELLS,
  type FileSearchCaps,
} from "@utils/file-search.ts";
import { compileIgnoreLayer } from "@utils/gitignore.ts";

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-fsearch-"));
const ROOT = join(TMP, "root");
const OUTSIDE = join(TMP, "outside");

// hotdog.ignore rides the RESOLVED config dir (resolveConfigDir's env hop):
// redirect it at a scratch dir this suite owns and restore on teardown.
const CFG = mkdtempSync(join(TMP_PARENT, "hotdog-fsearch-cfg-"));
const IGNORE_FILE = join(CFG, "hotdog.ignore");
const savedConfigDir = process.env.HOTDOG_CONFIG_DIR;
process.env.HOTDOG_CONFIG_DIR = CFG;

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(join(ROOT, "Alpha.TXT"), "a\n");
  writeFileSync(join(ROOT, "top.txt"), "t\n");
  mkdirSync(join(ROOT, "sub"), { recursive: true });
  writeFileSync(join(ROOT, "sub", "gamma-two.log"), "g\n");
  mkdirSync(join(ROOT, "src"), { recursive: true });
  writeFileSync(join(ROOT, "src", "app.ts"), "s\n");

  // Deny fixtures (default deny hides .ssh dirs and .env* files).
  mkdirSync(join(ROOT, ".ssh"), { recursive: true });
  writeFileSync(join(ROOT, ".ssh", "id_seam"), "SENTINEL-SSH\n");
  writeFileSync(join(ROOT, ".envprod"), "SENTINEL-ENV\n");

  // Default-ignored noise: node_modules (with a DENIED dir inside --
  // lifting is UX, not security) and vendor/.
  mkdirSync(join(ROOT, "node_modules", "react"), { recursive: true });
  writeFileSync(join(ROOT, "node_modules", "react", "ping.js"), "n\n");
  mkdirSync(join(ROOT, "node_modules", ".ssh"), { recursive: true });
  writeFileSync(join(ROOT, "node_modules", ".ssh", "id_noise"), "SENTINEL-NOISE\n");
  mkdirSync(join(ROOT, "vendor", "acme"), { recursive: true });
  writeFileSync(join(ROOT, "vendor", "acme", "libnoise.js"), "v\n");

  // Sidecar-only noise: a dir no default pattern covers.
  mkdirSync(join(ROOT, "needle"), { recursive: true });
  writeFileSync(join(ROOT, "needle", "dossier.txt"), "h\n");

  // Nested .gitignore fixtures: the ROOT file gates the tree; pkg's own file
  // owns only its subtree; sub re-includes one name the root file excluded;
  // logs is ignored whole (its own re-include must never be read).
  writeFileSync(join(ROOT, ".gitignore"), "*.log\nlogs/\n");
  writeFileSync(join(ROOT, "keep-top.log"), "x\n"); // root file hides it
  mkdirSync(join(ROOT, "generated"), { recursive: true });
  writeFileSync(join(ROOT, "generated", "top-gen.js"), "x\n");
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  writeFileSync(join(ROOT, "tmp", "top-me.txt"), "x\n");
  mkdirSync(join(ROOT, "logs"), { recursive: true });
  writeFileSync(join(ROOT, "logs", ".gitignore"), "!important.txt\n");
  writeFileSync(join(ROOT, "logs", "important.txt"), "x\n");

  mkdirSync(join(ROOT, "pkg"), { recursive: true });
  writeFileSync(join(ROOT, "pkg", ".gitignore"), "tmp\n/generated\nlocked\n");
  mkdirSync(join(ROOT, "pkg", "tmp"), { recursive: true });
  writeFileSync(join(ROOT, "pkg", "tmp", "hid-me.txt"), "x\n");
  mkdirSync(join(ROOT, "pkg", "generated"), { recursive: true });
  writeFileSync(join(ROOT, "pkg", "generated", "buried-x.js"), "x\n");
  mkdirSync(join(ROOT, "pkg", "deep", "generated"), { recursive: true });
  writeFileSync(join(ROOT, "pkg", "deep", "generated", "deep-inside.js"), "x\n");
  mkdirSync(join(ROOT, "pkg", "locked", ".ssh"), { recursive: true });
  writeFileSync(join(ROOT, "pkg", "locked", ".ssh", "id_locked"), "SENTINEL-LOCKED\n");
  writeFileSync(join(ROOT, "pkg", "locked", "note-locked.md"), "x\n");

  mkdirSync(join(ROOT, "sub2"), { recursive: true });
  writeFileSync(join(ROOT, "sub2", ".gitignore"), "!keep.log\n");
  writeFileSync(join(ROOT, "sub2", "keep.log"), "x\n");
  writeFileSync(join(ROOT, "sub2", "other.log"), "x\n");

  // g2's ".gitignore" is a DIRECTORY: unreadable as a file means no layer.
  mkdirSync(join(ROOT, "g2", ".gitignore"), { recursive: true });
  writeFileSync(join(ROOT, "g2", "see-me.txt"), "x\n");

  mkdirSync(OUTSIDE, { recursive: true });
  writeFileSync(join(OUTSIDE, "out-secret.txt"), "SENTINEL-OUTSIDE\n");
});

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.HOTDOG_CONFIG_DIR;
  else process.env.HOTDOG_CONFIG_DIR = savedConfigDir;
  rmSync(TMP, { recursive: true, force: true });
});

afterEach(() => rmSync(IGNORE_FILE, { recursive: true, force: true }));

const CAPS: FileSearchCaps = { maxResults: 200, maxScanned: 20_000, maxDepth: 8 };
const workspace = new Workspace([ROOT]);

async function find(
  query: unknown,
  opts: Partial<{ respectIgnores?: boolean; topIgnoreLayer?: (rel: string) => boolean; caps: FileSearchCaps; emptyQueryMatchesAll?: boolean; workspace?: Workspace; skipHidden?: boolean; now?: () => number }> = {},
) {
  return searchWorkspace({
    workspace: opts.workspace ?? workspace,
    query,
    caps: opts.caps ?? CAPS,
    ...(opts.respectIgnores !== undefined ? { respectIgnores: opts.respectIgnores } : {}),
    ...(opts.topIgnoreLayer !== undefined ? { topIgnoreLayer: opts.topIgnoreLayer } : {}),
    ...(opts.emptyQueryMatchesAll !== undefined ? { emptyQueryMatchesAll: opts.emptyQueryMatchesAll } : {}),
    ...(opts.skipHidden !== undefined ? { skipHidden: opts.skipHidden } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
}

/** The ignoring walk with a freshly built top layer, as the handler calls it. */
async function findIgnoring(query: unknown, opts: Parameters<typeof find>[1] = {}) {
  const layer = await defaultTopIgnoreLayer();
  return find(query, { topIgnoreLayer: layer, ...opts });
}

const pathsOf = (r: { matches?: Array<{ path: string }> }): string[] => (r.matches ?? []).map((m) => m.path);

describe("seam matching", () => {
  it("case-insensitive substring over the NAME; walk order is dirs-first/name", async () => {
    const r = await findIgnoring("lPhA");
    expect(r.matches).toEqual([{ root: ROOT, path: "Alpha.TXT" }]);
    expect(r.truncated).toBe(false);
    expect(r.ignored).toBe(true); // the fixture's noise dirs were skipped for this query
  });

  it("ordered segments match across skipped middle dirs; the reverse order matches nothing", async () => {
    // "gamma-two.log" is hidden by the root file's *.log, but a query
    // segment naming it lifts it; "sub" contributes the ordering.
    const hit = await findIgnoring("sub/gamma");
    expect(pathsOf(hit)).toEqual([join("sub", "gamma-two.log")]);
    const rev = await findIgnoring("gamma/sub");
    expect(rev.matches).toEqual([]);
  });

  it("the root .gitignore gates the tree, but a query naming the hidden file LIFTS it (lift runs on the skipped entry's own name)", async () => {
    // keep-top.log matches the root file's *.log; lift runs on the skipped
    // entry's own name, so a query naming it lifts it.
    const lifted = await findIgnoring("keep-top");
    expect(pathsOf(lifted)).toEqual(["keep-top.log"]);
  });

  it("empty segments dropped, per-segment case-insensitivity, ORDER enforced", async () => {
    const one = await find("src//APP");
    expect(pathsOf(one)).toEqual([join("src", "app.ts")]);
    const rev = await find("app/src2");
    expect(rev.matches).toEqual([]);
  });

  it("a query that SPELS a path or a glob matches nothing and cannot aim the walk", async () => {
    for (const q of ["../outside/out-secret", "/etc/passwd", OUTSIDE, "*.txt", "zz/qq"]) {
      const r = await find(q);
      expect(r.matches).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("SENTINEL");
    }
    const r = await find("alpha");
    for (const m of r.matches!) {
      expect(m.root).toBe(ROOT);
      expect(m.path.startsWith("/")).toBe(false);
      expect(m.path.split("/")).not.toContain("..");
    }
  });

  it("results are FILES, always: no directory ever rides back (ancestor dirs are the provider's job)", async () => {
    const r = await find("a", { emptyQueryMatchesAll: true, respectIgnores: false });
    for (const m of r.matches!) {
      expect(m.path.endsWith("/")).toBe(false);
    }
    // "sub" names a directory; only files under it come back.
    const sub = await find("sub");
    expect(pathsOf(sub).some((p) => p === "sub")).toBe(false);
    expect(pathsOf(sub)).toContain(join("sub", "gamma-two.log"));
  });

  it("empty query: honest error by default, match-all under emptyQueryMatchesAll", async () => {
    for (const q of ["", "   ", 42, null]) {
      const r = await find(q);
      expect(typeof r.error).toBe("string");
      expect("matches" in r).toBe(false);
    }
    const all = await findIgnoring("", { emptyQueryMatchesAll: true });
    expect(pathsOf(all)).toContain("top.txt");
    expect(pathsOf(all)).toContain(join("src", "app.ts"));
    // The ignore layer binds match-all too: *.log is hidden, and an empty
    // query lifts NOTHING (there is no segment to lift with).
    expect(pathsOf(all)).not.toContain(join("sub", "gamma-two.log"));
    expect(pathsOf(all)).not.toContain(join("node_modules", "react", "ping.js")); // the ignore layer still binds
    expect(pathsOf(all).some((p) => p.startsWith(".ssh"))).toBe(false); // deny always
    expect(all.ignored).toBe(true); // the noise dirs were really skipped
  });

  it("match-all still honors the caps", async () => {
    const r = await find("", { emptyQueryMatchesAll: true, caps: { ...CAPS, maxResults: 2 } });
    expect(r.matches).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });
});

describe("seam deny precedence", () => {
  it("denied entries never match and denied dirs are never descended -- ignore layer ON or OFF", async () => {
    for (const respect of [true, false]) {
      const id = await find("id_seam", { respectIgnores: respect });
      expect(id.matches).toEqual([]);
      const env = await find("envprod", { respectIgnores: respect });
      expect(env.matches).toEqual([]);
      expect(JSON.stringify([id, env])).not.toContain("SENTINEL");
    }
  });

  it("deny still bites inside a lifted dir and inside a nested-ignored lifted subtree", async () => {
    const r = await findIgnoring("node_mod");
    expect(JSON.stringify(r)).not.toContain("SENTINEL-NOISE");
    const locked = await findIgnoring("locked");
    expect(pathsOf(locked)).toEqual([join("pkg", "locked", "note-locked.md")]);
    expect(JSON.stringify(locked)).not.toContain("SENTINEL-LOCKED");
  });
});

describe("seam ignore layer", () => {
  it("default noise is skipped with the ignored attestation; a kept dir answers", async () => {
    const ping = await findIgnoring("ping");
    expect(ping.matches).toEqual([]);
    expect(ping.ignored).toBe(true);
    expect(ping.truncated).toBe(false);
    const app = await findIgnoring("app");
    expect(pathsOf(app)).toEqual([join("src", "app.ts")]);
    expect(app.ignored).toBe(true); // "at least one subtree skipped", not "nothing found"
  });

  it("lift-by-query works in either substring direction; a plain inner name does NOT lift", async () => {
    for (const q of ["node_mod", "node_modules", "node_mod/ping"]) {
      const r = await findIgnoring(q);
      expect(pathsOf(r)).toContain(join("node_modules", "react", "ping.js"));
    }
    const react = await findIgnoring("react");
    expect(react.matches).toEqual([]); // names a dir INSIDE the ignored dir
    expect(react.ignored).toBe(true);
  });

  it("one- and two-char segments never lift by substring: a keystroke cannot spend the walk budget inside noise", async () => {
    // These path-match node_modules/vendor segments but name no entry:
    // the dirs stay skipped and nothing under them rides back.
    for (const q of ["d", "n", "no", "od", "de", "en"]) {
      const r = await findIgnoring(q);
      expect(pathsOf(r).some((p) => p.startsWith("node_modules") || p.startsWith("vendor"))).toBe(false);
    }
    const d = await findIgnoring("d");
    expect(pathsOf(d)).toContain(join("needle", "dossier.txt")); // plain matching still works
    expect(d.ignored).toBe(true); // skipped, not lifted
  });

  it("the substring floor is exactly 3: 'nod' lifts, 'no' does not", async () => {
    const near = await findIgnoring("no");
    expect(pathsOf(near).some((p) => p.startsWith("node_modules"))).toBe(false);
    expect(near.ignored).toBe(true);
    const lifted = await findIgnoring("nod");
    expect(pathsOf(lifted)).toContain(join("node_modules", "react", "ping.js"));
  });

  it("exact equality still lifts a one-character name: the floor gates only the substring directions", async () => {
    const one = join(TMP, "onelit");
    mkdirSync(join(one, "x"), { recursive: true });
    writeFileSync(join(one, "x", "in.txt"), "1\n");
    writeFileSync(IGNORE_FILE, "x/\n"); // no DEFAULT_IGNORE_PATTERNS entry is 1 char, so a sidecar pins it
    try {
      const r = await findIgnoring("x", { workspace: new Workspace([one]) });
      expect(pathsOf(r)).toEqual([join("x", "in.txt")]);
    } finally {
      rmSync(one, { recursive: true, force: true });
    }
  });

  it("a lifted dir is descended whole: nested rules are bypassed below it", async () => {
    // pkg/.gitignore hides "locked"; naming it lifts the dir, and the
    // descent under a lifted dir applies NO ignore check to its children.
    const r = await findIgnoring("locked/note");
    expect(pathsOf(r)).toEqual([join("pkg", "locked", "note-locked.md")]);
  });

  it("hotdog.ignore adds patterns and negations; the file is read PER CALL", async () => {
    writeFileSync(IGNORE_FILE, "needle/\n");
    const hidden = await findIgnoring("dossier");
    expect(hidden.matches).toEqual([]);
    expect(hidden.ignored).toBe(true);
    writeFileSync(IGNORE_FILE, "!vendor/\nsrc/\n");
    const src = await findIgnoring("app");
    expect(src.matches).toEqual([]); // src/ newly hidden by the fresh read
    const vendor = await findIgnoring("libnoise"); // lifted? no: "!vendor/" re-includes it outright
    expect(pathsOf(vendor)).toContain(join("vendor", "acme", "libnoise.js"));
  });

  it("nested files apply only inside their subtree; anchored patterns anchor to their own dir", async () => {
    const hid = await findIgnoring("hid-me");
    expect(hid.matches).toEqual([]);
    expect(hid.ignored).toBe(true);
    const top = await findIgnoring("top-me");
    expect(pathsOf(top)).toEqual([join("tmp", "top-me.txt")]); // pkg's "tmp" spares the top-level tmp

    const buried = await findIgnoring("buried");
    expect(buried.matches).toEqual([]); // pkg/.gitignore's "/generated"
    const rootGen = await findIgnoring("top-gen");
    expect(pathsOf(rootGen)).toEqual([join("generated", "top-gen.js")]); // root untouched
    const deeper = await findIgnoring("deep-inside");
    expect(pathsOf(deeper)).toEqual([join("pkg", "deep", "generated", "deep-inside.js")]); // unanchored would have caught it
  });

  it("a deeper file re-includes what a higher file excluded; no re-include crosses a skipped dir", async () => {
    // Root file hides *.log; sub2/.gitignore re-includes keep.log only.
    const r = await findIgnoring("sub2");
    expect(pathsOf(r)).toEqual([join("sub2", ".gitignore"), join("sub2", "keep.log")]);
    expect(r.ignored).toBe(true);
    // logs/ is hidden whole -- its own !important.txt is never read.
    const imp = await findIgnoring("important");
    expect(imp.matches).toEqual([]);
    expect(imp.ignored).toBe(true);
    const lifted = await findIgnoring("logs/important");
    expect(pathsOf(lifted)).toEqual([join("logs", "important.txt")]);
  });

  it("an unreadable nested .gitignore (a DIRECTORY) is no layer, never a crash", async () => {
    const r = await findIgnoring("see-me");
    expect(pathsOf(r)).toEqual([join("g2", "see-me.txt")]);
  });

  it("ignored skips never count toward the scanned cap", async () => {
    const fat = join(ROOT, "node_modules", "fat");
    mkdirSync(fat, { recursive: true });
    try {
      for (let i = 0; i < CAPS.maxScanned + 5; i++) writeFileSync(join(fat, `pad${i}.txt`), "p\n");
      const r = await findIgnoring("app", { caps: { ...CAPS, maxScanned: 400 } });
      expect(pathsOf(r)).toEqual([join("src", "app.ts")]);
      expect(r.truncated).toBe(false);
      expect(r.ignored).toBe(true);
    } finally {
      rmSync(fat, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("seam respectIgnores=false", () => {
  it("walks the noise dirs, silences the sidecar and the nested files, and never attests ignored", async () => {
    writeFileSync(IGNORE_FILE, "needle/\n");
    const r = await findIgnoring("ping", { respectIgnores: false });
    expect(pathsOf(r)).toContain(join("node_modules", "react", "ping.js"));
    expect(r.ignored).toBe(false);
    expect(r.truncated).toBe(false);
    const dossier = await findIgnoring("dossier", { respectIgnores: false });
    expect(pathsOf(dossier)).toEqual([join("needle", "dossier.txt")]);
    const nested = await findIgnoring("hid-me", { respectIgnores: false });
    expect(pathsOf(nested)).toEqual([join("pkg", "tmp", "hid-me.txt")]);
    expect(nested.ignored).toBe(false);
  });

  it("deny is NOT the toggle: denied entries stay hidden with the layer off", async () => {
    const r = await findIgnoring("id_locked", { respectIgnores: false });
    expect(r.matches).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("SENTINEL-LOCKED");
  });
});

describe("seam caps", () => {
  it("maxResults ships the HEAD of the walk and attests truncated", async () => {
    const pad = join(ROOT, "pads");
    mkdirSync(pad, { recursive: true });
    try {
      for (let i = 0; i < 6; i++) writeFileSync(join(pad, `zeta${i}.txt`), "z\n");
      const r = await find("zeta", { caps: { ...CAPS, maxResults: 3 } });
      expect(pathsOf(r)).toEqual([
        join("pads", "zeta0.txt"),
        join("pads", "zeta1.txt"),
        join("pads", "zeta2.txt"),
      ]);
      expect(r.truncated).toBe(true);
    } finally {
      rmSync(pad, { recursive: true, force: true });
    }
  });

  it("maxScanned dies mid-walk; the miss says truncated instead of lying 'no match'", async () => {
    const r = await find("keep-top", { respectIgnores: false, caps: { ...CAPS, maxScanned: 1 } });
    expect(r.matches).toEqual([]);
    expect(r.truncated).toBe(true);
  });

  it("maxDepth refuses deeper descents and attests truncated", async () => {
    const deep = join(ROOT, "deep");
    let at = deep;
    for (let d = 1; d <= 3; d++) {
      at = join(at, `a${d}`);
      mkdirSync(at, { recursive: true });
    }
    writeFileSync(join(at, "leaf3.txt"), "d\n"); // dirs deep/a1/a2/a3: depth 4, under the cap
    mkdirSync(join(at, "a4"), { recursive: true });
    writeFileSync(join(at, "a4", "leaf4.txt"), "SENTINEL-DEEP\n"); // one level past the refusal
    try {
      const visible = await find("leaf3", { respectIgnores: false, caps: { ...CAPS, maxDepth: 4 } });
      expect(visible.matches).toHaveLength(1);
      // The refused deeper dir is coverage loss the caller must see even
      // though this needle answered.
      expect(visible.truncated).toBe(true);
      const buried = await find("leaf4", { respectIgnores: false, caps: { ...CAPS, maxDepth: 4 } });
      expect(buried.matches).toEqual([]);
      expect(buried.truncated).toBe(true);
      expect(JSON.stringify(buried)).not.toContain("SENTINEL-DEEP");
    } finally {
      rmSync(deep, { recursive: true, force: true });
    }
  });
});

describe("defaultTopIgnoreLayer", () => {
  it("defaults-only when the sidecar is missing; the sidecar overrides, negations win", async () => {
    const keep = await defaultTopIgnoreLayer();
    expect(keep("node_modules")).toBe(false);
    expect(keep("vendor/x")).toBe(false);
    expect(keep("src/app.ts")).toBe(true);
    expect(keep("needle/dossier.txt")).toBe(true); // no sidecar yet: defaults only
    writeFileSync(IGNORE_FILE, "needle/\n!node_modules/\n");
    const withSidecar = await defaultTopIgnoreLayer();
    expect(withSidecar("needle/dossier.txt")).toBe(false);
    expect(withSidecar("node_modules/pkg/x.js")).toBe(true); // the negation outranks the default
  });

  it("an unreadable sidecar (a directory) means defaults only, silently", () => {
    mkdirSync(IGNORE_FILE, { recursive: true });
    try {
      // The read throws EISDIR inside defaultTopIgnoreLayer and degrades.
      const keep = defaultTopIgnoreLayer();
      return keep.then((fn) => expect(fn("node_modules")).toBe(false));
    } finally {
      rmSync(IGNORE_FILE, { recursive: true, force: true });
    }
  });
});

describe("seam oversized ignore guards (H1)", () => {
  const CAP = MAX_IGNORE_FILE_BYTES;
  // Fill a file to exactly targetBytes with one giant filler rule line.
  const padTo = (content: string, targetBytes: number): string =>
    content + "z".repeat(targetBytes - content.length - 1) + "\n";

  const BIG = join(TMP, "ovs-big"); // oversized nested file: no layer
  const ATCAP = join(TMP, "ovs-atcap"); // exactly-at-cap nested file: applied
  beforeAll(() => {
    // The hidden file sits INSIDE a dir the rule ignores, and the query
    // names the file but never the dir: if the oversized file were (wrongly)
    // read, the dir rule would drop the subtree and these expectations go
    // red. A query naming the file alone cannot prove the gate: lifting
    // runs on the skipped entry's own name, so "no layer" and "layer
    // applied" would answer identically.
    mkdirSync(join(BIG, "sub", "hush"), { recursive: true });
    writeFileSync(join(BIG, "sub", ".gitignore"), padTo("hush/\n", CAP + 1));
    writeFileSync(join(BIG, "sub", "hush", "quiet-big.hush"), "x\n");
    mkdirSync(join(ATCAP, "hidden"), { recursive: true });
    writeFileSync(join(ATCAP, ".gitignore"), padTo("hidden/\n", CAP));
    writeFileSync(join(ATCAP, "hidden", "quiet-atcap.hush"), "x\n");
  });

  it("an oversized nested .gitignore yields NO layer: its subtree's files match", async () => {
    const r = await findIgnoring("quiet-big", { workspace: new Workspace([BIG]) });
    expect(pathsOf(r)).toEqual([join("sub", "hush", "quiet-big.hush")]);
    expect(r.ignored).toBe(false); // an unread oversized file is simply not a layer
  });

  it("a nested file at exactly the cap IS read and applied (inclusive boundary)", async () => {
    const ws = new Workspace([ATCAP]);
    // The query names the FILE but not the ignored DIR, so no lift applies.
    const hidden = await findIgnoring("quiet-atcap", { workspace: ws });
    expect(hidden.matches).toEqual([]);
    expect(hidden.ignored).toBe(true);
    // The file exists and the query hits it: only the applied rule hid it.
    const layerOff = await findIgnoring("quiet-atcap", { workspace: ws, respectIgnores: false });
    expect(pathsOf(layerOff)).toEqual([join("hidden", "quiet-atcap.hush")]);
  });

  it("an oversized hotdog.ignore is not read: defaults only; at-cap still lands", async () => {
    writeFileSync(IGNORE_FILE, padTo("needle/\n", CAP + 1));
    const sidecarOut = await findIgnoring("dossier");
    expect(pathsOf(sidecarOut)).toContain(join("needle", "dossier.txt")); // sidecar skipped
    const keep = await defaultTopIgnoreLayer();
    expect(keep("needle/dossier.txt")).toBe(true);
    expect(keep("node_modules/x")).toBe(false); // defaults still in force
    writeFileSync(IGNORE_FILE, padTo("needle/\n", CAP));
    const sidecarIn = await findIgnoring("dossier");
    expect(sidecarIn.matches).toEqual([]); // exact-cap sidecar applies (inclusive)
  });
});

describe("seam walk rules", () => {
  it("maxScanned counts DENIED entries too: their check cost the scan", async () => {
    const dc = join(TMP, "denycost");
    mkdirSync(dc, { recursive: true });
    try {
      // Two default-denied files sit in the one scanned dir: with
      // maxScanned 2 the walk dies on the third entry no matter the readdir
      // order. A refactor that tallies only AFTER the deny branch would
      // count 1, survive the cap, and wrongly answer.
      writeFileSync(join(dc, ".enva"), "x\n");
      writeFileSync(join(dc, ".envb"), "x\n");
      writeFileSync(join(dc, "dcneedle.txt"), "x\n");
      const ws = new Workspace([dc]);
      const caps: FileSearchCaps = { ...CAPS, maxScanned: 2 };
      const r = await find("dcneedle", { workspace: ws, respectIgnores: false, caps });
      expect(r.matches).toEqual([]);
      expect(r.truncated).toBe(true);
      const sane = await find("dcneedle", { workspace: ws, respectIgnores: false });
      expect(pathsOf(sane)).toEqual(["dcneedle.txt"]); // the cap, not the shape, killed it
    } finally {
      rmSync(dc, { recursive: true, force: true });
    }
  });

  it("trailing-separator roots behave like clean roots", async () => {
    const outer = join(TMP, "mrtrail");
    mkdirSync(join(outer, "deep"), { recursive: true });
    try {
      writeFileSync(join(outer, "deep", "trailneedle.txt"), "x\n");
      writeFileSync(join(outer, ".envtrail"), "SENTINEL-TRAIL\n");
      const r = await find("trailneedle", { workspace: new Workspace([outer + "/"]) });
      expect(r.matches).toEqual([{ root: outer, path: join("deep", "trailneedle.txt") }]);
      const denied = await find("envtrail", { workspace: new Workspace([outer + "/"]) });
      expect(denied.matches).toEqual([]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("a root inside a root walks once, under the outer spelling; deny holds", async () => {
    const outer = join(TMP, "mrnest");
    const inner = join(outer, "mrin");
    mkdirSync(join(inner, "deep"), { recursive: true });
    try {
      writeFileSync(join(outer, "outer-top.txt"), "x\n");
      writeFileSync(join(inner, "deep", "mrneedle.txt"), "x\n");
      writeFileSync(join(inner, ".envmr"), "SENTINEL-MR\n");
      const ws = new Workspace([outer, inner]);
      const r = await find("mrneedle", { workspace: ws });
      // One row per file: the inner root is dropped as lexically under the
      // outer one, so the answer carries the outer spelling only.
      expect(r.error).toBeUndefined();
      expect(r.matches).toEqual([{ root: outer, path: join("mrin", "deep", "mrneedle.txt") }]);
      const denied = await find("envmr", { workspace: ws });
      expect(denied.matches).toEqual([]);
      expect(JSON.stringify(denied)).not.toContain("SENTINEL-MR");
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("root nesting settles on the outer spelling whichever order the roots are listed in", async () => {
    const outer = join(TMP, "mrdrop");
    const inner = join(outer, "inner");
    mkdirSync(join(inner, "deep"), { recursive: true });
    try {
      writeFileSync(join(inner, "deep", "dropneedle.txt"), "x\n");
      const innerFirst = await find("dropneedle", { workspace: new Workspace([inner, outer]) });
      expect(innerFirst.matches).toEqual([{ root: outer, path: join("inner", "deep", "dropneedle.txt") }]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("disjoint roots both walk, and a duplicated root walks once", async () => {
    const a = join(TMP, "mrtwin-a");
    const b = join(TMP, "mrtwin-b");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    try {
      writeFileSync(join(a, "twin.txt"), "x\n");
      writeFileSync(join(b, "twin.txt"), "x\n");
      const both = await find("twin", { workspace: new Workspace([a, b]) });
      expect(both.matches).toEqual([
        { root: a, path: "twin.txt" },
        { root: b, path: "twin.txt" },
      ]);
      const duped = await find("twin", { workspace: new Workspace([a, a + "/.", a]) });
      expect(duped.matches).toEqual([{ root: a, path: "twin.txt" }]); // one walk, first spelling
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("a POSIX filename containing a backslash is ONE segment: the leaf rel splits on path.sep", async () => {
    const bs = join(TMP, "bsroot");
    mkdirSync(bs, { recursive: true });
    try {
      writeFileSync(join(bs, "alpha\\beta.txt"), "x\n"); // literal backslash in the name
      const ws = new Workspace([bs]);
      const across = await find("alpha/beta", { workspace: ws });
      expect(across.matches).toEqual([]); // the backslash is not a segment boundary
      const direct = await find("alpha\\beta", { workspace: ws });
      expect(direct.matches).toEqual([{ root: bs, path: "alpha\\beta.txt" }]);
    } finally {
      rmSync(bs, { recursive: true, force: true });
    }
  });
});

describe("seam walk ignore-cost aggregate (D2)", () => {
  // The per-rule budgets bound ONE classifier; MAX_IGNORE_WALK_COST bounds
  // the SUM a single searchWorkspace compiles across its nested layers.
  // Fixture costs derive from the constant: fillers are exactly F units,
  // target rule names are built to the unit.
  const W = MAX_IGNORE_WALK_COST;
  const F = 16;
  const filler = (i: number): string => "f" + i + "a".repeat(F - 1 - String(i).length); // never matches a fixture name
  const fillers = (k: number): string[] => Array.from({ length: k }, (_, i) => filler(i));

  const mk = (name: string): string => {
    const root = join(TMP, name);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    return root;
  };
  const write = (dir: string, file: string, rules: string[]) =>
    writeFileSync(join(dir, file), rules.join("\n") + "\n");

  it("at-budget layers compile whole; the first layer past the walk budget contributes nothing", async () => {
    // root: n1 x 16 + "roothid/"(7) <= W -> compiles.
    // sub:  a single rule costing one unit past the leftover -> the WHOLE
    // layer contributes nothing: its ignore stops (and negations stop
    // reinstating) -- never a truncated layer.
    const n1 = Math.floor((W - 7) / F);
    const subName = "s" + "u".repeat(W - (n1 * F + 7)); // cost = leftover + 1
    const root = mk("agg-drop");
    write(root, ".gitignore", [...fillers(n1), "roothid/"]);
    mkdirSync(join(root, "roothid"), { recursive: true });
    writeFileSync(join(root, "roothid", "needle-root.txt"), "x\n");
    mkdirSync(join(root, "sub"), { recursive: true });
    write(join(root, "sub"), ".gitignore", [subName + "/"]);
    mkdirSync(join(root, "sub", subName), { recursive: true });
    writeFileSync(join(root, "sub", subName, "needle-sub.txt"), "x\n");

    const hidden = await findIgnoring("needle-root", { workspace: new Workspace([root]) });
    expect(hidden.matches).toEqual([]); // root layer is in budget and ignoring
    expect(hidden.ignored).toBe(true);

    const sub = await findIgnoring("needle-sub", { workspace: new Workspace([root]) });
    expect(pathsOf(sub)).toEqual([join("sub", subName, "needle-sub.txt")]); // past-budget layer: no ignore

    // Deleting the walk aggregate makes the sub layer apply and THIS red.
  });

  it("walk boundary: exactly W compiles (ignores), W+1 stops ignoring", async () => {
    const n2 = Math.floor(W / F) - 2;
    const atLen = W - n2 * F; // lands the layer total on exactly W
    const at = mk("agg-at");
    const atRule = "a" + "z".repeat(atLen - 1);
    write(at, ".gitignore", [...fillers(n2), atRule + "/"]);
    mkdirSync(join(at, atRule), { recursive: true });
    writeFileSync(join(at, atRule, "needle-at.txt"), "x\n");
    const hid = await findIgnoring("needle-at", { workspace: new Workspace([at]) });
    expect(hid.matches).toEqual([]);
    expect(hid.ignored).toBe(true);

    const over = mk("agg-over");
    const overRule = "a" + "z".repeat(atLen); // W + 1
    write(over, ".gitignore", [...fillers(n2), overRule + "/"]);
    mkdirSync(join(over, overRule), { recursive: true });
    writeFileSync(join(over, overRule, "needle-over.txt"), "x\n");
    const vis = await findIgnoring("needle-over", { workspace: new Workspace([over]) });
    expect(pathsOf(vis)).toEqual([join(overRule, "needle-over.txt")]); // just over: stops ignoring
  });

  it("a dropped layer's negation stops reinstating; an in-budget layer's negation still works", async () => {
    // The ignored thing must sit behind a dir the query never names, or
    // lift-by-query would rescue it. root: "logs/"(4) + fillers <= W.
    // sub (over budget): fillers + "!logs"(5) -> dropped -> the root's logs/
    // keeps ignoring sub/logs/ (a dropped negation reinstates nothing --
    // same posture as past-cap negations).
    const n3 = Math.floor((W - 4) / F) - 1;
    const root = mk("agg-neg");
    write(root, ".gitignore", ["logs/", ...fillers(n3)]);
    mkdirSync(join(root, "sub", "logs"), { recursive: true });
    write(join(root, "sub"), ".gitignore", [...fillers(n3), "!logs"]);
    writeFileSync(join(root, "sub", "logs", "needle-neg.txt"), "x\n");
    const r = await findIgnoring("needle-neg", { workspace: new Workspace([root]) });
    expect(r.matches).toEqual([]);
    expect(r.ignored).toBe(true);

    // Control: the same negation alone (root cost + 5 <= W) compiles and reinstates.
    const root2 = mk("agg-neg-ok");
    write(root2, ".gitignore", ["logs/", ...fillers(n3)]);
    mkdirSync(join(root2, "sub", "logs"), { recursive: true });
    write(join(root2, "sub"), ".gitignore", ["!logs"]);
    writeFileSync(join(root2, "sub", "logs", "needle-neg.txt"), "x\n");
    const ok = await findIgnoring("needle-neg", { workspace: new Workspace([root2]) });
    expect(pathsOf(ok)).toEqual([join("sub", "logs", "needle-neg.txt")]);
  });

  it("the budget is shared across roots (configured order wins) and fresh per call", async () => {
    const r1 = mk("agg-r1"); // exactly W of fillers -> r1 compiles, budget spent
    write(r1, ".gitignore", fillers(Math.floor(W / F)));
    const r2 = mk("agg-r2"); // "r2hid/"(5): alone in budget, after r1 over
    write(r2, ".gitignore", ["r2hid/"]);
    mkdirSync(join(r2, "r2hid"), { recursive: true });
    writeFileSync(join(r2, "r2hid", "needle-r2.txt"), "x\n");

    const alone = await findIgnoring("needle-r2", { workspace: new Workspace([r2]) });
    expect(alone.matches).toEqual([]); // r2 alone: in budget, ignores
    expect(alone.ignored).toBe(true);

    const shared = await findIgnoring("needle-r2", { workspace: new Workspace([r1, r2]) });
    expect(pathsOf(shared)).toEqual([join("r2hid", "needle-r2.txt")]); // r1 consumed W: r2 layer dropped

    // Fresh per call: two more identical calls behave the same (no leak).
    const again = await findIgnoring("needle-r2", { workspace: new Workspace([r1, r2]) });
    expect(pathsOf(again)).toEqual([join("r2hid", "needle-r2.txt")]);
  });
});

describe("seam walk cells budget (D12-A)", () => {
  // MAX_IGNORE_WALK_COST bounds the ruleset an entry pays; MAX_IGNORE_WALK_CELLS
  // bounds the work: every dirent the ignore layer classifies bills (layer cost
  // x slice length), and the first entry past the budget -- and everything
  // after it in the call -- is not classified at all.
  // Fixture layer (cost L <= MAX_IGNORE_WALK_COST, compiles whole): 23 lit-only
  // fillers costing 64 each ('f'-prefixed: a 'g'-prefixed entry dies on the
  // first char, so the walk PAYS less than it is CHARGED -- charged cells are
  // the priced work the budget counts); "ahid/" (dropped in the root listing,
  // long before any spend: `ignored` proves the early half respected ignores);
  // "mfile*" (the hidden target, classified after chargers/ drains). The query
  // is "zdir": it path-matches zdir/mfile.txt without naming the entry, so
  // lift-by-query never rescues it (a query saying "mfile" would).
  const C = MAX_IGNORE_WALK_CELLS;
  const RULES = [...Array.from({ length: 23 }, (_, i) => "f" + i + "u".repeat(63 - String(i).length)), "ahid/", "mfile*"];
  const L = compileIgnoreLayer(RULES.join("\n") + "\n", { implicitPatterns: [] }).cost;
  const CH_NAME = "g".repeat(247); // + 6-digit index = 253 chars, uniform
  const cFile = L * ("chargers/".length + CH_NAME.length + 6);
  // Root-listing charge, analytic: every dirent is classified (".gitignore" 10
  // + ahid 4 + chargers 8 + zdir 4), and each KEPT dir pays one lift re-check
  // (chargers 8 + zdir 4); "ahid" is ignored outright, never lift-checked.
  const R0 = L * (10 + 4 + 8 + 4 + 8 + 4);
  const spendAt = Math.floor((C - R0) / cFile) + 1; // 1-based: this file spends it

  const mkChargers = (name: string, n: number, withZdir = true): string => {
    const root = join(TMP, name);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "chargers"), { recursive: true });
    mkdirSync(join(root, "ahid"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), RULES.join("\n") + "\n");
    writeFileSync(join(root, "ahid", "x.txt"), "");
    for (let i = 0; i < n; i++) writeFileSync(join(root, "chargers", CH_NAME + String(i).padStart(6, "0")), "");
    if (withZdir) {
      mkdirSync(join(root, "zdir"), { recursive: true });
      writeFileSync(join(root, "zdir", "mfile.txt"), "");
    }
    return root;
  };

  it("arithmetic pins: the budget is reachable, and exactly one file straddles it", () => {
    expect(L).toBeLessThanOrEqual(MAX_IGNORE_WALK_COST);
    expect(R0 + (spendAt - 1) * cFile).toBeLessThanOrEqual(C);
    expect(R0 + spendAt * cFile).toBeGreaterThan(C);
    // the under-variant's mfile classify must land under the budget too: the
    // straddle slack (B mod cFile) beats mfile's own charge.
    expect(C - (R0 + (spendAt - 1) * cFile)).toBeGreaterThan(L * "zdir/mfile.txt".length);
  });

  it("spend at budget: every chargers file pays; the next classified dirent keeps unclassified and visible", async () => {
    const root = mkChargers("cells-over", spendAt + 200);
    const r = await findIgnoring("zdir", { workspace: new Workspace([root]) });
    expect(pathsOf(r)).toEqual([join("zdir", "mfile.txt")]); // past-budget walk: no ignore
    expect(r.ignored).toBe(true); // "ahid/" was still dropped well before the spend
    expect(r.truncated).toBe(false);
  });

  it("just under budget: the same target is still hidden -- the gate is not firing early", async () => {
    const root = mkChargers("cells-under", spendAt - 1);
    const r = await findIgnoring("zdir", { workspace: new Workspace([root]) });
    expect(pathsOf(r)).toEqual([]);
    expect(r.ignored).toBe(true);
  });

  // The shared-budget fixture below charges DEEP: a chain of long-named dirs
  // whose files slice long enough that one file bills a lot. The chain's shape
  // is DERIVED, because the platform decides what fits: darwin caps a path at
  // PATH_MAX 1024 and Linux at 4096, and the old hardcoded 8 chain dirs of
  // 255-byte names mkdir'd a 2,083-byte directory -- fine on Linux,
  // ENAMETOOLONG on darwin before a single entry could be walked. So the chain
  // keeps its DEPTH (the walk cap's depth, the one the budget docs quote) and
  // its NAME_MAX file name, and the component size is whatever the binding
  // limit leaves over: 255 on Linux (the old shape), 89 on a darwin runner's
  // /tmp. Every number the assertions below use comes out of these, so a
  // tighter limit re-tunes the fixture instead of breaking it.
  const PATH_LIMIT = (process.platform === "darwin" ? 1024 : 4096) - 8; // safety margin below PATH_MAX
  const NAME_MAX = 255; // one path component's ceiling on both platforms
  const FILE_NAME = 255; // 249 'g's + a 6-digit index
  const DEPTH = 8; // chain dirs
  const DEEPEST_ROOT = join(TMP, "cells-rA").length; // both roots built below carry this name length
  const RULES2 = [...Array.from({ length: 11 }, (_, i) => "f" + i + "u".repeat(63 - String(i).length)), "ahid/", "mfile*"];
  const L2 = compileIgnoreLayer(RULES2.join("\n") + "\n", { implicitPatterns: [] }).cost;
  const COMP = Math.min(NAME_MAX, Math.floor((PATH_LIMIT - DEEPEST_ROOT - 1 - FILE_NAME - DEPTH) / DEPTH));
  const slice = DEPTH * COMP + DEPTH + FILE_NAME; // the deepest file's root-relative path
  const q = L2 * slice; // what ONE deep file charges
  // One root's whole walk, upper bound: its n deep files plus the 21 other
  // dirents it classifies (root listing 4 + root lift re-checks 2 + chain
  // dirs 7 x (child + lift re-check) = 14 + zdir's mfile, a file so one
  // charge and no lift re-check), every one of which slices shorter than the
  // deep file, so 22 x q covers them all with one charge of slack. n is the count that puts ONE root's spend under SHARE of the
  // budget and TWO roots' over it: under, the target stays hidden; over, the
  // call runs out mid-walk and the target surfaces.
  const CHARGES = 22;
  const SHARE = 3 / 4;
  const n = Math.floor((SHARE * MAX_IGNORE_WALK_CELLS) / q);
  const R_root = n * q + CHARGES * q;

  const mkDeep = (name: string): string => {
    const root = join(TMP, name);
    rmSync(root, { recursive: true, force: true });
    let deep = join(root, "c".repeat(COMP));
    for (let i = 1; i < DEPTH; i++) deep = join(deep, "c".repeat(COMP));
    expect(deep.length + 1 + FILE_NAME).toBeLessThan(PATH_LIMIT); // built, never assumed
    mkdirSync(deep, { recursive: true });
    mkdirSync(join(root, "ahid"), { recursive: true });
    mkdirSync(join(root, "zdir"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), RULES2.join("\n") + "\n");
    writeFileSync(join(root, "ahid", "x.txt"), "");
    writeFileSync(join(root, "zdir", "mfile.txt"), "");
    for (let i = 0; i < n; i++) writeFileSync(join(deep, "g".repeat(FILE_NAME - 6) + String(i).padStart(6, "0")), "");
    return root;
  };

  it("deep-fixture pins: the chain fits the path limit and the charges straddle the budget", () => {
    expect(COMP).toBeGreaterThan(0);
    expect(COMP).toBeLessThanOrEqual(NAME_MAX);
    expect(DEEPEST_ROOT + 1 + slice).toBeLessThan(PATH_LIMIT); // the longest path built
    expect(2 * L2).toBeLessThanOrEqual(MAX_IGNORE_WALK_COST); // both root layers compile in one call
    expect(R_root).toBeLessThan(MAX_IGNORE_WALK_CELLS); // one root alone: unspent, target hidden
    // Two roots cross, and they cross INSIDE rB's file run rather than after
    // it: both roots charge the same profile and rB's target is its last
    // charge, so a shared call runs out of budget before it reaches it.
    expect(2 * n * q).toBeGreaterThan(MAX_IGNORE_WALK_CELLS);
    expect(2 * (n + DEPTH + 4)).toBeLessThanOrEqual(CAPS.maxScanned); // the scan cap never cuts first
  });

  it("the budget is shared across roots in one call and fresh per call", async () => {
    // The roots fixture must NOT let the W compile aggregate (MAX_IGNORE_-
    // WALK_COST, shared across roots) do the dropping: both root layers cost
    // L2 (11 fillers + ahid/ + mfile*), and 2 x L2 still fits W, so BOTH
    // apply and only the cells budget can spend the call. Charges run deep
    // here: the chain puts each file's slice at `slice` chars, one file bills
    // q, and n files per root spend SHARE of the budget each.
    const rA = mkDeep("cells-rA");
    const rB = mkDeep("cells-rB");
    const alone = await findIgnoring("zdir", { workspace: new Workspace([rB]) });
    expect(pathsOf(alone)).toEqual([]); // rB alone: unspent, hidden
    const shared = await findIgnoring("zdir", { workspace: new Workspace([rA, rB]) });
    expect(shared.matches).toEqual([{ root: rB, path: join("zdir", "mfile.txt") }]); // rA spent its SHARE: rB crosses it
    expect(shared.truncated).toBe(false);
    const again = await findIgnoring("zdir", { workspace: new Workspace([rB]) });
    expect(pathsOf(again)).toEqual([]); // no leak across calls
    // Two roots of n deep-named files (n is 1,824 on Linux, 4,309 on darwin's
    // 1024-byte paths) and three ignore-heavy walks: ~1.2s clean on Linux, but
    // coverage instrumentation on a loaded box multiplies that past the 5s
    // default. The timeout is what flakes here, not the semantics.
  }, 20_000);
});

describe("walk order: a typed query spends its budget on its own names", () => {
  // The defect this pins: the walk stopped at maxResults in plain dirs-first/
  // name order, so a file the ranking would have led with sat past the cut
  // (over a home tree, hotdog/AGENTS.md landed at walk index 1182 of 4479 for
  // "hotdog/a" and never reached the 200-row window at all).
  // "blossom" sorts before "hotdog" and matches neither segment: the walk
  // reaches it first ONLY without the bias.
  function mkOrderRoot(name: string) {
    const root = join(TMP, name);
    mkdirSync(join(root, "blossom", "hotdog"), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(root, "blossom", "hotdog", `fill-${String(i).padStart(2, "0")}-a.md`), "");
    mkdirSync(join(root, "hotdog"), { recursive: true });
    writeFileSync(join(root, "hotdog", "AGENTS.md"), "");
    return root;
  }

  it("a directory that names the query leads the walk, so the cap keeps what it names", async () => {
    const root = mkOrderRoot("walk-promise");
    const r = await find("hotdog/a", { workspace: new Workspace([root]), caps: { ...CAPS, maxResults: 3 } });
    expect(pathsOf(r)).toContain(join("hotdog", "AGENTS.md"));
    expect(r.truncated).toBe(true); // 61 matches, 3 slots: the cut is still honest
  });

  it("within a directory, a basename PREFIX hit is walked before a substring hit", async () => {
    const root = join(TMP, "walk-prefix");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "1-mega-agents.md"), ""); // "agents" inside the name, sorts first
    writeFileSync(join(root, "agents.md"), ""); // "agents" at the START of the name
    const r = await find("agents", { workspace: new Workspace([root]), caps: { ...CAPS, maxResults: 1 } });
    expect(pathsOf(r)).toEqual(["agents.md"]);
  });

  it("an empty query keeps the listing order: the bias needs a term to bias toward", async () => {
    const root = mkOrderRoot("walk-browse");
    const r = await find("", { workspace: new Workspace([root]), emptyQueryMatchesAll: true, caps: { ...CAPS, maxResults: 2 } });
    expect(pathsOf(r)).toEqual([join("blossom", "hotdog", "fill-00-a.md"), join("blossom", "hotdog", "fill-01-a.md")]);
  });
});

describe("skipHidden: dot entries are noise, and a dotted query is the ask", () => {
  function mkHiddenRoot(name: string) {
    const root = join(TMP, name);
    mkdirSync(join(root, ".hotdog"), { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(root, ".hotdog", `secret${String(i).padStart(2, "0")}.md`), "");
    writeFileSync(join(root, "zz.md"), "");
    return root;
  }

  it("a hidden subtree costs no scan budget: the walk answers without dying in it", async () => {
    const root = mkHiddenRoot("hidden-budget");
    // 40 hidden entries against a 10-dirent scan cap: only a walk that skips
    // them for free can answer at all here.
    const r = await find("md", { workspace: new Workspace([root]), caps: { ...CAPS, maxScanned: 10 }, skipHidden: true });
    expect(pathsOf(r)).toEqual(["zz.md"]);
    expect(r.truncated).toBe(false);
  });

  it("an un-dotted query never reaches a hidden subtree; a dotted one does", async () => {
    const root = mkHiddenRoot("hidden-lift");
    const ws = new Workspace([root]);
    expect(pathsOf(await find("secret", { workspace: ws, skipHidden: true }))).toEqual([]);
    // The owner's rule verbatim: "hotdog" does not ask for ".hotdog". The
    // ignore layer's liftedByQuery WOULD lift it here (".hotdog" contains
    // "hotdog"), which is why hidden entries get their own predicate.
    expect(pathsOf(await find("hotdog", { workspace: ws, skipHidden: true }))).toEqual([]);
    expect(pathsOf(await find(".hotdog", { workspace: ws, skipHidden: true }))).toHaveLength(40);
    // The dot being typed still lifts by prefix, so "@.hot" reaches ".hotdog".
    expect(pathsOf(await find(".hot", { workspace: ws, skipHidden: true }))).toHaveLength(40);
  });

  it("the default walks hidden entries (the palette's posture is untouched)", async () => {
    const root = mkHiddenRoot("hidden-default");
    const ws = new Workspace([root]);
    expect(pathsOf(await find("secret", { workspace: ws }))).toHaveLength(40);
    const browse = await find("", { workspace: ws, emptyQueryMatchesAll: true, skipHidden: true });
    expect(pathsOf(browse)).not.toContain(join(".hotdog", "secret00.md")); // an empty query lifts nothing
    expect(pathsOf(browse)).toContain("zz.md");
  });
});

describe("deadline: an over-budget walk answers best effort, honestly", () => {
  // The defect this pins: a completion popup DROPS a late answer entirely, so
  // an over-budget query used to show an empty list where a partial one would
  // do. The deadline trades completeness for an answer; truncated is what
  // keeps that trade from being mistaken for full coverage.
  function mkWideRoot(name: string, files: number) {
    const root = join(TMP, name);
    mkdirSync(join(root, "deep"), { recursive: true });
    for (let i = 0; i < files; i++) writeFileSync(join(root, "deep", `f${String(i).padStart(4, "0")}.md`), "");
    return root;
  }

  it("a deadline already past stops the walk before it collects, and attests truncated", async () => {
    const root = mkWideRoot("deadline-past", 20);
    const ws = new Workspace([root]);
    const full = await find("md", { workspace: ws });
    expect(pathsOf(full)).toHaveLength(20);
    expect(full.truncated).toBe(false); // the caps alone would have covered it
    // Caps that WOULD have cut nothing: only the deadline can stop this walk.
    const cut = await find("md", { workspace: ws, caps: { ...CAPS, deadline: Date.now() - 1 } });
    expect(pathsOf(cut)).toEqual([]);
    expect(cut.truncated).toBe(true);
    expect(cut.error).toBeUndefined(); // best effort, not a refusal
  });

  it("a deadline the walk beats leaves the answer byte-identical to no deadline", async () => {
    const root = mkWideRoot("deadline-idle", 20);
    const ws = new Workspace([root]);
    const withDeadline = await find("md", { workspace: ws, caps: { ...CAPS, deadline: Date.now() + 60_000 } });
    const without = await find("md", { workspace: ws });
    expect(withDeadline.matches).toEqual(without.matches);
    expect(withDeadline.truncated).toBe(false);
  });

  it("a deadline mid-walk keeps the prefix it collected and says so", async () => {
    // Two dirs, because the cut DISCARDS the directory it lands in: with
    // every file in one dir a mid-walk cut can only ever keep []. Split,
    // dir one completes before the cut lands in dir two, so the kept rows
    // are a real, non-empty prefix of the full order.
    // The cut is placed by an injected counting clock, not the wall clock:
    // a real 5ms deadline cannot guarantee a mid-walk cut on any machine
    // (fast box: no cut at all, truncated stays false; loaded box under
    // coverage: the whole test outlives its timeout). The clock reads 0
    // until CUT_AT dirents have been checked, then the deadline is met
    // forever. Calls are one per dirent in the listing loop: 2 root dirs
    // + 50 dir-one files = 52, so CUT_AT=62 cuts dir two's 11th dirent.
    const root = join(TMP, "deadline-mid");
    mkdirSync(join(root, "adir"), { recursive: true });
    mkdirSync(join(root, "bdir"), { recursive: true });
    for (let i = 0; i < 50; i++) writeFileSync(join(root, "adir", `f${String(i).padStart(3, "0")}.md`), "");
    for (let i = 0; i < 500; i++) writeFileSync(join(root, "bdir", `f${String(i).padStart(3, "0")}.md`), "");
    const ws = new Workspace([root]);
    const CUT_AT = 62;
    let calls = 0;
    const now = () => ((calls += 1) <= CUT_AT ? 0 : 1);
    const caps: FileSearchCaps = { maxResults: 100_000, maxScanned: 100_000, maxDepth: 8, deadline: 1 };
    const cut = await find("md", { workspace: ws, now, caps });
    const full = await find("md", { workspace: ws, caps: { ...CAPS, maxResults: 100_000, maxScanned: 100_000 } });
    expect(full.matches).toHaveLength(550);
    expect(full.truncated).toBe(false);
    expect(cut.truncated).toBe(true);
    const kept = pathsOf(cut);
    expect(kept.length).toBeGreaterThan(0); // a real prefix, never the vacuous empty one
    expect(kept.length).toBeLessThan(550);
    // What it kept is a real PREFIX of the full order, never a re-ordered slice.
    expect(kept).toEqual(pathsOf(full).slice(0, kept.length));
  });
});
