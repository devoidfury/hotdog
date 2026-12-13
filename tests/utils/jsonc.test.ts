// Tests for the JSONC lexical layer (src/utils/jsonc.ts): the string-only
// primitives behind `hotdog rescue`, the boot peek, manifest diagnostics and
// the settings editor.

import { describe, it, expect } from "bun:test";
import { findJsonError, lineColAt, maskJsonc, maskJsoncComments, scanStringValues, scanTopLevelKeys, stripJsonc } from "@utils/jsonc.ts";

describe("stripJsonc", () => {
  it("removes line and block comments with line numbers", () => {
    const src = '{\n// hey\n"a": 1 /* x */\n/* multi\nline */\n}\n';
    const { text, issues } = stripJsonc(src);
    expect(JSON.parse(text)).toEqual({ a: 1 });
    expect(text.split("\n").length).toBe(src.split("\n").length);
    expect(issues).toEqual([
      { kind: "comment", line: 2 },
      { kind: "comment", line: 3 },
      { kind: "comment", line: 4 },
    ]);
  });

  it("leaves // inside strings untouched", () => {
    const src = '{"url": "http://example.com//path"} // trailing\n';
    const { text, issues } = stripJsonc(src);
    expect(JSON.parse(text)).toEqual({ url: "http://example.com//path" });
    expect(issues).toEqual([{ kind: "comment", line: 1 }]);
  });

  it("removes trailing commas before } and ] but keeps separators", () => {
    const src = '{"a": [1, 2,], "b": {"c": 1,},}';
    const { text, issues } = stripJsonc(src);
    expect(JSON.parse(text)).toEqual({ a: [1, 2], b: { c: 1 } });
    expect(issues.map((i) => i.kind)).toEqual([
      "trailing-comma",
      "trailing-comma",
      "trailing-comma",
    ]);
  });

  it("flags a BOM", () => {
    const { text, issues } = stripJsonc('\uFEFF{"a": 1}');
    expect(JSON.parse(text)).toEqual({ a: 1 });
    expect(issues).toEqual([{ kind: "bom", line: 1 }]);
  });
});

describe("findJsonError", () => {
  it("accepts valid JSON incl. escapes and number formats", () => {
    const ok =
      '{"a":"\\/\\u0041\\n","b":-0.5e+3,"c":[1,2,{"d":null}],"e":true,"f":false}';
    expect(findJsonError(ok)).toBeNull();
  });

  it("rejects trailing garbage after a complete value", () => {
    expect(findJsonError('{"a": 1} x')).toBe(9);
  });

  it("points at the token after a missing separator", () => {
    const src = "[1 2]";
    const idx = findJsonError(src);
    expect(idx).toBe(3); // the "2" where a comma/']' was expected
  });

  it("flags leading zeros, unterminated strings, and missing colons", () => {
    expect(findJsonError("01")).not.toBeNull();
    expect(findJsonError('{"a": "x')).not.toBeNull();
    expect(findJsonError('{"a" 1}')).not.toBeNull();
  });

  it("agrees with JSON.parse on a fuzz set", () => {
    const samples = [
      "",
      "{}",
      "[]",
      "nul",
      '{"a":}',
      '{"a":1,}',
      '[,1]',
      '"unterminated',
      '{"a": 1} ',
      '{"a":"\\"ok"}',
      "1e",
      "-",
      '{"":""}',
    ];
    for (const s of samples) {
      let parseOk = true;
      try {
        JSON.parse(s);
      } catch {
        parseOk = false;
      }
      const scanOk = findJsonError(s) === null;
      expect([s, scanOk]).toEqual([s, parseOk]);
    }
  });
});

describe("scanTopLevelKeys", () => {
  it("reports only depth-1 keys and ignores braces inside strings", () => {
    const src =
      '{\n  "a": 1,\n  "s": "has { and \\" and [",\n  "o": {"b": {"c": 2}},\n  "arr": [{"d": 3}]\n}\n';
    const keys = scanTopLevelKeys(src);
    expect(keys.map((k) => k.key)).toEqual(["a", "s", "o", "arr"]);
    expect(keys[1]!.line).toBe(3);
  });
});

describe("scanStringValues", () => {
  it("reports value strings, never keys, with quote index and line", () => {
    const src = '{\n  "a": "one",\n  "s": "has : and \\" inside",\n  "arr": ["x", 1]\n}\n';
    const values = scanStringValues(src, 10);
    expect(values.map((v) => v.value)).toEqual(["one", 'has : and \\" inside', "x"]);
    expect(values.map((v) => v.line)).toEqual([2, 3, 4]);
    expect(src[values[0]!.index]).toBe('"');
  });

  it("respects maxDepth", () => {
    const src = '{"a": {"b": "deep"}, "c": "shallow"}';
    expect(scanStringValues(src, 1).map((v) => v.value)).toEqual(["shallow"]);
    expect(scanStringValues(src, 2).map((v) => v.value)).toEqual(["deep", "shallow"]);
  });
});

describe("lineColAt", () => {
  it("counts lines and columns", () => {
    const t = "ab\ncde\nx";
    expect(lineColAt(t, 0)).toEqual({ line: 1, column: 1 });
    expect(lineColAt(t, 3)).toEqual({ line: 2, column: 1 });
    expect(lineColAt(t, 7)).toEqual({ line: 3, column: 1 });
  });
});

// ── maskJsoncComments ────────────────────────────────────────────────────────

describe("maskJsoncComments", () => {
  it("blanks comments to spaces, keeps newlines, length, and everything else", () => {
    const src = '{\n  // hi\n  "a": 1, /* x\n y */ "b": 2\n}\n';
    const m = maskJsoncComments(src);
    expect(m.length).toBe(src.length);
    expect(m).toBe('{\n       \n  "a": 1,     \n      "b": 2\n}\n');
  });
  it("walks strings untouched: //, /*, escaped quotes are content", () => {
    const src = '{"u": "http://x /*y*/ \\"z", "ok": 1} // tail';
    const m = maskJsoncComments(src);
    expect(m).toBe('{"u": "http://x /*y*/ \\"z", "ok": 1}        ');
  });
  it("keeps the BOM and trailing commas byte-for-byte (the locator's grace)", () => {
    const src = "\uFEFF{\"a\": [1, 2,]}\n";
    expect(maskJsoncComments(src)).toBe(src);
  });
});

// ── maskJsonc ────────────────────────────────────────────────────────────────

describe("maskJsonc", () => {
  it("blanks BOM, comments and trailing commas at identical offsets", () => {
    const src = "\uFEFF{\n  // hi\n  \"a\": [1, 2,],\n}\n";
    const m = maskJsonc(src);
    expect(m.length).toBe(src.length);
    expect(m[0]).toBe(" ");
    expect(m[0]).not.toBe("\uFEFF");
    expect(JSON.parse(m)).toEqual({ a: [1, 2] });
  });
  it("leaves string content alone: commas and closers inside strings survive", () => {
    const src = '{"s": "x, }, ]", }';
    const m = maskJsonc(src);
    expect(m).toBe('{"s": "x, }, ]"  }');
    expect(JSON.parse(m)).toEqual({ s: "x, }, ]" });
  });
  it("agrees with stripJsonc's parse view", () => {
    const src = '{\n  // note\n  "a": "b /* not a comment */",\n  "c": {"d": [1,]},\n}\n';
    expect(JSON.parse(maskJsonc(src))).toEqual(JSON.parse(stripJsonc(src).text));
  });
});
