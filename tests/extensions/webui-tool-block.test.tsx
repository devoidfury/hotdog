/// <reference lib="dom.iterable" />
// Unit tests for the webui tool block: header summary fallback, args
// pretty/raw, diff computation, the display-DSL posture matrix (file / diff /
// prose / code / generic), and the tokenizer highlight seam. DOM behavior
// runs through the preloaded dom-helper environment (bunfig preload), which
// is how message-list drives real mounts and clicks.

import { describe, it, expect } from "bun:test";
import {
  argsSummary,
  computeDiffLines,
  diffStat,
  fileSummary,
  genericResultSummary,
  codeRuns,
  fileCodeRuns,
  fileLang,
  proseHtml,
  splitPath,
  metaFacts,
  ToolBlock,
  ToolBlockController,
  MAX_INLINE_DIFF_LINES,
  MAX_DIFF_LINES,
  RESULT_PREVIEW_CHARS,
  FILE_RENDER_CAP_CHARS,
  FOLD_PREVIEW_CHARS,
  type ToolDisplayWire,
} from "@extensions/webui/ui/chat/tool-block.tsx";
import { renderToString, type DomNode } from "@utils/jsx";
import { registerFileLinkClicks } from "@extensions/webui/ui/chat/file-links.ts";

describe("argsSummary", () => {
  it("reduces path args to the basename", () => {
    expect(argsSummary('{"path":"src/deep/nested/file.ts","offset":10}')).toBe("file.ts");
    expect(argsSummary(JSON.stringify({ file_path: "a\\b\\c.md" }))).toBe("c.md");
  });

  it("flattens command/pattern args to one line", () => {
    expect(argsSummary('{"command":"ls -la\\n  | grep x"}')).toBe("ls -la | grep x");
    expect(argsSummary('{"pattern":"TODO: fix"}')).toBe("TODO: fix");
  });

  it("falls back to any string value, then key names, then the raw first line", () => {
    expect(argsSummary('{"alpha":"beta"}')).toBe("beta");
    expect(argsSummary('{"count":3,"mode":null}')).toBe("{count, mode}");
    expect(argsSummary("not json at all")).toBe("not json at all");
    expect(argsSummary("{}")).toBe("");
  });

  it("truncates long values", () => {
    const summary = argsSummary(JSON.stringify({ command: "x".repeat(200) }));
    expect(summary.length).toBeLessThanOrEqual(81); // 80 + ellipsis
  });
});

describe("computeDiffLines", () => {
  // Numbering is the GitHub body's reason to exist, so every shape of change
  // is pinned exact: the two gutters must never agree on a row that only
  // exists on one side.
  it("trims common prefix/suffix and shows one context line per side", () => {
    const lines = computeDiffLines("a\nb\nc\nd", "a\nB\nc\nd");
    expect(lines).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "add", text: "B", newNo: 2 },
      { kind: "ctx", text: "c", oldNo: 3, newNo: 3 },
    ]);
  });

  it("renders an insertion as add-only (no bogus del/add pairing)", () => {
    const lines = computeDiffLines("a\nd", "a\nb\nc\nd");
    expect(lines.filter((l) => l.kind === "del")).toHaveLength(0);
    expect(lines.filter((l) => l.kind === "add").map((l) => l.text)).toEqual(["b", "c"]);
  });

  it("numbers a pure insertion on the NEW side only", () => {
    expect(computeDiffLines("a\nd", "a\nb\nc\nd")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "add", text: "b", newNo: 2 },
      { kind: "add", text: "c", newNo: 3 },
      // The trailing context row numbers differently per side: old line 2 is
      // new line 4 after the insertion.
      { kind: "ctx", text: "d", oldNo: 2, newNo: 4 },
    ]);
  });

  it("numbers a pure deletion on the OLD side only", () => {
    expect(computeDiffLines("a\nb\nc\nd", "a\nd")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "del", text: "c", oldNo: 3 },
      { kind: "ctx", text: "d", oldNo: 4, newNo: 2 },
    ]);
  });

  it("numbers an in-place change so the del and the add sit on one number", () => {
    expect(computeDiffLines("a\nb\nc", "a\nB\nc")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "add", text: "B", newNo: 2 },
      { kind: "ctx", text: "c", oldNo: 3, newNo: 3 },
    ]);
  });

  it("numbers a both-changed middle (context rows bookend one del-then-add block)", () => {
    // Prefix/suffix trimming keeps a single changed middle: old 2..4 against
    // new 2..4, bookended by line 1 on both sides and old 5 / new 5 after it.
    expect(computeDiffLines("a\nb\nc\nd\ne", "a\nB\nc\nD\ne")).toEqual([
      { kind: "ctx", text: "a", oldNo: 1, newNo: 1 },
      { kind: "del", text: "b", oldNo: 2 },
      { kind: "del", text: "c", oldNo: 3 },
      { kind: "del", text: "d", oldNo: 4 },
      { kind: "add", text: "B", newNo: 2 },
      { kind: "add", text: "c", newNo: 3 },
      { kind: "add", text: "D", newNo: 4 },
      { kind: "ctx", text: "e", oldNo: 5, newNo: 5 },
    ]);
  });

  it("numbers nothing at the start of the file (no leading context exists)", () => {
    expect(computeDiffLines("a\nb", "A\nb")).toEqual([
      { kind: "del", text: "a", oldNo: 1 },
      { kind: "add", text: "A", newNo: 1 },
      { kind: "ctx", text: "b", oldNo: 2, newNo: 2 },
    ]);
  });

  it("identical texts produce no change lines", () => {
    const lines = computeDiffLines("same\ntext", "same\ntext");
    expect(lines.filter((l) => l.kind !== "ctx")).toHaveLength(0);
  });

  it("caps each side at maxLines with an omitted marker", () => {
    const oldT = Array.from({ length: 20 }, (_, i) => `o${i}`).join("\n");
    const newT = Array.from({ length: 20 }, (_, i) => `n${i}`).join("\n");
    const lines = computeDiffLines(oldT, newT, 5);
    expect(lines.filter((l) => l.kind === "del")).toHaveLength(5);
    expect(lines.filter((l) => l.kind === "add")).toHaveLength(5);
    expect(lines.some((l) => l.text.includes("more removed"))).toBe(true);
    expect(lines.some((l) => l.text.includes("more added"))).toBe(true);
  });

  it("carries no line numbers on the cap placeholders (info rows are not lines)", () => {
    const oldT = Array.from({ length: 20 }, (_, i) => `o${i}`).join("\n");
    const newT = Array.from({ length: 20 }, (_, i) => `n${i}`).join("\n");
    const lines = computeDiffLines(oldT, newT, 5);
    const info = lines.filter((l) => l.kind === "info");
    expect(info).toHaveLength(2);
    expect(info.every((l) => l.oldNo === undefined && l.newNo === undefined)).toBe(true);
    // The rows that did render keep counting from 1 on their own side.
    expect(lines.filter((l) => l.kind === "del").map((l) => l.oldNo)).toEqual([1, 2, 3, 4, 5]);
    expect(lines.filter((l) => l.kind === "add").map((l) => l.newNo)).toEqual([1, 2, 3, 4, 5]);
  });

  it("counts the stat from change rows only", () => {
    expect(diffStat(computeDiffLines("a\nb\nc", "a\nB\nC\nc"))).toEqual({ add: 2, del: 1 });
    expect(diffStat(computeDiffLines("x", "x"))).toEqual({ add: 0, del: 0 });
    // The cap placeholder never counts as an added line.
    const capped = computeDiffLines("x", Array.from({ length: 12 }, (_, i) => `n${i}`).join("\n"), 5);
    expect(diffStat(capped)).toEqual({ add: 5, del: 1 });
  });

  it("keeps the per-side cap constant (huge edits still fold to markers)", () => {
    expect(MAX_DIFF_LINES).toBe(300);
  });
});

describe("splitPath", () => {
  it("cuts at the last separator and keeps both pieces byte-identical", () => {
    expect(splitPath("src/a/b.ts")).toEqual({ dir: "src/a/", base: "b.ts" });
    expect(splitPath("b.ts")).toEqual({ dir: "", base: "b.ts" });
    // Backslash paths split on the normalized separator but slice the ORIGINAL
    // bytes, so dir + base re-joins to exactly what the arg said (and exactly
    // what the copy button puts on the clipboard).
    expect(splitPath("a\\b\\c.ts")).toEqual({ dir: "a\\b\\", base: "c.ts" });
    const weird = "a dir / with /spaces/file name.md";
    const { dir, base } = splitPath(weird);
    expect(base).toBe("file name.md");
    expect(dir + base).toBe(weird);
    // A name-less path (trailing separator) has nothing to emphasize: the whole
    // arg is the primary piece, and no muted prefix is rendered.
    expect(splitPath("dir/")).toEqual({ dir: "", base: "dir/" });
  });
});

describe("fileSummary", () => {
  const spec: ToolDisplayWire = { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" };
  const lines1234 = Array.from({ length: 1234 }, (_, i) => `l${i}`).join("\n");

  it("builds the range form from pathArg/offsetArg/limitArg", () => {
    const args = JSON.stringify({ path: "x/f.ts", offset: 0, limit: 500 });
    expect(fileSummary(args, lines1234, spec)).toBe("f.ts — lines 1–500 of 1234");
  });

  it("shifts the range by the offset and clamps the limit at the end", () => {
    expect(fileSummary(JSON.stringify({ path: "f.ts", offset: 10, limit: 5 }), lines1234, spec)).toBe(
      "f.ts — lines 11–15 of 1234",
    );
    expect(fileSummary(JSON.stringify({ path: "f.ts", offset: 1230 }), lines1234, spec)).toBe(
      "f.ts — lines 1231–1234 of 1234",
    );
    expect(fileSummary(JSON.stringify({ path: "f.ts", offset: 0, limit: 5000 }), lines1234, spec)).toBe(
      "f.ts — lines 1–1234 of 1234",
    );
  });

  it("falls back to the size form when no range args are named or present", () => {
    expect(fileSummary('{"path":"src/a/b/f.ts","offset":10}', "l1\nl2\nl3", { kind: "file", pathArg: "path" })).toBe(
      "f.ts — 3 lines · 8 chars",
    );
    expect(fileSummary('{"path":"f.ts"}', "l1\nl2\nl3", spec)).toBe("f.ts — 3 lines · 8 chars");
    expect(fileSummary('{"path":"f.ts","offset":"x"}', "l1\nl2\nl3", spec)).toBe("f.ts — 3 lines · 8 chars");
    // Empty result: sizes, never a nonsense range over 0 lines.
    expect(fileSummary('{"path":"f.ts","offset":0,"limit":50}', "", spec)).toBe("f.ts — 0 lines · 0 chars");
  });

  it("sizes an args-sourced body (append/overwrite) with no result in sight", () => {
    // The args variant passes the written content as the body bytes: the
    // summary is the content's own size, computed at call time -- a missing
    // result changes nothing (that is the whole point of source: "args").
    const argsSpec: ToolDisplayWire = { kind: "file", source: "args", arg: "content", pathArg: "path" };
    const args = JSON.stringify({ path: "/tmp/notes.md", content: "one\ntwo\nthree" });
    expect(fileSummary(args, "one\ntwo\nthree", argsSpec)).toBe("notes.md — 3 lines · 13 chars");
    expect(fileSummary('{"path":"a/b.md","content":""}', "", argsSpec)).toBe("b.md — 0 lines · 0 chars");
    // Range form stays a result-sourced (read) idea: no offset/limit declared.
    expect(fileSummary(args, "one\ntwo\nthree", spec)).toBe("notes.md — 3 lines · 13 chars");
  });

  it("returns null (skip the part) when the path is missing or not a string", () => {
    expect(fileSummary('{"offset":0}', "x", spec)).toBeNull();
    expect(fileSummary('{"path":42}', "x", spec)).toBeNull();
    expect(fileSummary("not json", "x", spec)).toBeNull();
    expect(fileSummary('{"path":"f.ts"}', "x", { kind: "file" })).toBeNull();
  });
});

describe("genericResultSummary", () => {
  it("collapses ok results to a size line", () => {
    expect(genericResultSummary({ output: "a\nb\nc" })).toBe("result — 3 lines · 5 chars");
    expect(genericResultSummary({ output: "" })).toBe("result — 0 lines · 0 chars");
  });

  it("names error results after their first line", () => {
    expect(genericResultSummary({ error: "bad thing\nstack\ntrace" })).toBe("error — bad thing");
    const long = genericResultSummary({ error: "e".repeat(200) });
    expect(long.length).toBeLessThanOrEqual("error — ".length + 81);
  });
});

describe("codeRuns (shared tokenizer seam)", () => {
  it("maps shell token runs to tok-* classes via @utils/syntax", () => {
    const cmd = 'git add -A && git commit | grep "msg"';
    const runs = codeRuns(cmd, "shell");
    expect(runs).not.toBeNull();
    // Lossless: the runs reproduce the input byte for byte.
    expect(runs!.map((r) => r.text).join("")).toBe(cmd);
    expect(runs!.some((r) => r.cls === "tok-command" && r.text === "git")).toBe(true);
    expect(runs!.some((r) => r.cls === "tok-operator" && r.text === "&&")).toBe(true);
    expect(runs!.some((r) => r.cls === "tok-operator" && r.text === "|")).toBe(true);
    // A quoted word is default text (unstyled), never a command.
    expect(runs!.some((r) => r.cls === null && r.text.includes("msg"))).toBe(true);
    // Adjacent same-class runs coalesce.
    for (let i = 1; i < runs!.length; i++) {
      expect(runs![i - 1]!.cls === runs![i]!.cls && runs![i]!.text !== "" && runs![i - 1]!.text !== "").toBe(false);
    }
  });

  it("returns null for unknown or absent langs (plain <pre> render)", () => {
    expect(codeRuns("fn main() {}", "cobol")).toBeNull();
    expect(codeRuns("a: 1")).toBeNull();
    expect(codeRuns("a: 1", "constructor")).toBeNull();
  });

  it("tokenizes json/css/html through the registry", () => {
    expect(codeRuns('{"a": 1}', "json")).toEqual([
      { cls: "tok-operator", text: "{" },
      { cls: "tok-key", text: '"a"' },
      { cls: "tok-operator", text: ":" },
      { cls: null, text: " " },
      { cls: "tok-number", text: "1" },
      { cls: "tok-operator", text: "}" },
    ]);
    expect(codeRuns("a { b: #fff }", "css")).toEqual([
      { cls: "tok-selector", text: "a" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "{" },
      { cls: null, text: " " },
      { cls: "tok-property", text: "b" },
      { cls: "tok-operator", text: ":" },
      { cls: null, text: " " },
      { cls: "tok-color", text: "#fff" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "}" },
    ]);
    expect(codeRuns('<a href="x">y</a>', "html")).toEqual([
      { cls: "tok-operator", text: "<" },
      { cls: "tok-name", text: "a" },
      { cls: null, text: " " },
      { cls: "tok-attribute", text: "href" },
      { cls: "tok-operator", text: "=" },
      { cls: "tok-string", text: '"x"' },
      { cls: "tok-operator", text: ">" },
      { cls: null, text: "y" },
      { cls: "tok-operator", text: "</" },
      { cls: "tok-name", text: "a" },
      { cls: "tok-operator", text: ">" },
    ]);
  });

  it("tokenizes javascript and typescript through the registry", () => {
    expect(codeRuns("const x = fn(/re/); // c", "javascript")).toEqual([
      { cls: "tok-keyword", text: "const" },
      { cls: null, text: " x " },
      { cls: "tok-operator", text: "=" },
      { cls: null, text: " " },
      { cls: "tok-fn", text: "fn" },
      { cls: "tok-operator", text: "(" },
      { cls: "tok-regexp", text: "/re/" },
      { cls: "tok-operator", text: ");" },
      { cls: null, text: " " },
      { cls: "tok-comment", text: "// c" },
    ]);
    expect(codeRuns("x: Foo = 1", "typescript")).toEqual([
      { cls: "tok-key", text: "x" },
      { cls: "tok-operator", text: ":" },
      { cls: null, text: " " },
      { cls: "tok-type", text: "Foo" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "=" },
      { cls: null, text: " " },
      { cls: "tok-number", text: "1" },
    ]);
  });

  it("tokenizes toml, ini, xml and python through the registry", () => {
    expect(codeRuns('title = "hotdog" # n', "toml")).toEqual([
      { cls: "tok-key", text: "title" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "=" },
      { cls: null, text: " " },
      { cls: "tok-string", text: '"hotdog"' },
      { cls: null, text: " " },
      { cls: "tok-comment", text: "# n" },
    ]);
    expect(codeRuns("[s]\nk=1", "ini")).toEqual([
      { cls: "tok-section", text: "[s]" },
      { cls: null, text: "\n" },
      { cls: "tok-key", text: "k" },
      { cls: "tok-operator", text: "=" },
      { cls: "tok-string", text: "1" },
    ]);
    expect(codeRuns('<a b="c">&amp;</a>', "xml")).toEqual([
      { cls: "tok-operator", text: "<" },
      { cls: "tok-name", text: "a" },
      { cls: null, text: " " },
      { cls: "tok-attribute", text: "b" },
      { cls: "tok-operator", text: "=" },
      { cls: "tok-string", text: '"c"' },
      { cls: "tok-operator", text: ">" },
      { cls: "tok-entity", text: "&amp;" },
      { cls: "tok-operator", text: "</" },
      { cls: "tok-name", text: "a" },
      { cls: "tok-operator", text: ">" },
    ]);
    // Adjacent same-class operator runs merge (codeRuns coalescing).
    expect(codeRuns("def f(): pass", "python")).toEqual([
      { cls: "tok-keyword", text: "def" },
      { cls: null, text: " " },
      { cls: "tok-fn", text: "f" },
      { cls: "tok-operator", text: "():" },
      { cls: null, text: " " },
      { cls: "tok-keyword", text: "pass" },
    ]);
  });

  it("tokenizes c and dockerfile through the registry", () => {
    // Adjacent default runs merge (" x"), and the directive line rides tok-preproc.
    expect(codeRuns("#include <x.h>\nint x;", "c")).toEqual([
      { cls: "tok-preproc", text: "#include <x.h>" },
      { cls: null, text: "\n" },
      { cls: "tok-type", text: "int" },
      { cls: null, text: " x" },
      { cls: "tok-operator", text: ";" },
    ]);
    expect(codeRuns("int main(void) { return 0; } // c", "c")).toEqual([
      { cls: "tok-type", text: "int" },
      { cls: null, text: " " },
      { cls: "tok-fn", text: "main" },
      { cls: "tok-operator", text: "(" },
      { cls: "tok-type", text: "void" },
      { cls: "tok-operator", text: ")" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "{" },
      { cls: null, text: " " },
      { cls: "tok-keyword", text: "return" },
      { cls: null, text: " " },
      { cls: "tok-number", text: "0" },
      { cls: "tok-operator", text: ";" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "}" },
      { cls: null, text: " " },
      { cls: "tok-comment", text: "// c" },
    ]);
    expect(codeRuns("FROM alpine\n# cache\nENV PATH=$P", "dockerfile")).toEqual([
      { cls: "tok-keyword", text: "FROM" },
      { cls: null, text: " alpine\n" },
      { cls: "tok-comment", text: "# cache" },
      { cls: null, text: "\n" },
      { cls: "tok-keyword", text: "ENV" },
      { cls: null, text: " PATH" },
      { cls: "tok-operator", text: "=" },
      { cls: "tok-variable", text: "$P" },
    ]);
  });

  it("tokenizes go, sql and make through the registry", () => {
    // codeRuns coalesces adjacent same-class runs; default rides cls null.
    expect(codeRuns('x := 3 // c\nfmt.Println("hi")', "go")).toEqual([
      { cls: null, text: "x " },
      { cls: "tok-operator", text: ":=" },
      { cls: null, text: " " },
      { cls: "tok-number", text: "3" },
      { cls: null, text: " " },
      { cls: "tok-comment", text: "// c" },
      { cls: null, text: "\nfmt" },
      { cls: "tok-operator", text: "." },
      { cls: "tok-fn", text: "Println" },
      { cls: "tok-operator", text: "(" },
      { cls: "tok-string", text: '"hi"' },
      { cls: "tok-operator", text: ")" },
    ]);
    expect(codeRuns("SELECT COUNT(*) FROM t; -- tail", "sql")).toEqual([
      { cls: "tok-keyword", text: "SELECT" },
      { cls: null, text: " " },
      { cls: "tok-fn", text: "COUNT" },
      { cls: null, text: "(*) " },
      { cls: "tok-keyword", text: "FROM" },
      { cls: null, text: " t" },
      { cls: "tok-operator", text: ";" },
      { cls: null, text: " " },
      { cls: "tok-comment", text: "-- tail" },
    ]);
    expect(codeRuns("CC = gcc\n\t$(CC) -o app # link", "make")).toEqual([
      { cls: "tok-key", text: "CC" },
      { cls: null, text: " " },
      { cls: "tok-operator", text: "=" },
      { cls: null, text: " gcc\n\t" }, // the recipe tab coalesces into the wash
      { cls: "tok-variable", text: "$(CC)" },
      { cls: null, text: " -o app " },
      { cls: "tok-comment", text: "# link" },
    ]);
  });
});

describe("fileCodeRuns + fileLang (the file-body seam)", () => {
  const spec: ToolDisplayWire = { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" };

  it("fileLang answers through the registry's basename table, the same one the CLI and the viewer read", () => {
    const args = (path: unknown): string => JSON.stringify({ path });
    expect(fileLang(args("docs/README.md"), spec)).toBe("markdown");
    expect(fileLang(args("src/app.py"), spec)).toBe("python");
    expect(fileLang(args("win\\path\\mod.rs"), spec)).toBe("rust");
    // No path, dotless name, or an extension no def claims: plain.
    expect(fileLang("{}", spec)).toBeUndefined();
    expect(fileLang(args("src"), spec)).toBeUndefined();
    expect(fileLang(args("notes.unknownext"), spec)).toBeUndefined();
  });

  it("markdown rides the doc scanner: heading, strong and inline code, lossless", () => {
    const text = "# T\n\n**b** and `c`\n";
    const runs = fileCodeRuns(text, "markdown")!;
    expect(runs.map((r) => r.cls)).toEqual([
      "tok-heading", null, "tok-strong", null, "tok-code", null,
    ]);
    // The newlines ride as their own runs, so the <pre> still breaks lines.
    expect(runs.map((r) => r.text).join("")).toBe(text);
  });

  it("markdown keeps fence state across lines: a ```py body runs through PYTHON", () => {
    const runs = fileCodeRuns("```py\nx = 1  # note\n```\n", "markdown")!;
    const flat = runs.map((r) => r.text).join("");
    expect(flat).toBe("```py\nx = 1  # note\n```\n");
    // The comment inside the fence is a comment, not markdown prose.
    expect(runs.some((r) => r.cls === "tok-comment" && r.text.includes("# note"))).toBe(true);
    expect(runs.some((r) => r.cls === "tok-fence")).toBe(true);
  });

  it("a registry lang tokenizes per line and stays lossless", () => {
    const text = "def f(x):\n    return 1\n";
    const runs = fileCodeRuns(text, "python")!;
    expect(runs.map((r) => r.text).join("")).toBe(text);
    expect(runs.some((r) => r.cls === "tok-keyword" && r.text === "def")).toBe(true);
    expect(runs.some((r) => r.cls === "tok-number" && r.text === "1")).toBe(true);
    // Runs never coalesce across a newline: the break survives as bytes.
    expect(runs.some((r) => r.text === "\n")).toBe(true);
  });

  it("null means plain: no lang, or a lang with no scanner", () => {
    expect(fileCodeRuns("x = 1", undefined)).toBeNull();
    expect(fileCodeRuns("x = 1", "cobol")).toBeNull();
  });
});

describe("proseHtml", () => {
  it("renders markdown through the sanitizer-backed route and neutralizes markup", () => {
    expect(proseHtml("**bold**")).toContain("<strong>bold</strong>");
    const hostile = proseHtml("<script>alert(1)</script>");
    expect(hostile).not.toContain("<script>");
    expect(hostile).toContain("&lt;script&gt;");
  });
});

describe("auto-expand (owner ruling 2026-11-05)", () => {
  it("a generic result under 20 lines is open on arrival; exactly 20 lines arrives clamped", () => {
    const small = mountBlock({ name: "cat", args: "{}" });
    small.ctrl.setResult({ output: Array.from({ length: 19 }, (_, i) => `l${i}`).join("\n") });
    expect(small.block.querySelector(".tool-result-pre")!.textContent).toContain("l18");
    expect(small.block.querySelector(".tool-result-pre")!.classList.contains("result-folded")).toBe(false);

    const at20 = mountBlock({ name: "cat", args: "{}" });
    at20.ctrl.setResult({ output: Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") });
    // Collapsed is a clamp, not an absence: the body rides with the fold
    // class, and the foot-row toggle attests the state on aria-expanded.
    expect(at20.block.querySelector(".tool-result-pre")!.classList.contains("result-folded")).toBe(true);
    expect(at20.block.querySelector(".tool-box-summary")!.textContent).toContain("20 lines");
    expect(at20.block.querySelector(".tool-box-fold-toggle")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("empty output shows only the summary line; a past-cap one-line blob stays closed and still toggles", () => {
    const empty = mountBlock({ name: "touch", args: "{}" });
    empty.ctrl.setResult({ output: "" });
    expect(empty.block.querySelector(".tool-box-summary")!.textContent).toContain("0 lines");
    expect(empty.block.querySelector(".tool-result-pre")).toBeNull();
    expect(empty.block.querySelector(".tool-box-fold-toggle")).toBeNull();

    const blob = mountBlock({ name: "blob", args: "{}" });
    blob.ctrl.setResult({ output: "x".repeat(RESULT_PREVIEW_CHARS + 1) });
    expect(blob.block.querySelector(".tool-result-pre")!.classList.contains("result-folded")).toBe(true);
    blob.click(".tool-result-box .tool-box-fold-toggle");
    expect(blob.block.querySelector(".tool-result-pre")!.classList.contains("result-folded")).toBe(false);
    expect(blob.block.querySelector(".tool-result-pre")!.textContent).toContain("more chars");
    expect(blob.block.querySelector(".tool-box-fold-toggle")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("a result under 12 lines shows in full with no fold toggle; at 12 the toggle returns", () => {
    const short = mountBlock({ name: "ls", args: "{}" });
    short.ctrl.setResult({ output: "a\nb\nc" });
    expect(short.block.querySelector(".tool-result-pre")!.textContent).toBe("a\nb\nc");
    expect(short.block.querySelector(".tool-result-pre")!.classList.contains("result-folded")).toBe(false);
    expect(short.block.querySelector(".tool-box-fold-toggle")).toBeNull();

    const at12 = mountBlock({ name: "ls", args: "{}" });
    at12.ctrl.setResult({ output: Array.from({ length: 12 }, (_, i) => `${i + 1}`).join("\n") });
    expect(at12.block.querySelector(".tool-box-fold-toggle")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("a result-sourced file body under 20 lines is open on arrival; the foot toggle collapses it to a clamp", () => {
    const { block, ctrl, click } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "/p/small.md" }),
      display: [{ kind: "file", pathArg: "path" }],
    });
    ctrl.setResult({ output: "a\nb\nc" });
    expect(block.querySelector(".tool-file-pre")!.textContent).toBe("a\nb\nc");
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(false);
    click(".tool-file .tool-box-fold-toggle");
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
  });
});

describe("ToolBlock SSR", () => {
  const base = { fullResult: false, boxes: {}, unfolded: {}, envelope: false };

  it("renders the static header row with pending status and no args box", () => {
    const html = renderToString(
      ToolBlock({
        state: { name: "read", args: '{"path":"a.ts"}', argsSummary: "a.ts (lines 1-5)", ...base },
        onShowFull: () => {},
        onToggleBox: () => {},
        onUnfold: () => {},
        onToggleEnvelope: () => {},
      }),
    );
    expect(html).toContain('class="tool-call-block status-pending"');
    expect(html).toContain("a.ts (lines 1-5)");
    expect(html).not.toContain("tool-call-body");
    // No result box until a result exists.
    expect(html).not.toContain("tool-result-box");
  });

  it("prefers the server argsSummary over the local heuristic", () => {
    const render = (state: Record<string, unknown>) =>
      renderToString(
        ToolBlock({
          state: { name: "read", args: '{"path":"src/deep/x.ts"}', ...base, ...state } as never,
          onShowFull: () => {},
          onToggleBox: () => {},
          onUnfold: () => {},
          onToggleEnvelope: () => {},
        }),
      );
    // The server's hint-driven fold wins.
    expect(render({ argsSummary: "FOLD" })).toContain('<span class="tool-call-display">FOLD</span>');
    // No fold -> the old heuristic (basename) still covers old servers.
    expect(render({})).toContain('<span class="tool-call-display">x.ts</span>');
  });

  it("renders no summary at all for the explicit empty fold", () => {
    const html = renderToString(
      ToolBlock({
        state: { name: "read", args: '{"path":"a.ts"}', argsSummary: "", ...base },
        onShowFull: () => {},
        onToggleBox: () => {},
        onUnfold: () => {},
        onToggleEnvelope: () => {},
      }),
    );
    // "" is the server saying "no summary, the parts are the story": the
    // local basename heuristic must NOT step in.
    expect(html).toContain('<span class="tool-call-display"></span>');
    expect(html).not.toContain("a.ts");
  });

  it("escapes hostile headers and args (never injects markup)", () => {
    const html = renderToString(
      ToolBlock({
        state: { name: "evil", args: '{"path":"<img src=x onerror=alert(1)>"}', ...base },
        onShowFull: () => {},
        onToggleBox: () => {},
        onUnfold: () => {},
        onToggleEnvelope: () => {},
      }),
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
  });

  it("marks error results: tinted generic box, open, naming the error", () => {
    const html = renderToString(
      ToolBlock({
        state: {
          name: "run",
          args: "{}",
          ...base,
          boxes: { g: true },
          result: { error: "boom" },
        },
        onShowFull: () => {},
        onToggleBox: () => {},
        onUnfold: () => {},
        onToggleEnvelope: () => {},
      }),
    );
    expect(html).toContain("status-error");
    expect(html).toContain("tool-result-error");
    expect(html).toContain("error — boom");
    expect(html).toContain("Error: boom");
  });

  it("unknown kinds skip silently and leave the generic posture standing", () => {
    const html = renderToString(
      ToolBlock({
        state: {
          name: "plot",
          args: "{}",
          ...base,
          display: [{ kind: "chart" }, { kind: "widget" }],
          boxes: { g: true },
          result: { output: "series" },
        },
        onShowFull: () => {},
        onToggleBox: () => {},
        onUnfold: () => {},
        onToggleEnvelope: () => {},
      }),
    );
    expect(html).toContain("tool-result-box");
    expect(html).toContain("result — 1 lines · 6 chars");
    expect(html).not.toContain("tool-code");
    expect(html).not.toContain("tool-prose");
  });
});

// ── DOM postures: mounts, results and clicks through the dom-helper DOM ─────

type MountInit = { name: string; args: string; argsSummary?: string; display?: ToolDisplayWire[] };

function mountBlock(init: MountInit) {
  const host = document.createElement("div");
  const ctrl = new ToolBlockController(host as unknown as DomNode, init);
  const block = host.querySelector(".tool-call-block") as HTMLElement;
  const click = (sel: string) => {
    const el = block.querySelector<HTMLElement>(sel);
    if (!el) throw new Error(`no element for selector ${sel}`);
    el.click();
  };
  return { block, ctrl, click };
}

describe("file part (DOM)", () => {
  const spec: ToolDisplayWire = { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" };

  it("waits while pending, then shows the path header; the foot toggle opens the clamped body", () => {
    const { block, ctrl, click } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "/x/y/readme.md", offset: 0, limit: 50 }),
      display: [spec],
    });
    expect(block.querySelector(".tool-file")).toBeNull();
    expect(block.querySelector(".tool-result-box")).toBeNull(); // pending: no result box

    const out = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    ctrl.setResult({ output: out });
    const box = block.querySelector(".tool-file")!;
    // The path header replaced the centered summary: verbatim path split into
    // a muted directory and the primary basename, the range meta far right
    // WITHOUT the basename prefix the centered summary repeated.
    const head = box.querySelector(".part-head")!;
    expect(head.querySelector(".part-path-dir")!.textContent).toBe("/x/y/");
    expect(head.querySelector(".part-path-base")!.textContent).toBe("readme.md");
    expect(head.querySelector(".part-meta")!.textContent).toBe("lines 1–50 of 100");
    // Collapsed: header + clamped preview + foot toggle. The DOM carries at
    // most a fold-preview slice (the lazy property of a huge read).
    const folded = box.querySelector(".tool-file-pre")!;
    expect(folded.classList.contains("file-folded")).toBe(true);
    expect(folded.textContent!.length).toBeLessThanOrEqual(FOLD_PREVIEW_CHARS);
    expect(box.children).toHaveLength(3);
    // The file part consumed the result: no generic result box.
    expect(block.querySelector(".tool-result-box")).toBeNull();

    click(".tool-file .tool-box-fold-toggle");
    expect(box.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(false);
    expect(box.querySelector(".tool-file-pre")!.textContent).toBe(out);
  });

  it("caps rendered text and the show-full button unfolds it", () => {
    const { block, ctrl, click } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "big.md" }),
      display: [{ kind: "file", pathArg: "path" }],
    });
    ctrl.setResult({ output: "q".repeat(FILE_RENDER_CAP_CHARS + 50_000) });
    // Arrives folded with only the preview slice in the DOM; the foot opens.
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
    expect(block.querySelector(".tool-file-pre")!.textContent!.length).toBeLessThanOrEqual(
      FOLD_PREVIEW_CHARS,
    );
    click(".tool-file .tool-box-fold-toggle");
    const pre = block.querySelector(".tool-file-pre")!;
    expect(pre.textContent).toHaveLength(FILE_RENDER_CAP_CHARS);
    const more = block.querySelector(".tool-file .tool-raw-toggle")!;
    expect(more.textContent).toContain("50000 more — show full");
    (more as HTMLElement).click();
    expect(block.querySelector(".tool-file-pre")!.textContent).toHaveLength(FILE_RENDER_CAP_CHARS + 50_000);
  });

  it("a read of a scannable file renders its body highlighted, and an unclaimed guess stays plain", () => {
    const lit = mountBlock({ name: "read", args: JSON.stringify({ path: "/p/docs/guide.md" }), display: [spec] });
    lit.ctrl.setResult({ output: "# Title\n\n**bold** text\n" });
    const md = lit.block.querySelector(".tool-file-pre")!;
    expect(md.querySelector(".tok-heading")!.textContent).toBe("# Title");
    expect(md.querySelector(".tok-strong")!.textContent).toBe("**bold**");
    // Highlighting is a class change, never a byte change.
    expect(md.textContent).toBe("# Title\n\n**bold** text\n");

    const py = mountBlock({ name: "read", args: JSON.stringify({ path: "/p/src/app.py" }), display: [spec] });
    py.ctrl.setResult({ output: "def f(x):\n    return 1\n" });
    const code = py.block.querySelector(".tool-file-pre")!;
    expect(code.querySelector(".tok-keyword")!.textContent).toBe("def");
    expect(code.querySelector(".tok-number")!.textContent).toBe("1");
    expect(code.textContent).toBe("def f(x):\n    return 1\n");

    // No scanner claims the extension: the identical box, unstyled.
    const plain = mountBlock({ name: "read", args: JSON.stringify({ path: "/p/notes.unknownext" }), display: [spec] });
    plain.ctrl.setResult({ output: "# Title\n" });
    expect(plain.block.querySelector(".tool-file-pre")!.querySelector("span")).toBeNull();
    expect(plain.block.querySelector(".tool-file-pre")!.textContent).toBe("# Title\n");
  });

  it("the args-sourced write body stays plain: the add rail is its story, not the syntax", () => {
    const argsSpec: ToolDisplayWire = { kind: "file", source: "args", arg: "content", pathArg: "path" };
    const { block } = mountBlock({
      name: "append",
      args: JSON.stringify({ path: "/srv/notes.md", content: "# T\n" }),
      display: [argsSpec],
    });
    expect(block.querySelector(".tool-file-pre")!.querySelector("span")).toBeNull();
  });

  describe("args-sourced body (append/overwrite: the written content)", () => {
    const argsSpec: ToolDisplayWire = { kind: "file", source: "args", arg: "content", pathArg: "path" };
    const args = JSON.stringify({ path: "/srv/notes.md", content: "line one\nline two" });

    it("renders on the call, before any result; a small body auto-opens, click collapses", () => {
      const { block, click } = mountBlock({ name: "append", args, display: [argsSpec] });
      const box = block.querySelector(".tool-file")!;
      // The header sizes the WRITTEN content (not a result), at call time.
      const head = box.querySelector(".part-head")!;
      expect(head.querySelector(".part-path-dir")!.textContent).toBe("/srv/");
      expect(head.querySelector(".part-path-base")!.textContent).toBe("notes.md");
      expect(head.querySelector(".part-meta")!.textContent).toBe("2 lines · 17 chars");
      expect(block.querySelector(".tool-result-box")).toBeNull(); // nothing arrived yet
      // Auto-expand (owner ruling): the 2-line body is already open, no click.
      expect(box.querySelector(".tool-file-pre")!.textContent).toBe("line one\nline two");
      // No envelope exists yet, so the box has no footer line.
      expect(box.querySelector(".tool-file-meta")).toBeNull();
      // The foot-row toggle overrides auto-expand in both directions.
      click(".tool-file .tool-box-fold-toggle");
      expect(box.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
      click(".tool-file .tool-box-fold-toggle");
      expect(box.querySelector(".tool-file-pre")!.textContent).toBe("line one\nline two");
      expect(box.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(false);
    });

    it("the ok envelope is a quiet footer line inside the box, never a second box", () => {
      const { block, ctrl, click } = mountBlock({ name: "append", args, display: [argsSpec] });
      ctrl.setResult({ output: '{"path":"/srv/notes.md","bytes_appended":17}' });
      // The envelope is consumed: no generic result box alongside the content.
      expect(block.querySelector(".tool-result-box")).toBeNull();
      // Auto-expand leaves the small box open: the envelope rides as the
      // footer line, one line, after the body inside the same box.
      const meta = block.querySelector(".tool-file-meta")!;
      expect(meta.textContent).toBe('{"path":"/srv/notes.md","bytes_appended":17}');
      expect(meta.textContent).not.toContain("\n");
      expect(Array.from(block.querySelector(".tool-file")!.children).indexOf(meta)).toBe(2);
      // Folding the body keeps the envelope footer (it is meta, not body);
      // the fold rides the foot-row toggle.
      click(".tool-file .tool-box-fold-toggle");
      expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
      expect(block.querySelector(".tool-file-meta")!.textContent).toContain("bytes_appended");
    });

    it("an error result is never swallowed by the file part", () => {
      const { block, ctrl } = mountBlock({ name: "overwrite", args, display: [argsSpec] });
      ctrl.setResult({ error: "EACCES: permission denied" });
      // The written-what content stays, and the tinted error box arrives.
      expect(block.querySelector(".tool-file")).not.toBeNull();
      expect(block.querySelector(".tool-file-meta")).toBeNull();
      const box = block.querySelector(".tool-result-box.tool-result-error")!;
      expect(box.querySelector(".tool-box-summary")!.textContent).toBe("error — EACCES: permission denied");
    });

    it("missing or non-string content arg skips the part; the generic fallback covers it", () => {
      for (const bad of [
        { path: "/srv/notes.md" }, // no content key at all
        { path: "/srv/notes.md", content: 7 }, // not a string
        { path: "/srv/notes.md", content: "" }, // empty bytes never count
        "not json at all", // unparseable args
      ]) {
        const { block, ctrl } = mountBlock({
          name: "append",
          args: typeof bad === "string" ? bad : JSON.stringify(bad),
          display: [argsSpec],
        });
        expect(block.querySelector(".tool-file")).toBeNull();
        ctrl.setResult({ output: "wrote 0 bytes" });
        expect(block.querySelector(".tool-file")).toBeNull();
        // The short generic body auto-opens; the fallback still carries the bytes.
        expect(block.querySelector(".tool-result-pre")!.textContent).toBe("wrote 0 bytes");
      }
    });

    it("a non-string path skips the part too (no header to name)", () => {
      const { block, ctrl } = mountBlock({
        name: "append",
        args: JSON.stringify({ path: 3, content: "x" }),
        display: [argsSpec],
      });
      expect(block.querySelector(".tool-file")).toBeNull();
      ctrl.setResult({ output: "ok" });
      expect(block.querySelector(".tool-file")).toBeNull();
      expect(block.querySelector(".tool-result-box")).not.toBeNull();
    });

    it("caps a huge written body like the result-sourced part", () => {
      const big = "w".repeat(FILE_RENDER_CAP_CHARS + 1_000);
      const { block, click } = mountBlock({
        name: "overwrite",
        args: JSON.stringify({ path: "big.md", content: big }),
        display: [argsSpec],
      });
      click(".tool-file .tool-box-fold-toggle");
      expect(block.querySelector(".tool-file-pre")!.textContent).toHaveLength(FILE_RENDER_CAP_CHARS);
      expect(block.querySelector(".tool-file .tool-raw-toggle")!.textContent).toContain("1000 more — show full");
    });
  });

  it("never renders error results as file parts: the error posture takes over", () => {
    const { block, ctrl } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "/x/missing.md" }),
      display: [spec],
    });
    ctrl.setResult({ error: "ENOENT: missing.md" });
    expect(block.querySelector(".tool-file")).toBeNull();
    const box = block.querySelector(".tool-result-box.tool-result-error")!;
    // Errors render OPEN and tinted.
    expect(box.querySelector(".tool-box-summary")!.textContent).toBe("error — ENOENT: missing.md");
    expect(box.querySelector(".tool-result-pre")!.textContent).toBe("Error: ENOENT: missing.md");
  });
});

describe("path header + copy (DOM)", () => {
  const spec: ToolDisplayWire = { kind: "file", pathArg: "path" };
  const deep = "src/extensions/webui/ui/chat/tool-block.tsx";

  /** Swap the clipboard out for a recorder (the message-footer copy idiom). */
  function stubClipboard(write: (t: string) => void): () => void {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: async (t: string) => {
            write(t);
          },
        },
      },
      configurable: true,
    });
    return () => {
      if (prev) Object.defineProperty(globalThis, "navigator", prev);
      else delete (globalThis as Record<string, unknown>).navigator;
    };
  }

  function stubRejectedClipboard(): () => void {
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    const doc = document as unknown as { execCommand?: (cmd: string) => boolean };
    const prevExec = doc.execCommand;
    doc.execCommand = () => false; // the legacy path reports failure
    return () => {
      doc.execCommand = prevExec;
      if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
      else delete (globalThis as Record<string, unknown>).navigator;
    };
  }

  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("renders the verbatim path split into a muted dir and the basename", () => {
    const { block, ctrl } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: deep }),
      display: [spec],
    });
    ctrl.setResult({ output: "one\ntwo" });
    const path = block.querySelector(".part-path")!;
    // The full string is there, byte for byte, and the split keeps it whole.
    expect(path.textContent).toBe(deep);
    expect(path.querySelector(".part-path-dir")!.textContent).toBe("src/extensions/webui/ui/chat/");
    expect(path.querySelector(".part-path-base")!.textContent).toBe("tool-block.tsx");
  });

  it("shows the meta without the basename prefix, plus a copy-path button", () => {
    const { block, ctrl } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "/x/y/readme.md", offset: 10, limit: 5 }),
      display: [{ kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" }],
    });
    ctrl.setResult({ output: Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n") });
    const head = block.querySelector(".part-head")!;
    expect(head.querySelector(".part-meta")!.textContent).toBe("lines 11–15 of 40");
    const copy = head.querySelector(".part-copy")!;
    expect(copy.getAttribute("title")).toBe("copy path");
    // A name with no directory at all still renders (no muted prefix to speak of).
    const bare = mountBlock({ name: "read", args: '{"path":"f.ts"}', display: [spec] });
    bare.ctrl.setResult({ output: "x" });
    const barePath = bare.block.querySelector(".part-path")!;
    expect(barePath.querySelector(".part-path-dir")).toBeNull();
    expect(barePath.querySelector(".part-path-base")!.textContent).toBe("f.ts");
  });

  it("copies the path arg verbatim and flashes only on an acknowledged copy", async () => {
    const written: string[] = [];
    const restore = stubClipboard((t) => written.push(t));
    try {
      const { block, ctrl } = mountBlock({
        name: "read",
        args: JSON.stringify({ path: deep }),
        display: [spec],
      });
      ctrl.setResult({ output: "one\ntwo" });
      const copy = block.querySelector<HTMLElement>(".part-copy")!;
      expect(copy.classList.contains("copied")).toBe(false);
      copy.click();
      await settle();
      expect(written).toEqual([deep]); // the relative arg as declared: no resolution
      expect(copy.classList.contains("copied")).toBe(true);
    } finally {
      restore();
    }
  });

  it("a failed copy confirms nothing", async () => {
    const restore = stubRejectedClipboard();
    try {
      const { block, ctrl } = mountBlock({
        name: "read",
        args: JSON.stringify({ path: "a/b.md" }),
        display: [spec],
      });
      ctrl.setResult({ output: "one\ntwo" });
      const copy = block.querySelector<HTMLElement>(".part-copy")!;
      copy.click();
      await settle();
      expect(copy.classList.contains("copied")).toBe(false);
    } finally {
      restore();
    }
  });

  it("the foot toggle folds the body; the header (and its copy button) never does", () => {
    // 25 lines: past the auto-expand ceiling, so the body starts folded and
    // both clicks have an unambiguous effect to compare.
    const { block, ctrl, click } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "notes.md" }),
      display: [spec],
    });
    ctrl.setResult({ output: Array.from({ length: 25 }, (_, i) => `l${i}`).join("\n") });
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);

    (block.querySelector(".part-head") as HTMLElement).click();
    block.querySelector<HTMLElement>(".part-copy")!.click();
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);

    click(".tool-file .tool-box-fold-toggle");
    expect(block.querySelector(".tool-file-pre")!.textContent).toContain("l24");
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(false);
    click(".tool-file .tool-box-fold-toggle");
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
  });

  it("the header is static; the fold is a real button (keyboard comes native)", () => {
    const { block, ctrl } = mountBlock({
      name: "read",
      args: JSON.stringify({ path: "notes.md" }),
      display: [spec],
    });
    ctrl.setResult({ output: Array.from({ length: 25 }, (_, i) => `l${i}`).join("\n") });
    const head = block.querySelector<HTMLElement>(".part-head")!;
    expect(head.getAttribute("role")).toBeNull();
    expect(head.getAttribute("tabindex")).toBeNull();
    (head as HTMLElement).click(); // static: a header press changes nothing
    expect(block.querySelector(".tool-file-pre")!.classList.contains("file-folded")).toBe(true);
    const toggle = block.querySelector<HTMLElement>(".tool-file .tool-box-fold-toggle")!;
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(block.querySelector(".tool-file-pre")!.textContent).toContain("l24");
  });
});

describe("diff part (DOM)", () => {
  function mountDiff(args: Record<string, unknown>, spec?: ToolDisplayWire) {
    return mountBlock({
      name: "change",
      args: JSON.stringify(args),
      display: [spec ?? { kind: "diff", oldArg: "a", newArg: "b" }],
    });
  }

  it("is the primary inline content once the result arrives -- no expand click", () => {
    const { block, ctrl } = mountDiff({ a: "one\ntwo\nthree", b: "one\nTWO\nthree" });
    expect(block.querySelector(".tool-diff")).toBeNull(); // pending: nothing yet
    ctrl.setResult({ output: "ok" });
    const diff = block.querySelector(".tool-diff")!;
    expect(diff.querySelector(".diff-del")!.textContent).toContain("two");
    expect(diff.querySelector(".diff-add")!.textContent).toContain("TWO");
    expect(diff.querySelector(".diff-ctx")!.textContent).toContain("one");
    // GitHub cells: [old-no][new-no][sign][text]. The marker now lives in its
    // own sign column -- this replaces the old single .diff-gutter shape, which
    // is exactly the structure the redesign rules out.
    expect(diff.querySelector(".diff-del .diff-sign")!.textContent).toBe("-");
    expect(diff.querySelector(".diff-add .diff-sign")!.textContent).toBe("+");
    expect(diff.querySelector(".diff-ctx .diff-sign")!.textContent).toBe("");
    expect(diff.querySelector(".diff-gutter")).toBeNull();
    // No args box exists to open -- the header is static.
    expect(block.querySelector(".tool-call-body")).toBeNull();
    // The diff consumed the result.
    expect(block.querySelector(".tool-result-box")).toBeNull();
  });

  it("populates the two line-number gutters per row kind", () => {
    const { block, ctrl } = mountDiff({ a: "one\ntwo\nthree", b: "one\nTWO\nthree" });
    ctrl.setResult({ output: "ok" });
    const rows = Array.from(block.querySelectorAll(".diff-row"));
    // ctx 1/1, del old-2, add new-2, ctx 3/3 -- and the side a row does not
    // exist on renders an EMPTY cell, not a dash (nothing to select by mistake).
    expect(rows.map((r) => r.querySelector(".diff-ln-old")!.textContent)).toEqual(["1", "2", "", "3"]);
    expect(rows.map((r) => r.querySelector(".diff-ln-new")!.textContent)).toEqual(["1", "", "2", "3"]);
    // Numbers are gutter ink, not row content: they stay out of the text cell.
    expect(rows[1]!.querySelector(".diff-text")!.textContent).toBe("two");
  });

  it("renders a capped side's placeholder as .diff-info, gutterless", () => {
    const { block, ctrl, click } = mountDiff({
      a: "x",
      b: Array.from({ length: MAX_DIFF_LINES + 3 }, (_, i) => `n${i}`).join("\n"),
    });
    ctrl.setResult({ output: "ok" });
    click(".diff-expand"); // past the inline fold, so the placeholder row is rendered
    const info = block.querySelector(".diff-row.diff-info")!;
    expect(info.textContent).toContain("3 more added");
    expect(info.querySelector(".diff-sign")).toBeNull();
    expect(info.querySelector(".diff-ln-old")).toBeNull();
    expect(info.querySelector(".diff-ln-new")).toBeNull();
    // Not a fake context row either.
    expect(info.classList.contains("diff-ctx")).toBe(false);
  });

  it("carries a path header with the +N −M stat when the declaration names a pathArg", () => {
    const { block, ctrl } = mountDiff(
      { path: "src/a/b/f.ts", a: "one\ntwo\nthree\nfour", b: "one\nTWO\n2.5\nthree\nfour" },
      { kind: "diff", oldArg: "a", newArg: "b", pathArg: "path" },
    );
    expect(block.querySelector(".tool-diff .part-head")).toBeNull(); // pending
    ctrl.setResult({ output: "ok" });
    const head = block.querySelector(".tool-diff .part-head")!;
    expect(head.querySelector(".part-path-dir")!.textContent).toBe("src/a/b/");
    expect(head.querySelector(".part-path-base")!.textContent).toBe("f.ts");
    // The stat is two tinted cells (the gap between them is CSS, not bytes).
    expect(head.querySelector(".diff-stat-add")!.textContent).toBe("+2");
    expect(head.querySelector(".diff-stat-del")!.textContent).toBe("−1");
    // The diff header is NOT a toggle: the body is inline primary content and
    // the line fold stays the diff's only fold.
    expect(head.className).not.toContain("part-head-toggle");
    (head as HTMLElement).click();
    expect(block.querySelectorAll(".diff-row")).toHaveLength(5);
  });

  it("renders no path header (and no copy button) when no pathArg is declared", () => {
    const { block, ctrl } = mountDiff({ path: "a.ts", a: "x", b: "y" });
    ctrl.setResult({ output: "ok" });
    expect(block.querySelector(".tool-diff")).not.toBeNull();
    expect(block.querySelector(".tool-diff .part-head")).toBeNull();
    expect(block.querySelector(".part-copy")).toBeNull();
  });

  it("folds at MAX_INLINE_DIFF_LINES: exactly 30 inline, 31 behind a working expand", () => {
    expect(MAX_INLINE_DIFF_LINES).toBe(30);
    // 1 del + 29 add = 30 rows: fully inline.
    const exact = mountDiff({ a: "x", b: Array.from({ length: 29 }, (_, i) => `n${i}`).join("\n") });
    exact.ctrl.setResult({ output: "ok" });
    expect(exact.block.querySelectorAll(".diff-row")).toHaveLength(30);
    expect(exact.block.querySelector(".diff-expand")).toBeNull();

    // 1 del + 30 add = 31 rows: 30 inline + expand button for the rest.
    const over = mountDiff({ a: "x", b: Array.from({ length: 30 }, (_, i) => `n${i}`).join("\n") });
    over.ctrl.setResult({ output: "ok" });
    expect(over.block.querySelectorAll(".diff-row")).toHaveLength(30);
    const btn = over.block.querySelector<HTMLElement>(".diff-expand")!;
    // The affordance is an icon now: the count lives in the label, and the
    // glyph itself must be present (text-content pins would pass on nothing).
    expect(btn.querySelector("svg")).not.toBeNull();
    expect(btn.getAttribute("aria-label")).toContain("expand remaining 1 lines");
    btn.click();
    expect(over.block.querySelectorAll(".diff-row")).toHaveLength(31);
    expect(over.block.querySelector(".diff-expand")).toBeNull();
  });

  it("missing or non-string keys skip the part; the generic fallback covers it", () => {
    for (const args of [{ a: "x" }, { a: "x", b: 5 }, { b: "y" }, {}]) {
      const { block, ctrl } = mountDiff(args);
      ctrl.setResult({ output: "done" });
      expect(block.querySelector(".tool-diff")).toBeNull();
      const box = block.querySelector(".tool-result-box")!;
      expect(box.querySelector(".tool-box-summary")!.textContent).toBe("result — 1 lines · 4 chars");
    }
  });

  it("error results skip the diff part too (error posture instead)", () => {
    const { block, ctrl } = mountDiff({ a: "x", b: "y" });
    ctrl.setResult({ error: "denied" });
    expect(block.querySelector(".tool-diff")).toBeNull();
    expect(block.querySelector(".tool-result-box.tool-result-error")).not.toBeNull();
  });

  it("hides a zero-del side even on the edit posture (a stat never says −0)", () => {
    // Pure insertion into the file: the stat's minus side would be pure
    // noise, and the same gate the all-add write posture relies on covers it.
    const { block, ctrl } = mountDiff(
      { path: "f.ts", a: "x\ny", b: "x\ny\nz" },
      { kind: "diff", oldArg: "a", newArg: "b", pathArg: "path" },
    );
    ctrl.setResult({ output: "ok" });
    const head = block.querySelector(".tool-diff .part-head")!;
    expect(head.querySelector(".diff-stat-add")!.textContent).toBe("+1");
    expect(head.querySelector(".diff-stat-del")).toBeNull();
  });
});

describe("args-sourced diff (append/overwrite: the written content is all adds)", () => {
  // Owner ruling (run 20261105-0435): what a write call wrote wears the
  // same all-green add posture the edit diff uses -- rendered at
  // CALL time, sign +, path header with copy. The asymmetry is the truth:
  // overwrite replaces the whole file (addStart: 1 numbers the rail),
  // append lands after unknown content (blank rail, no fake 1..N).
  const overwriteSpec: ToolDisplayWire = { kind: "diff", source: "args", arg: "content", pathArg: "path", addStart: 1 };
  const appendSpec: ToolDisplayWire = { kind: "diff", source: "args", arg: "content", pathArg: "path" };

  function mountWrite(spec: ToolDisplayWire, content: unknown, path: unknown = "/srv/notes.md") {
    return mountBlock({ name: "write", args: JSON.stringify({ path, content }), display: [spec] });
  }
  const cells = (root: Element, sel: string): string[] =>
    Array.from(root.querySelectorAll(sel)).map((c) => c.textContent!);

  it("renders at call time: add rows before any result, + signs, blank old rail", () => {
    const { block } = mountWrite(overwriteSpec, "line one\nline two");
    const diff = block.querySelector(".tool-diff")!;
    expect(block.querySelector(".tool-result-box")).toBeNull(); // nothing arrived yet
    const rows = Array.from(diff.querySelectorAll(".diff-row"));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.classList.contains("diff-add"))).toBe(true);
    expect(cells(diff, ".diff-sign")).toEqual(["+", "+"]);
    expect(cells(diff, ".diff-ln-old")).toEqual(["", ""]); // no old side exists
    expect(cells(diff, ".diff-text")).toEqual(["line one", "line two"]);
    // The declared-path header (with its copy button) rides from the call.
    const head = diff.querySelector(".part-head")!;
    expect(head.querySelector(".part-path-dir")!.textContent).toBe("/srv/");
    expect(head.querySelector(".part-path-base")!.textContent).toBe("notes.md");
    expect(head.querySelector(".part-copy")).not.toBeNull();
    // No envelope exists before the result.
    expect(diff.querySelector(".tool-file-meta")).toBeNull();
  });

  it("addStart: 1 numbers the new rail 1..N (overwrite replaces the whole file)", () => {
    const { block } = mountWrite(overwriteSpec, "a\nb\nc");
    expect(cells(block, ".diff-ln-new")).toEqual(["1", "2", "3"]);
    expect(cells(block, ".diff-ln-old")).toEqual(["", "", ""]);
  });

  it("no addStart leaves the new rail blank (append: unknown offset, no fake numbers)", () => {
    const { block } = mountWrite(appendSpec, "a\nb\nc");
    // The cells exist and paint the continuity band; they carry no digits.
    expect(block.querySelectorAll(".diff-ln-new")).toHaveLength(3);
    expect(cells(block, ".diff-ln-new")).toEqual(["", "", ""]);
  });

  it("addStart is a number or it is nothing: 0/negatives/fractions paint no rail", () => {
    for (const bad of [0, -3, 1.5]) {
      const { block } = mountWrite({ ...appendSpec, addStart: bad }, "a\nb");
      expect(cells(block, ".diff-ln-new")).toEqual(["", ""]);
    }
    // A positive offset is honored from wherever it says (not 1-biased).
    const { block } = mountWrite({ ...appendSpec, addStart: 40 }, "a\nb");
    expect(cells(block, ".diff-ln-new")).toEqual(["40", "41"]);
  });

  it("the write stat shows +N with no minus side", () => {
    const { block } = mountWrite(overwriteSpec, "a\nb\nc");
    const head = block.querySelector(".tool-diff .part-head")!;
    expect(head.querySelector(".diff-stat-add")!.textContent).toBe("+3");
    expect(head.querySelector(".diff-stat-del")).toBeNull();
  });

  it("the ok envelope rides under the body as the quiet footer, consumed", () => {
    const { block, ctrl } = mountWrite(appendSpec, "line one\nline two");
    ctrl.setResult({ output: '{"path":"/srv/notes.md","bytes_appended":17}' });
    // Consumed: the envelope never returns as a second framed box.
    expect(block.querySelector(".tool-result-box")).toBeNull();
    const meta = block.querySelector(".tool-diff .tool-file-meta")!;
    expect(meta.textContent).toBe('{"path":"/srv/notes.md","bytes_appended":17}');
  });

  it("an error result skips the part and opens the tinted error box", () => {
    const { block, ctrl } = mountWrite(appendSpec, "a\nb");
    expect(block.querySelector(".tool-diff")).not.toBeNull(); // call-time body
    ctrl.setResult({ error: "EACCES: permission denied" });
    expect(block.querySelector(".tool-diff")).toBeNull(); // nothing was written
    const box = block.querySelector(".tool-result-box.tool-result-error")!;
    expect(box.querySelector(".tool-box-summary")!.textContent).toBe("error — EACCES: permission denied");
  });

  it("long written content folds at the inline diff limit and expands", () => {
    const content = Array.from({ length: 40 }, (_, i) => `l${i}`).join("\n");
    const { block } = mountWrite(overwriteSpec, content);
    expect(block.querySelectorAll(".diff-row")).toHaveLength(MAX_INLINE_DIFF_LINES);
    const btn = block.querySelector<HTMLElement>(".diff-expand")!;
    expect(btn.getAttribute("aria-label")).toContain("expand remaining 10 lines");
    btn.click();
    expect(block.querySelectorAll(".diff-row")).toHaveLength(40);
  });

  it("splits on \\n only: a \\r rides inside the line, a trailing \\n keeps its empty add row", () => {
    // The house diff idiom (computeDiffLines splits the same way) and the
    // same line accounting the file posture shipped ("a\nb\n" counted as 3
    // lines), kept on purpose: a trailing newline renders as a final empty
    // add row -- the line its closing newline terminates.
    const crlf = mountWrite(appendSpec, "a\r\nb");
    expect(cells(crlf.block, ".diff-text")).toEqual(["a\r", "b"]);
    const trailing = mountWrite(overwriteSpec, "a\nb\n");
    expect(cells(trailing.block, ".diff-text")).toEqual(["a", "b", ""]);
    expect(cells(trailing.block, ".diff-ln-new")).toEqual(["1", "2", "3"]);
  });

  it("missing, non-string or empty content skips the part; the generic fallback covers it", () => {
    for (const bad of [
      { path: "/srv/notes.md" }, // no content key at all
      { path: "/srv/notes.md", content: 7 }, // not a string
      { path: "/srv/notes.md", content: "" }, // empty bytes never count
      "not json at all", // unparseable args
    ]) {
      const { block, ctrl } = mountBlock({
        name: "append",
        args: typeof bad === "string" ? bad : JSON.stringify(bad),
        display: [appendSpec],
      });
      expect(block.querySelector(".tool-diff")).toBeNull();
      ctrl.setResult({ output: "wrote 0 bytes" });
      expect(block.querySelector(".tool-diff")).toBeNull();
      expect(block.querySelector(".tool-result-pre")!.textContent).toBe("wrote 0 bytes");
    }
  });

  it("a non-string path still renders the rows (just no header to name them)", () => {
    // Unlike the file posture (whose header IS the box, so no path skips
    // everything), the diff body is inline primary content: declaredPath
    // just drops the header, exactly like the edit posture.
    const { block } = mountWrite(overwriteSpec, "a", 3);
    expect(block.querySelector(".tool-diff")).not.toBeNull();
    expect(block.querySelector(".tool-diff .part-head")).toBeNull();
    expect(block.querySelector(".part-copy")).toBeNull();
  });
});

describe("prose part (DOM)", () => {
  function mountProse(icon?: string) {
    return mountBlock({
      name: "wait",
      args: '{"seconds":30}',
      display: [{ kind: "prose", source: "result", ...(icon ? { icon } : {}) }],
    });
  }

  it("pending shows a quiet icon + name chip row; no framed tool header", () => {
    const { block } = mountProse("hourglass");
    expect(block.className).toContain("posture-prose");
    expect(block.querySelector(".tool-call-header")).toBeNull();
    expect(block.querySelector(".tool-prose-chip")!.textContent).toBe("wait");
    expect(block.querySelector(".tool-prose-icon svg")).not.toBeNull();
  });

  it("renders the result as a normal agent message (markdown, sanitizer-backed)", () => {
    const { block, ctrl } = mountProse("hourglass");
    ctrl.setResult({ output: "Waited **30s** for the task." });
    const md = block.querySelector(".tool-prose-md")!;
    expect(md.querySelector("strong")!.textContent).toBe("30s");
    expect(md.classList.contains("md-content")).toBe(true);
    // The prose part consumed the result.
    expect(block.querySelector(".tool-result-box")).toBeNull();
  });

  it("hostile payloads stay inert text: no script element, no onerror img", () => {
    const { block, ctrl } = mountProse();
    ctrl.setResult({ output: '<script>alert(1)</script> <img src=x onerror=alert(2)>' });
    const md = block.querySelector(".tool-prose-md")!;
    expect(md.querySelector("script")).toBeNull();
    expect(md.querySelector("img")).toBeNull();
    // The bytes survive as escaped text, not markup.
    expect(md.textContent).toContain("<script>alert(1)</script>");
    expect(md.textContent).toContain("onerror");
  });

  it("icon is chosen by name from the sink set; unknown names render no slot", () => {
    const known = mountProse("hourglass");
    known.ctrl.setResult({ output: "done" });
    expect(known.block.querySelector(".tool-prose-icon")).not.toBeNull();

    const unknown = mountProse("sparkle");
    unknown.ctrl.setResult({ output: "done" });
    expect(unknown.block.querySelector(".tool-prose-icon")).toBeNull();
    expect(unknown.block.querySelector(".tool-prose-md")!.textContent).toContain("done");
  });

  it("renders no raw-args disclosure: the prose is the message", () => {
    const { block, ctrl } = mountProse("hourglass");
    ctrl.setResult({ output: "done" });
    expect(block.querySelector(".tool-prose-raw")).toBeNull();
    expect(block.querySelector(".tool-args")).toBeNull();
    expect(block.textContent).not.toContain("json");
  });
});

describe("code part (DOM)", () => {
  const cmd = 'set -e\ngit add -A && git commit -m "wip" | tee log';

  it("args-sourced code renders immediately on the call, unfolded, shell-highlighted", () => {
    const { block } = mountBlock({
      name: "run",
      args: JSON.stringify({ command: cmd }),
      display: [{ kind: "code", source: "args", arg: "command", lang: "shell" }],
    });
    // Pending already shows the command: it rides the call, not the result.
    const pre = block.querySelector(".tool-code")!;
    // Real newlines, not escaped JSON.
    expect(pre.textContent).toBe(cmd);
    const spans = [...pre.querySelectorAll("span")];
    expect(spans.some((s) => s.classList.contains("tok-command") && s.textContent === "git")).toBe(true);
    expect(spans.some((s) => s.classList.contains("tok-operator") && s.textContent === "&&")).toBe(true);
    expect(spans.some((s) => s.classList.contains("tok-operator") && s.textContent === "|")).toBe(true);
  });

  it("workflow-graph YAML renders tok-key AND tok-comment spans (styles.css colors them)", () => {
    // The coloring bug this pins: styles.css only styled tok-command/tok-
    // operator, so every yaml token rendered unstyled. This asserts the sink
    // EMITS the classes (the CSS itself is visual -- see the .tok-key /
    // .tok-comment rules in styles.css).
    const graph = [
      "name: demo-graph # a workflow graph",
      "nodes:",
      "  - id: implement",
      "    prompt: do the thing",
      "    retry: 2",
      "  - id: review",
      "    dependsOn: [implement]",
      "",
    ].join("\n");
    const { block } = mountBlock({
      name: "workflow_validate",
      args: JSON.stringify({ graph }),
      display: [{ kind: "code", source: "args", arg: "graph", lang: "yaml" }],
    });
    const pre = block.querySelector(".tool-code")!;
    expect(pre.textContent).toBe(graph);
    const spans = [...pre.querySelectorAll("span")];
    expect(spans.some((s) => s.classList.contains("tok-key") && s.textContent === "name")).toBe(true);
    expect(spans.some((s) => s.classList.contains("tok-key") && s.textContent === "dependsOn")).toBe(true);
    expect(spans.some((s) => s.classList.contains("tok-comment") && s.textContent === "# a workflow graph")).toBe(true);
    // The classes the new CSS rules name must all be reachable from this one
    // sample (the tokenizer registry is the sink's only source).
    const classes = new Set(spans.map((s) => s.className).flatMap((c) => c.split(" ")).filter((c) => c.startsWith("tok-")));
    expect(classes.has("tok-key")).toBe(true);
    expect(classes.has("tok-comment")).toBe(true);
  });

  it("unknown langs render a plain block with the raw text", () => {
    const yaml = "name: demo\nsteps:\n  - run: echo hi\n";
    const { block } = mountBlock({
      name: "check",
      args: JSON.stringify({ yaml }),
      display: [{ kind: "code", source: "args", arg: "yaml", lang: "cobol" }],
    });
    const pre = block.querySelector(".tool-code")!;
    // REAL content, never a JSON object with escaped \n.
    expect(pre.textContent).toBe(yaml);
    expect(pre.querySelectorAll("span")).toHaveLength(0);
  });

  it("long commands stay unfolded", () => {
    const long = Array.from({ length: 200 }, (_, i) => `echo step${i}`).join("\n");
    const { block } = mountBlock({
      name: "run",
      args: JSON.stringify({ command: long }),
      display: [{ kind: "code", source: "args", arg: "command", lang: "shell" }],
    });
    const pre = block.querySelector(".tool-code")!;
    expect(pre.textContent!.split("\n")).toHaveLength(200);
    expect(block.querySelector(".diff-expand")).toBeNull();
    expect(block.querySelectorAll(".tool-code button")).toHaveLength(0);
  });

  it("an args-sourced code part does not consume the result: the generic box still arrives", () => {
    const { block, ctrl } = mountBlock({
      name: "run",
      args: JSON.stringify({ command: "echo hi" }),
      display: [{ kind: "code", source: "args", arg: "command", lang: "shell" }],
    });
    ctrl.setResult({ output: "hi" });
    expect(block.querySelector(".tool-code")).not.toBeNull();
    const box = block.querySelector(".tool-result-box")!;
    expect(box.querySelector(".tool-box-summary")!.textContent).toBe("result — 1 lines · 2 chars");
    // The short generic body auto-opens (owner ruling): no click needed.
    expect(block.querySelector(".tool-result-pre")!.textContent).toBe("hi");
  });

  it("missing/non-string arg keys skip the code part", () => {
    const { block } = mountBlock({
      name: "run",
      args: JSON.stringify({ cmd: 42 }),
      display: [{ kind: "code", source: "args", arg: "command", lang: "shell" }],
    });
    expect(block.querySelector(".tool-code")).toBeNull();
    expect(block.querySelector(".tool-call-header")).not.toBeNull(); // framed posture stands
  });
});

describe("generic posture and fallbacks (DOM)", () => {
  it("collapsed-with-huge-result costs a clamped preview only; full bytes stay out until shown", () => {
    const { block, ctrl, click } = mountBlock({ name: "cat", args: "{}" });
    const huge = "z".repeat(500_000);
    ctrl.setResult({ output: huge });
    const box = block.querySelector(".tool-result-box")!;
    expect(box.querySelector(".tool-box-summary")!.textContent).toBe(`result — 1 lines · ${huge.length} chars`);
    // Collapsed is a clamp, not an absence: the body renders, but only the
    // capped preview bytes enter the DOM -- never the full result.
    const folded = block.querySelector(".tool-result-pre")!;
    expect(folded.classList.contains("result-folded")).toBe(true);
    expect(folded.textContent!.length).toBeLessThan(RESULT_PREVIEW_CHARS + 100);
    expect(block.innerHTML.length).toBeLessThan(5_000);
    expect(box.children).toHaveLength(3); // summary, folded pre, foot cluster

    // Folded: the cluster holds the single expand chevron.
    let foot = block.querySelector(".tool-result-foot")!;
    expect(foot.querySelectorAll("button")).toHaveLength(1);

    click(".tool-result-box .tool-box-fold-toggle");
    const pre = block.querySelector(".tool-result-pre")!;
    expect(pre.classList.contains("result-folded")).toBe(false);
    expect(pre.textContent).toContain(`${huge.length - RESULT_PREVIEW_CHARS} more chars`);
    expect(pre.textContent!.startsWith("zzz")).toBe(true);
    // Unfolded with more left: the cluster splits into [collapse | load].
    foot = block.querySelector(".tool-result-foot")!;
    expect(foot.querySelectorAll("button")).toHaveLength(2);
    const full = block.querySelector<HTMLElement>(".tool-result-box .tool-box-load")!;
    expect(full.querySelector("svg")).not.toBeNull();
    expect(full.getAttribute("aria-label")).toBe("expand further: load full result");
    full.click(); // load
    expect(block.querySelector(".tool-result-pre")!.textContent).toHaveLength(huge.length);
    // Loaded: a single-line huge result now reads !truncated AND under the
    // no-fold line cap, so the noFold posture retires the whole cluster --
    // pre-existing doctrine, not the cluster's doing.
    expect(block.querySelector(".tool-result-foot")).toBeNull();
  });

  it("pending blocks show no result box; an all-unknown array keeps the framed generic", () => {
    const { block, ctrl } = mountBlock({ name: "plot", args: "{}", display: [{ kind: "chart" }] });
    expect(block.querySelector(".tool-result-box")).toBeNull();
    expect(block.querySelector(".tool-call-header")).not.toBeNull();
    ctrl.setResult({ output: "series" });
    expect(block.querySelector(".tool-result-box")!.textContent).toContain("result — 1 lines · 6 chars");
    // Unknown kinds rendered nothing frame-worthy: no part classes anywhere.
    expect(block.querySelector(".tool-file, .tool-diff, .tool-prose, .tool-code")).toBeNull();
  });

  it("multi-part declaration order survives: prose then diff renders in that order", () => {
    const { block, ctrl } = mountBlock({
      name: "finish",
      args: JSON.stringify({ a: "x", b: "y" }),
      display: [
        { kind: "prose", source: "result", icon: "hourglass" },
        { kind: "diff", oldArg: "a", newArg: "b" },
      ],
    });
    ctrl.setResult({ output: "All done." });
    const classes = Array.from(block.children).map((c) => c.className.split(" ")[0]);
    const proseAt = classes.indexOf("tool-prose");
    const diffAt = classes.indexOf("tool-diff");
    expect(proseAt).toBeGreaterThanOrEqual(0);
    expect(diffAt).toBeGreaterThanOrEqual(0);
    expect(proseAt).toBeLessThan(diffAt);
    expect(block.querySelector(".tool-prose-md strong")).toBeNull(); // plain text renders as a paragraph
    expect(block.querySelector(".tool-prose-md")!.textContent).toContain("All done.");
  });

  it("images keep their ImagesView placement", () => {
    const { block, ctrl } = mountBlock({ name: "screenshot", args: "{}" });
    ctrl.setResult({ output: "shot", images: [{ mimeType: "image/png", skipped: true, note: "too big" }] });
    const imgs = block.querySelector(".message-images")!;
    expect(imgs.textContent).toContain("too big");
    // Images sit after the result box, last in the block.
    expect(block.children[Array.from(block.children).length - 1]).toBe(imgs as unknown as Element);
  });
});

describe("computeDiffLines fileStartLine", () => {
  it("numbers a one-line change with its real file line", () => {
    // The snippet's first line IS file line 207 (no context): gutters read
    // 207, not the snippet's 1.
    expect(computeDiffLines("b", "B", MAX_DIFF_LINES, 207)).toEqual([
      { kind: "del", text: "b", oldNo: 207 },
      { kind: "add", text: "B", newNo: 207 },
    ]);
  });

  it("shifts the context rows with the base", () => {
    // Snippet starts at file line 206: ctx 206, changed line 207 both sides,
    // trailing ctx 208.
    expect(computeDiffLines("a\nb\nc\nd", "a\nB\nc\nd", MAX_DIFF_LINES, 206)).toEqual([
      { kind: "ctx", text: "a", oldNo: 206, newNo: 206 },
      { kind: "del", text: "b", oldNo: 207 },
      { kind: "add", text: "B", newNo: 207 },
      { kind: "ctx", text: "c", oldNo: 208, newNo: 208 },
    ]);
  });

  it("keeps the two sides honest when the replacement length differs", () => {
    // 1 line replaced by 2: the trailing context shifts differently per side.
    expect(computeDiffLines("a\nb\nc", "a\nB1\nB2\nc", MAX_DIFF_LINES, 10)).toEqual([
      { kind: "ctx", text: "a", oldNo: 10, newNo: 10 },
      { kind: "del", text: "b", oldNo: 11 },
      { kind: "add", text: "B1", newNo: 11 },
      { kind: "add", text: "B2", newNo: 12 },
      { kind: "ctx", text: "c", oldNo: 12, newNo: 13 },
    ]);
  });

  it("absent or invalid fileStartLine falls back to the snippet's 1..N", () => {
    expect(computeDiffLines("b", "B").map((l) => l.oldNo ?? l.newNo)).toEqual([1, 1]);
    expect(computeDiffLines("b", "B", MAX_DIFF_LINES, 0).map((l) => l.oldNo ?? l.newNo)).toEqual([1, 1]);
    expect(computeDiffLines("b", "B", MAX_DIFF_LINES, 2.5).map((l) => l.oldNo ?? l.newNo)).toEqual([1, 1]);
  });
});

describe("diff gutters follow the result's startLine (DOM)", () => {
  it("numbers rows from the file, not the snippet", () => {
    const { block, ctrl } = mountBlock({
      name: "change",
      args: JSON.stringify({ a: "one\ntwo\nthree", b: "one\nTWO\nthree" }),
      display: [{ kind: "diff", oldArg: "a", newArg: "b" }],
    });
    ctrl.setResult({ output: "ok", startLine: 206 });
    const rows = Array.from(block.querySelectorAll(".diff-row"));
    // ctx 206, del 207, add 207, ctx 208 -- the empty cell per side stands.
    expect(rows.map((r) => r.querySelector(".diff-ln-old")!.textContent)).toEqual(["206", "207", "", "208"]);
    expect(rows.map((r) => r.querySelector(".diff-ln-new")!.textContent)).toEqual(["206", "", "207", "208"]);
  });

  it("without a startLine the snippet's own 1..N stands (old logs, old servers)", () => {
    const { block, ctrl } = mountBlock({
      name: "change",
      args: JSON.stringify({ a: "one\ntwo\nthree", b: "one\nTWO\nthree" }),
      display: [{ kind: "diff", oldArg: "a", newArg: "b" }],
    });
    ctrl.setResult({ output: "ok" });
    const rows = Array.from(block.querySelectorAll(".diff-row"));
    expect(rows.map((r) => r.querySelector(".diff-ln-old")!.textContent)).toEqual(["1", "2", "", "3"]);
  });
});

// ── metaFacts: the curated envelope strip (owner ruling 2026-11-18) ─────────
// One table, every key the house tools actually stamp. The contract: a fact
// renders only when the envelope CARRIES it (absent = omitted, never
// invented), keys the block header already says never appear, and the
// ordering is the strip's fixed register.

describe("metaFacts (curated envelope facts)", () => {
  it("speaks only what is carried: bash exit + truncation, error tint on nonzero", () => {
    expect(metaFacts({ command: "ls", exit_code: "0" })).toEqual([{ text: "exit 0", err: false }]);
    expect(metaFacts({ exit_code: "1", truncated: "true" })).toEqual([
      { text: "exit 1", err: true },
      { text: "truncated", err: false },
    ]);
  });

  it("the read window speaks its lines once; a bare total only rides alone", () => {
    expect(metaFacts({ showing: "1-120 (of 945 total)", total_lines: "945" })).toEqual([
      { text: "lines 1-120 of 945", err: false },
    ]);
    expect(metaFacts({ total_lines: "12" })).toEqual([{ text: "12 lines", err: false }]);
    // An unparsable window still speaks (verbatim), never silently drops.
    expect(metaFacts({ showing: "all" })).toEqual([{ text: "lines all", err: false }]);
  });

  it("edit-family and the byte facts carry their honest labels", () => {
    expect(metaFacts({ match_count: "2", lines_replaced: "5", start_line: "42", path: "/p" })).toEqual([
      { text: "2 matches", err: false },
      { text: "-> 5 lines", err: false },
    ]);
    expect(metaFacts({ duration_ms: "12", output_lines: "3", output_bytes: "90", body_length: "90" })).toEqual([
      { text: "12 ms", err: false },
      { text: "3 lines", err: false },
      { text: "90 bytes", err: false },
      { text: "90 bytes", err: false },
    ]);
  });

  it("an envelope of only-uncarated keys speaks NOTHING (but still exists: the disclosure covers it)", () => {
    // path/command/pattern are the header's beat; offset/limit are subsumed
    // by the window. None of them get a segment.
    expect(metaFacts({ path: "/p", command: "ls", pattern: "x", offset: "0", limit: "10" })).toEqual([]);
  });

  it("undefined envelope, undefined facts", () => {
    expect(metaFacts(undefined)).toEqual([]);
  });
});

// ── Openable paths (DOM) ────────────────────────────────────────────────────
// The declared path is the open affordance: the header row carries it
// VERBATIM on data-open-path, a kind:"path" part renders that header alone,
// and the envelope's stamped file/run_dir ride the meta strip as clickable
// facts. The sink is registered over the mounted block; the markup contract
// is what this pins.

describe("openable paths (DOM)", () => {
  function mountedWithSink(init: MountInit) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const opened: string[] = [];
    const revealed: string[] = [];
    const teardown = registerFileLinkClicks(document.body, {
      openPath: (p) => opened.push(p),
      revealDir: (p) => revealed.push(p),
      notice: () => {},
    });
    const ctrl = new ToolBlockController(host as unknown as DomNode, init);
    return { host, ctrl, opened, revealed, teardown };
  }

  it("a file part's path header is a button; clicking it opens the verbatim path", () => {
    const { host, ctrl, opened, teardown } = mountedWithSink({
      name: "read",
      args: JSON.stringify({ path: "src/deep/readme.md" }),
      display: [{ kind: "file", pathArg: "path" }],
    });
    try {
      ctrl.setResult({ output: "one\ntwo" });
      const path = host.querySelector<HTMLElement>(".part-path")!;
      expect(path.tagName).toBe("BUTTON");
      expect(path.getAttribute("data-open-path")).toBe("src/deep/readme.md");
      path.click();
      expect(opened).toEqual(["src/deep/readme.md"]);
    } finally {
      teardown();
      host.remove();
    }
  });

  it("kind:path renders a header-only row for the declared arg and skips without it", () => {
    const declared = mountedWithSink({
      name: "workflow_validate",
      args: JSON.stringify({ file: "/wf/ci.workflow.yaml" }),
      display: [{ kind: "path", pathArg: "file" }],
    });
    try {
      const head = declared.host.querySelector(".tool-path .part-head")!;
      expect(head.querySelector(".part-path-base")!.textContent).toBe("ci.workflow.yaml");
      expect(declared.host.querySelector(".tool-file")).toBeNull(); // header only, no body
      head.querySelector<HTMLElement>(".part-path")!.click();
      expect(declared.opened).toEqual(["/wf/ci.workflow.yaml"]);
    } finally {
      declared.teardown();
      declared.host.remove();
    }
    // yaml mode: no file arg -- the part skips and nothing paints.
    const { host, teardown } = mountedWithSink({
      name: "workflow_validate",
      args: JSON.stringify({ yaml: "version: 1" }),
      display: [{ kind: "path", pathArg: "file" }],
    });
    try {
      expect(host.querySelector(".tool-path")).toBeNull();
    } finally {
      teardown();
      host.remove();
    }
  });

  it("a stamped run_dir rides the meta strip as a reveal row; a file as an open row", () => {
    const { host, ctrl, opened, revealed, teardown } = mountedWithSink({
      name: "workflow_dispatch",
      args: JSON.stringify({ file: "ci" }),
    });
    try {
      ctrl.setResult({ output: "run r1 dispatched", meta: { run_id: "r1", run_dir: "/runs/r1" } });
      const chip = host.querySelector<HTMLElement>(".tool-meta-link")!;
      expect(chip.textContent).toBe("run dir r1");
      expect(chip.getAttribute("data-reveal-dir")).toBe("/runs/r1");
      chip.click();
      expect(revealed).toEqual(["/runs/r1"]);
      expect(opened).toEqual([]);
    } finally {
      teardown();
      host.remove();
    }
    const saved = mountedWithSink({ name: "workflow_validate", args: "{}" });
    try {
      saved.ctrl.setResult({ output: "saved", meta: { file: "/wf/ci.workflow.yaml" } });
      const chip = saved.host.querySelector<HTMLElement>(".tool-meta-link")!;
      expect(chip.textContent).toBe("file ci.workflow.yaml");
      expect(chip.getAttribute("data-open-path")).toBe("/wf/ci.workflow.yaml");
      chip.click();
      expect(saved.opened).toEqual(["/wf/ci.workflow.yaml"]);
    } finally {
      saved.teardown();
      saved.host.remove();
    }
  });
});
