// The shared diff util: the algorithm every kind "diff" display part renders
// from (the webui's gutters and the terminal's ANSI block both call in here,
// so the numbering contract is pinned once, here), plus the gutter-mark engine
// `diffLineStatuses` (line model in its docstring; the git parity suite below
// is its machine authority). The webui's own DOM/posture suite lives in
// tests/extensions/webui-tool-block.test.tsx.

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOnlyDiffLines, computeDiffLines, MAX_DIFF_LINES, diffLineStatuses, diffStat } from "@utils/diff.ts";
import type { GutterMark } from "@utils/diff.ts";

describe("computeDiffLines", () => {
  it("trims the common prefix/suffix and bookends the change with one context row per side", () => {
    expect(computeDiffLines("a\nb\nc\nd", "a\nB\nc\nd")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "add", text: "B", newNo: 2 },
      { kind: "ctx", text: "c", oldNo: 3, newNo: 3 },
    ]);
  });

  it("numbers a pure insertion on the new side only and a deletion on the old side only", () => {
    expect(computeDiffLines("a\nd", "a\nb\nc\nd")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "add", text: "b", newNo: 2 },
      { kind: "add", text: "c", newNo: 3 },
      { kind: "ctx", text: "d", oldNo: 2, newNo: 4 },
    ]);
    expect(computeDiffLines("a\nb\nc\nd", "a\nd")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "del", text: "c", oldNo: 3 },
      { kind: "ctx", text: "d", oldNo: 4, newNo: 2 },
    ]);
  });

  it("shifts both gutters by fileStartLine so the numbers read the file, not the snippet", () => {
    expect(computeDiffLines("a\nb\nc", "a\nB\nc", undefined, 41)).toEqual([
      { kind: "ctx", text: "a", oldNo: 41, newNo: 41 },
      { kind: "del", text: "b", oldNo: 42 },
      { kind: "add", text: "B", newNo: 42 },
      { kind: "ctx", text: "c", oldNo: 43, newNo: 43 },
    ]);
    // A non-positive or fractional start is no fact at all: snippet numbering
    // stands (a fake offset beats nothing only in the direction of a lie).
    expect(computeDiffLines("a\nb", "a\nB", undefined, 0)[1]).toEqual({ kind: "del", text: "b", oldNo: 2 });
    expect(computeDiffLines("a\nb", "a\nB", undefined, 2.5)[1]).toEqual({ kind: "del", text: "b", oldNo: 2 });
    // A replacement of differing length shifts the two sides apart: one line
    // out, two in, so the trailing context reads a different number per gutter.
    expect(computeDiffLines("a\nb\nc", "a\nB1\nB2\nc", undefined, 10)).toEqual([
      { kind: "ctx", text: "a", oldNo: 10, newNo: 10 },
      { kind: "del", text: "b", oldNo: 11 },
      { kind: "add", text: "B1", newNo: 11 },
      { kind: "add", text: "B2", newNo: 12 },
      { kind: "ctx", text: "c", oldNo: 12, newNo: 13 },
    ]);
  });

  it("caps each side and says how much it dropped on the placeholder", () => {
    const oldT = Array.from({ length: 20 }, (_, i) => `o${i}`).join("\n");
    const newT = Array.from({ length: 20 }, (_, i) => `n${i}`).join("\n");
    const lines = computeDiffLines(oldT, newT, 5);
    expect(lines.filter((l) => l.kind === "del")).toHaveLength(5);
    expect(lines.filter((l) => l.kind === "add")).toHaveLength(5);
    const info = lines.filter((l) => l.kind === "info");
    expect(info).toHaveLength(2);
    expect(info.map((l) => l.elided)).toEqual([15, 15]);
    // The placeholder's own copy is hunk-header flavor ("… N more removed").
    expect(info[0]!.text).toContain("15 more removed");
    expect(info[1]!.text).toContain("15 more added");
    // Placeholders are not lines: they carry no gutter number and no stat.
    expect(info.every((l) => l.oldNo === undefined && l.newNo === undefined)).toBe(true);
    expect(diffStat(lines)).toEqual({ add: 5, del: 5 });
  });

  it("defaults to the shared MAX_DIFF_LINES per side, and honors an explicit cap override", () => {
    expect(MAX_DIFF_LINES).toBe(300);
    const big = Array.from({ length: 400 }, (_, i) => `n${i}`).join("\n");
    const capped = computeDiffLines("base", big);
    expect(capped.filter((l) => l.kind === "add")).toHaveLength(300);
    expect(capped.some((l) => l.kind === "info")).toBe(true);
    // Explicit: a sink that bounds the render another way can ask for it all.
    const all = computeDiffLines("base", big, Number.POSITIVE_INFINITY);
    expect(all.filter((l) => l.kind === "add")).toHaveLength(400);
    expect(all.some((l) => l.kind === "info")).toBe(false);
    expect(diffStat(all)).toEqual({ add: 400, del: 1 });
  });

  it("reports an identical pair as no change rows at all", () => {
    expect(computeDiffLines("same\ntext", "same\ntext").filter((l) => l.kind !== "ctx")).toEqual([]);
  });
});

describe("addOnlyDiffLines", () => {
  it("renders every written line as an add, numbered from a positive integer addStart", () => {
    expect(addOnlyDiffLines("one\ntwo", 1)).toEqual({
      lines: [
        { kind: "add", text: "one", newNo: 1 },
        { kind: "add", text: "two", newNo: 2 },
      ],
      elided: 0,
    });
    // An append lands after content of unknown length: no addStart, no rail.
    expect(addOnlyDiffLines("one\ntwo").lines).toEqual([
      { kind: "add", text: "one" },
      { kind: "add", text: "two" },
    ]);
  });

  it("numbers nothing for a non-positive or fractional addStart (no fake 1..N)", () => {
    for (const bad of [0, -3, 2.5, Number.NaN]) {
      expect(addOnlyDiffLines("a\nb", bad).lines.every((l) => l.newNo === undefined)).toBe(true);
    }
  });

  it("keeps the house line idiom: split on \\n only, so \\r rides inside and a trailing \\n adds an empty row", () => {
    expect(addOnlyDiffLines("a\r\nb").lines.map((l) => l.text)).toEqual(["a\r", "b"]);
    expect(addOnlyDiffLines("a\n").lines.map((l) => l.text)).toEqual(["a", ""]);
  });

  it("caps the rail and reports what fell off", () => {
    const body = Array.from({ length: 47 }, (_, i) => `line ${i}`).join("\n");
    const { lines, elided } = addOnlyDiffLines(body, undefined, 20);
    expect(lines).toHaveLength(20);
    expect(elided).toBe(27);
    expect(lines[19]!.text).toBe("line 19");
  });

  it("treats a zero cap as no rows and an infinite cap as everything", () => {
    expect(addOnlyDiffLines("a\nb\nc", 1, 0)).toEqual({ lines: [], elided: 3 });
    expect(addOnlyDiffLines("a\nb\nc", 1, Number.POSITIVE_INFINITY).lines).toHaveLength(3);
  });
});

describe("diffStat", () => {
  it("counts change rows only, never the placeholders", () => {
    expect(diffStat(computeDiffLines("a\nb\nc", "a\nB\nC\nc"))).toEqual({ add: 2, del: 1 });
    expect(diffStat(computeDiffLines("x", "x"))).toEqual({ add: 0, del: 0 });
    const capped = computeDiffLines("x", Array.from({ length: 12 }, (_, i) => `n${i}`).join("\n"), 5);
    expect(diffStat(capped)).toEqual({ add: 5, del: 1 });
  });
});

describe("diffLineStatuses", () => {
  // Line model (the whole-file gutter contract): the diff runs on
  // lines-with-terminators, so "b" and "b\n" are different lines; the returned
  // array is indexed by the house split (newText.split("\n")), and its phantom
  // final row carries only a deleted-before anchor, never added/modified.
  it("marks an insertion `added` and leaves every other row (incl. the phantom) null", () => {
    expect(diffLineStatuses("a\nb\nc\n", "a\nb\nNEW\nc\n")).toEqual([null, null, "added", null, null]);
    expect(diffLineStatuses("a\nb\nc\n", "NEW\na\nb\nc\n")).toEqual(["added", null, null, null, null]);
    expect(diffLineStatuses("a\nb\nc\n", "a\nb\nc\nNEW\n")).toEqual([null, null, null, "added", null]);
  });

  it("marks a content change `modified`", () => {
    expect(diffLineStatuses("a\nb\nc\n", "a\nB\nc\n")).toEqual([null, "modified", null, null]);
  });

  it("anchors deletions as zero-width `deleted-before` marks: top, middle, and EOF", () => {
    // Top of file: the anchor sits on row 0 (the unified `+0,0` posture).
    expect(diffLineStatuses("a\nb\nc\n", "b\nc\n")).toEqual(["deleted-before", null, null]);
    // Middle: between new lines 1 and 2 (the `+1,0` posture).
    expect(diffLineStatuses("a\nb\nc\n", "a\nc\n")).toEqual([null, "deleted-before", null]);
    // EOF: the phantom row carries the anchor (the `+2,0` posture, and the
    // reason the phantom row exists in this array at all).
    expect(diffLineStatuses("a\nb\nc\n", "a\nb\n")).toEqual([null, null, "deleted-before"]);
    // Without the phantom there is no EOF anchor to speak of: dropping the
    // last line's terminator modifies the last real line ("b\n" != "b").
    expect(diffLineStatuses("a\nb\nc", "a\nb")).toEqual([null, "modified"]);
  });

  it("treats a trailing-newline-only edit as a modification of the last real line (never an added phantom row)", () => {
    // "b" and "b\n" are different lines, so the mark lands on the real line,
    // the phantom row (index 2) stays null.
    expect(diffLineStatuses("a\nb", "a\nb\n")).toEqual([null, "modified", null]);
    expect(diffLineStatuses("a\nb\n", "a\nb")).toEqual([null, "modified"]);
    expect(diffLineStatuses("a\nb\nc", "a\nb\nc\n")).toEqual([null, null, "modified", null]);
  });

  it("marks every row of a both-sides region `modified` (git's -U0: +B,0 only for a pure delete)", () => {
    expect(diffLineStatuses("a\nb\n", "x\ny\n")).toEqual(["modified", "modified", null]);
    // One run of two deletes replaced by three lines: all three rows modified.
    expect(diffLineStatuses("a\nb\nc\nd\n", "a\nX\nB\nY\nd\n")).toEqual([null, "modified", "modified", "modified", null, null]);
  });

  it("handles the empty extremes: empty-vs-empty, emptied file, content from empty", () => {
    expect(diffLineStatuses("", "")).toEqual([null]);
    expect(diffLineStatuses("a\nb\n", "")).toEqual(["deleted-before"]);
    expect(diffLineStatuses("", "a\n")).toEqual(["added", null]);
    expect(diffLineStatuses("a", "")).toEqual(["deleted-before"]);
  });

  it("returns all-null for an identical pair and keeps the house row count exactly", () => {
    for (const text of ["a\nb\nc\n", "a\nb", "", "\n", "solo"]) {
      expect(diffLineStatuses(text, text)).toEqual(new Array(text.split("\n").length).fill(null));
    }
  });

  it("degrades to a coarse all-modified middle past the frontier budget, never a hang", () => {
    // Alternating keep/replace over 400 pairs: edit distance 800, past the
    // budget on purpose. The precise shape would null out every keep row; the
    // degraded answer marks the whole middle. The prefix row c0 (trimmed
    // before the search) and the phantom row stay honest nulls.
    const oldT = Array.from({ length: 400 }, (_, i) => `c${i}\nx${i}\n`).join("");
    const newT = Array.from({ length: 400 }, (_, i) => `c${i}\ny${i}\n`).join("");
    const marks = diffLineStatuses(oldT, newT);
    expect(marks).toHaveLength(801);
    expect(marks[0]).toBe(null);
    expect(marks.slice(1, 800).every((m) => m === "modified")).toBe(true);
    expect(marks[800]).toBe(null);
  });

  it("measures the budget in edit distance, not file size: a big cheap diff stays precise", () => {
    const base = Array.from({ length: 8000 }, (_, i) => `line ${i}`).join("\n");
    const edited = base.replace("line 4000", "LINE four thousand");
    const marks = diffLineStatuses(base + "\n", edited + "\n");
    expect(marks.filter((m) => m === "modified")).toEqual(["modified"]);
    expect(marks.indexOf("modified")).toBe(4000);
  });
});

// The machine authority: same file pair through REAL git in a temp repo, and
// the gutter marks must agree with `git diff HEAD --no-ext-diff --no-textconv
// -U0` hunk headers (git's grammar: counts omitted when 1, `+B,0` =
// the deleted anchor after new line B with B=0 for top of file, `@@ -0,0 +A,K
// @@` for a pure add). With the HEAD rev: a no-rev diff is worktree-vs-index.
// When our implementation disagrees with git on a common shape, the
// implementation is wrong; the oracle never moves.
const gitSuite = Bun.which("git") !== null ? describe : describe.skip;

const tmpRoots: string[] = [];
afterAll(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
});

// User/global config out of the picture (autocrlf, diff.external, textconv
// attributes): the oracle compares line bytes, nothing else. Identity via -c.
const GIT_ENV = { ...process.env, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function commitAll(cwd: string, message: string): void {
  git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", message);
}

/**
 * `git diff -U0` hunk headers -> the gutter marks git claims, on the same line
 * model `diffLineStatuses` documents (house rows, clamped EOF anchor).
 */
function marksFromHunkHeaders(patch: string, newText: string): (GutterMark | null)[] {
  const rows = newText.split("\n");
  const marks: (GutterMark | null)[] = new Array(rows.length).fill(null);
  for (const line of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!h) continue; // body lines and the funcname suffix ride past the grammar
    const n = h[2] === undefined ? 1 : Number(h[2]);
    const b = Number(h[3]);
    const k = h[4] === undefined ? 1 : Number(h[4]);
    if (k === 0) marks[Math.min(b, rows.length - 1)] = "deleted-before";
    else for (let i = b - 1; i < Math.min(b - 1 + k, rows.length); i++) marks[i] = n === 0 ? "added" : "modified";
  }
  return marks;
}

function expectParityWithGit(tag: string, baseText: string, worktreeText: string): void {
  const dir = mkdtempSync(join(tmpdir(), `diff-parity-${tag}-`));
  tmpRoots.push(dir);
  git(dir, "init", "-b", "main");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "seed");
  writeFileSync(join(dir, "f"), baseText);
  git(dir, "add", "f");
  commitAll(dir, "baseline");
  writeFileSync(join(dir, "f"), worktreeText);
  const patch = git(dir, "diff", "HEAD", "--no-ext-diff", "--no-textconv", "-U0", "--", "f");
  const headBlob = git(dir, "show", "HEAD:f");
  expect(diffLineStatuses(headBlob, worktreeText)).toEqual(marksFromHunkHeaders(patch, worktreeText));
}

gitSuite("diffLineStatuses vs real git -U0 hunk headers", () => {
  const shapes: [string, string, string][] = [
    ["single-add", "alpha\nbravo\ncharlie\n", "alpha\nbravo\nNEW\ncharlie\n"],
    ["single-add-top", "alpha\nbravo\ncharlie\n", "NEW\nalpha\nbravo\ncharlie\n"],
    ["single-modify", "alpha\nbravo\ncharlie\n", "alpha\nBRAVO\ncharlie\n"],
    ["delete-first", "alpha\nbravo\ncharlie\n", "bravo\ncharlie\n"],
    ["delete-middle", "alpha\nbravo\ncharlie\n", "alpha\ncharlie\n"],
    ["delete-last", "alpha\nbravo\ncharlie\n", "alpha\nbravo\n"],
    ["delete-last-no-newline", "alpha\nbravo\ncharlie", "alpha\nbravo\n"],
    ["drop-trailing-newline-and-last-line", "alpha\nbravo\ncharlie", "alpha\nbravo"],
    ["delete-only-line-no-newline", "alpha", ""],
    ["trailing-newline-only", "alpha\nbravo", "alpha\nbravo\n"],
    ["drop-trailing-newline", "alpha\nbravo\n", "alpha\nbravo"],
    ["add-trailing-newline-keeps-edit", "alpha\nbravo\ncharlie", "alpha\nbravo\ncharlie\nNEW\n"],
    ["file-emptied", "alpha\nbravo\ncharlie\n", ""],
    ["multi-hunk-modify", "a\nb\nc\nd\ne\nf\ng\n", "a\nB\nc\nd\ne\nF\ng\n"],
    ["multi-hunk-deletes", "a\nb\nc\nd\ne\nf\ng\nh\n", "b\nd\nf\ng\nh\n"],
    ["both-sides-region", "a\nb\nc\nd\n", "a\nX\nB\nY\nd\n"],
    ["replace-everything", "a\nb\n", "x\ny\n"],
    ["crlf-modify", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"],
    ["crlf-add", "a\r\nb\r\n", "a\r\nNEW\r\nb\r\n"],
    ["crlf-drop-trailing-newline", "a\r\nb\r\n", "a\r\nb"],
  ];
  for (const [tag, before, after] of shapes) {
    it(`agrees with git on the ${tag} shape`, () => {
      expectParityWithGit(tag, before, after);
    });
  }
});
