// The file-body seam (src/utils/syntax/file-runs.ts): the dispatch both
// terminal sinks and the webui tool block read, so a `.md` or a `.py` read
// colors the same everywhere. The sinks' own pins live beside their renderers
// (tests/utils/cli/code-render.test.ts, tests/extensions/webui-tool-block.test.tsx,
// tests/dom-helper/message-list.test.ts); this file pins the contract they
// share -- who owns a lang, what a body's runs look like, and which langs a
// lazy sink has to fetch before a markdown body can finish coloring.

import { describe, it, expect } from "bun:test";
import { getTokenizer, guessLangForBase, SYNTAX_MANIFEST } from "@utils/syntax/index.ts";
import { fileLangsToLoad, fileRuns, hasFileScanner } from "@utils/syntax/file-runs.ts";

describe("hasFileScanner", () => {
  it("counts a registry scanner and markdown's doc scanner alike", () => {
    expect(hasFileScanner("python")).toBe(true);
    expect(getTokenizer("markdown")).toBeUndefined(); // the registry stays scannerless
    expect(hasFileScanner("markdown")).toBe(true); // ...but the seam still has a scanner
    expect(hasFileScanner("cobol")).toBe(false);
  });
});

describe("generality: every name the guess table can answer is colorable", () => {
  it("no extension or basename a sink guesses falls through to plain", () => {
    // The read tool can land on any file, so the seam must cover the WHOLE
    // table, not the langs a test happened to remember. Every extension and
    // basename the manifest advertises (plus markdown's own pair, which the
    // manifest deliberately does not carry) has a scanner to drive.
    const names = new Set<string>(["a.md", "a.markdown"]);
    for (const entry of SYNTAX_MANIFEST) {
      for (const ext of entry.extensions ?? []) names.add(`a.${ext}`);
      for (const base of entry.basenames ?? []) names.add(base);
    }
    expect(names.size).toBeGreaterThan(60); // vacuity guard
    for (const name of names) {
      const lang = guessLangForBase(name);
      expect(lang, `${name}: guessed lang`).not.toBeNull();
      expect(hasFileScanner(lang!), `${name} -> ${lang}: scanner`).toBe(true);
    }
  });
});

describe("fileRuns", () => {
  it("is plain (undefined) for no lang and for a lang with no scanner", () => {
    expect(fileRuns("x", undefined)).toBeUndefined();
    expect(fileRuns("x", "cobol")).toBeUndefined();
  });

  it("tokenizes per line and is lossless for a registry lang", () => {
    const text = "def f(x):\n    return 1\n";
    const runs = fileRuns(text, "python")!;
    expect(runs).toHaveLength(3); // two lines plus the empty tail
    expect(runs.map((line) => line.map((r) => r.text).join("")).join("\n")).toBe(text);
  });

  it("markdown carries fence state across lines and never drops a byte", () => {
    const text = "# T\n\n```py\nx = 1  # note\n```\nplain\n";
    const runs = fileRuns(text, "markdown")!;
    expect(runs).toHaveLength(text.split("\n").length);
    expect(runs.map((line) => line.map((r) => r.text).join("")).join("\n")).toBe(text);
    // The body line ran through python, so its `#` is a comment.
    expect(runs[3]!.some((r) => r.type === "comment")).toBe(true);
    // The fence rules are markdown's own class.
    expect(runs[2]![0]!.type).toBe("fence");
  });
});

describe("fileLangsToLoad (the lazy sink's fetch set)", () => {
  it("names nothing for plain and the lang itself for a registry lang", () => {
    expect(fileLangsToLoad("x", undefined)).toEqual([]);
    expect(fileLangsToLoad("x", "python")).toEqual(["python"]);
  });

  it("markdown pulls its fences' langs (and the frontmatter yaml), never itself", () => {
    const doc = "---\nkey: 1\n---\n\n```sh\necho hi\n```\n";
    const langs = fileLangsToLoad(doc, "markdown");
    expect(langs).toContain("yaml"); // frontmatter content
    expect(langs).toContain("shell"); // the fence
    expect(langs).not.toContain("markdown"); // its scanner is already in hand
  });

  it("a doc with no resolvable fences asks for nothing", () => {
    expect(fileLangsToLoad("# T\n\nplain prose\n", "markdown")).toEqual([]);
  });
});