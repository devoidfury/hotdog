// Porcelain v2 (-z) parser goldens for the git-status extension. Fixtures
// are byte-exact what the shipped spawn emits:
//   git status --porcelain=v2 -z --untracked-files=all --no-renames
// written with escaped \u0000 separators (tracked source forbids raw NUL).
// No git binary needed: this file pins the parse contract (record dispatch,
// fixed field counts, path-after-last-boundary, the seven conflict codes,
// per-file untracked records, the ignore of ALL # headers -- there is no
// branch header in this posture -- and unknown-record tolerance) and the XY
// fold precedence (an unstaged worktree change wins the tone).
//
// --no-renames consequences pinned here: no type-2 records exist, so a
// staged rename reads as delete + add and the R/C letters never fold;
// --untracked-files=all means "?" records are files only -- a "? dir/"
// entry never appears (directory badges are derived client-side).
import { describe, expect, test } from "bun:test";
import { foldXy, parsePorcelainV2 } from "@experimental/git-status/porcelain.ts";

const NUL = "\u0000";

/** 40 hex chars, distinguishable per seed. */
function oid(seed: string): string {
  const base = seed.padEnd(8, "0").slice(0, 8);
  return (base.repeat(5)).slice(0, 40);
}
const H1 = oid("aaaa1111");
const I1 = oid("bbbb2222");
const ZERO = "0".repeat(40);

/** Join records the way git does: every record NUL-terminated. */
function out(...records: string[]): string {
  return records.join(NUL) + NUL;
}

/** `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` */
function rec1(xy: string, path: string, opts: { hH?: string; hI?: string; sub?: string } = {}): string {
  return `1 ${xy} ${opts.sub ?? "N..."} 100644 100644 100644 ${opts.hH ?? H1} ${opts.hI ?? I1} ${path}`;
}

/** `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>` */
function recU(xy: string, path: string): string {
  return `u ${xy} N... 100644 100644 100644 100644 ${oid("cc11")} ${oid("dd22")} ${oid("ee33")} ${path}`;
}

describe("foldXy (XY -> glyph + tone precedence)", () => {
  test("unchanged side dots fold per side", () => {
    expect(foldXy("..")).toBeNull();
    expect(foldXy("M.")).toEqual({ g: "M", t: "staged" });
    expect(foldXy(".M")).toEqual({ g: "M", t: "modified" });
    expect(foldXy("A.")).toEqual({ g: "A", t: "added" });
    expect(foldXy("D.")).toEqual({ g: "D", t: "deleted" });
    expect(foldXy(".D")).toEqual({ g: "D", t: "deleted" });
  });

  test("an unstaged worktree change wins the tone", () => {
    // MM: staged AND unstaged modification -> the worktree tone, not staged.
    expect(foldXy("MM")).toEqual({ g: "M", t: "modified" });
    // AM: staged add edited in the worktree -> M modified (gutter arms).
    expect(foldXy("AM")).toEqual({ g: "M", t: "modified" });
  });

  test("worktree deletion wins over a staged counterpart", () => {
    expect(foldXy("AD")).toEqual({ g: "D", t: "deleted" });
    expect(foldXy("MD")).toEqual({ g: "D", t: "deleted" });
  });

  test("type change rides the modified tone on either side", () => {
    expect(foldXy("T.")).toEqual({ g: "T", t: "modified" });
    expect(foldXy(".T")).toEqual({ g: "T", t: "modified" });
  });

  test("R/C letters never fold: --no-renames means a staged rename is D + A", () => {
    // The generic fallback keeps any unknown letter an honest modified
    // badge; the shipped spawn never produces R or C in the first place.
    expect(foldXy("R.")).toEqual({ g: "R", t: "modified" });
    expect(foldXy("C.")).toEqual({ g: "C", t: "modified" });
  });
});

describe("parsePorcelainV2: type-1 records", () => {
  test("staged-only takes the staged tone; worktree changes take modified", () => {
    const s = parsePorcelainV2(out(rec1("M.", "src/a.ts", { hH: H1 })), 100);
    expect(s.entries).toEqual([{ p: "src/a.ts", g: "M", t: "staged", h: H1 }]);
    expect(parsePorcelainV2(out(rec1(".M", "b.ts")), 100).entries).toEqual([
      { p: "b.ts", g: "M", t: "modified", h: H1 },
    ]);
    // MM: the worktree side wins the tone.
    expect(parsePorcelainV2(out(rec1("MM", "x.ts")), 100).entries).toEqual([
      { p: "x.ts", g: "M", t: "modified", h: H1 },
    ]);
  });

  test("h rides only when the file exists in HEAD (zero oid = no gutter)", () => {
    const s = parsePorcelainV2(out(rec1("A.", "fresh.ts", { hH: ZERO })), 100);
    // toEqual pins the ABSENCE of h on the whole entry.
    expect(s.entries).toEqual([{ p: "fresh.ts", g: "A", t: "added" }]);
  });

  test("submodule records fold from the sub field, XY noise ignored", () => {
    const s = parsePorcelainV2(out(rec1("..", "vendor/lib", { sub: "SMU.", hH: oid("5ab0") })), 100);
    expect(s.entries).toEqual([{ p: "vendor/lib", g: "S", t: "submodule" }]);
  });

  test("paths are everything after the last field boundary: spaces, quotes, backslash, unicode, newline", () => {
    const paths = [
      "src/a b.ts", // inner spaces
      " leading-space.ts", // git emits two spaces before such paths
      'quo"te.txt',
      "back\\slash.txt",
      "ünïcode/ファイル.txt",
      "line1\nline2.ts", // legal on POSIX; the reason -z exists
    ];
    const s = parsePorcelainV2(out(...paths.map((p) => rec1("M.", p))), 100);
    expect(s.entries.map((e) => e.p)).toEqual(paths);
  });

  test("untracked records take U/untracked; -uall lists files individually", () => {
    // --untracked-files=all: every new file its own record; a "? dir/"
    // entry does not exist in this posture (dir badges are derived).
    const s = parsePorcelainV2(out("? fresh.ts", "? dir/a b.txt", "? dir/deep/inner.txt"), 100);
    expect(s.entries).toEqual([
      { p: "fresh.ts", g: "U", t: "untracked" },
      { p: "dir/a b.txt", g: "U", t: "untracked" },
      { p: "dir/deep/inner.txt", g: "U", t: "untracked" },
    ]);
  });

  test("ignored (!) records never appear; unknown record kinds are ignored", () => {
    const s = parsePorcelainV2(out("! ignored.txt", "3 bogus fields path", rec1(".M", "keep.ts")), 100);
    expect(s.entries).toEqual([{ p: "keep.ts", g: "M", t: "modified", h: H1 }]);
  });

  test("a staged rename under --no-renames is exactly delete + add", () => {
    // What git emits for `git mv a b` once rename detection is off: D of
    // the old path (its HEAD oid rides, so the old file's gutter base
    // stands until it goes clean) and A of the new (zeros hH: absent from
    // HEAD, no gutter).
    const s = parsePorcelainV2(
      out(
        rec1("D.", "old.ts", { hH: oid("d31d"), hI: ZERO }),
        rec1("A.", "new.ts", { hH: ZERO, hI: oid("a2e2") }),
      ),
      100,
    );
    expect(s.entries).toEqual([
      { p: "old.ts", g: "D", t: "deleted", h: oid("d31d") },
      { p: "new.ts", g: "A", t: "added" },
    ]);
  });

  test("an unstaged mv is .D + ?, same shape as staged (never an R)", () => {
    const s = parsePorcelainV2(out(rec1(".D", "moved-away.ts", { hH: oid("d31d") }), "? moved-into.ts"), 100);
    expect(s.entries).toEqual([
      { p: "moved-away.ts", g: "D", t: "deleted", h: oid("d31d") },
      { p: "moved-into.ts", g: "U", t: "untracked" },
    ]);
  });
});

describe("parsePorcelainV2: unmerged records", () => {
  test("the seven conflict codes all fold to !/conflict with no gutter base", () => {
    const codes = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];
    const s = parsePorcelainV2(out(...codes.map((c, i) => recU(c, `c${i}.ts`))), 100);
    expect(s.entries).toEqual(
      codes.map((_, i) => ({ p: `c${i}.ts`, g: "!", t: "conflict" })),
    );
    for (const e of s.entries) expect("h" in e).toBe(false);
  });

  test("conflict codes on a type-1 record still badge ! (defensive fold)", () => {
    const s = parsePorcelainV2(out(rec1("UU", "weird.ts")), 100);
    expect(s.entries).toEqual([{ p: "weird.ts", g: "!", t: "conflict" }]);
  });
});

describe("parsePorcelainV2: headers are ignored", () => {
  test("no branch header exists without --branch; any # record is ignored", () => {
    // A stray branch header (an older git, a hand-fed fixture) must not
    // leak anywhere: the parser's whole header posture is "ignore #".
    const s = parsePorcelainV2(
      out(
        "# branch.oid " + oid("head0000"),
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +2 -3",
        rec1(".M", "a.ts"),
      ),
      100,
    );
    expect(s.entries).toEqual([{ p: "a.ts", g: "M", t: "modified", h: H1 }]);
    expect(s.truncated).toBe(false);
    expect(s).toEqual({ entries: s.entries, truncated: false });
  });

  test("record order is undefined: unknown headers after data are skipped, entries stay", () => {
    const s = parsePorcelainV2(out("? a.txt", "# branch.head main", "# stash 3"), 100);
    expect(s.entries.length).toBe(1);
  });
});

describe("parsePorcelainV2: overflow cap", () => {
  function many(n: number): string[] {
    return Array.from({ length: n }, (_, i) => rec1("M.", `f${i}.ts`));
  }

  test("cap keeps the first N entries and flips truncated", () => {
    const s = parsePorcelainV2(out(...many(5)), 2);
    expect(s.entries.length).toBe(2);
    expect(s.entries[0]?.p).toBe("f0.ts");
    expect(s.truncated).toBe(true);
  });

  test("at or under the cap: no truncation flag", () => {
    expect(parsePorcelainV2(out(...many(2)), 2).truncated).toBe(false);
    expect(parsePorcelainV2(out(...many(1)), 2).truncated).toBe(false);
  });

  test("under --no-renames one line is exactly one entry: the cap is exact", () => {
    // The rename-straddling overshoot (a type-2 line publishing two
    // entries) is structurally impossible in this posture.
    const records = [...Array.from({ length: 2 }, (_, i) => `? f${i}.ts`), "? after.ts"];
    const s = parsePorcelainV2(out(...records), 2);
    expect(s.entries.length).toBe(2);
    expect(s.truncated).toBe(true);
  });
});

describe("parsePorcelainV2: degenerate input", () => {
  test("empty output parses to an empty status", () => {
    const s = parsePorcelainV2("", 100);
    expect(s.entries).toEqual([]);
    expect(s.truncated).toBe(false);
  });

  test("malformed short records are skipped, never crash", () => {
    const s = parsePorcelainV2(out("1 M.", rec1(".M", "ok.ts")), 100);
    expect(s.entries).toEqual([{ p: "ok.ts", g: "M", t: "modified", h: H1 }]);
  });
});
