// Direct unit tests for the comment-preserving JSONC editor
// (src/core/config/json-edit.ts). The route tests cover the transaction
// around these functions; this file pins the byte surgery itself: locator
// geometry, insert formatting, the comment-run/cut doctrines, fail-closed
// refusals, the verify read-back -- each expectation traced through the code.

import { describe, it, expect } from "bun:test";
import {
  buildChainText,
  editArrayText,
  editConfigText,
  locateJsonStructure,
  verifyEdit,
} from "@core/config/json-edit.ts";
import { formatKeyPath, type KeySeg } from "@core/config/key-path.ts";
import { stripJsonc } from "@utils/jsonc.ts";

const paths = (text: string): string[] | null => {
  const located = locateJsonStructure(text);
  return located ? located.members.map((m) => formatKeyPath(m.segs)) : null;
};

describe("locateJsonStructure", () => {
  it("records members by path, objects by node, arrays keyed by spellPath", () => {
    const text = '{\n  "a": { "b": 1 },\n  "providers": [{ "url": "u0" }, { "url": "u1" }]\n}';
    const located = locateJsonStructure(text)!;
    // Push order is POST-order: a container's member lands after its own subtree.
    expect(paths(text)).toEqual(["a.b", "a", "providers[0].url", "providers[0]", "providers[1].url", "providers[1]", "providers"]);
    const arr = located.arrays.get("providers")!;
    expect(arr.memberCount).toBe(2);
    expect(text[arr.close]).toBe("]");
    expect(text[arr.lastValueEnd - 1]).toBe("}");
    const url0 = located.members.find((m) => formatKeyPath(m.segs) === "providers[0].url")!;
    expect(text.slice(url0.valueStart, url0.valueEnd)).toBe('"u0"');
  });
  it("accepts the trailing-comma grace", () => {
    expect(paths('{\n  "a": 1,\n}')).toEqual(["a"]);
  });
  it("comments are invisible; strings are content", () => {
    expect(paths('{\n  // } ] " } {\n  "url": "http://x //y",\n  /* } */ "b": "a\\\"}"\n}')).toEqual(["url", "b"]);
  });
  it("arrays map keys normalize like checkKeys", () => {
    expect(locateJsonStructure('{"ProviderS": [1]}')!.arrays.get("providers")).toBeDefined();
  });
  it("fails closed: BOM, non-object root, trailing garbage, unterminated string, hostile depth", () => {
    expect(locateJsonStructure("\uFEFF{}")).toBeNull();
    expect(locateJsonStructure("[1]")).toBeNull();
    expect(locateJsonStructure('{"a": 1} x')).toBeNull();
    expect(locateJsonStructure('{"a": "oops}')).toBeNull();
    const deep = "[".repeat(300) + "]".repeat(300);
    expect(locateJsonStructure(deep)).toBeNull();
  });
});

describe("editConfigText", () => {
  it("replaces in place; siblings and their comments ride byte-identical", () => {
    const text = '{\n  "a": 1, // keep\n  "b": 2\n}';
    expect(editConfigText(text, ["a"], "2")).toEqual({ ok: true, newText: '{\n  "a": 2, // keep\n  "b": 2\n}' });
  });
  it("inserts an absent key with formatting borrowed from its object", () => {
    const text = '{\n  "x": {\n    "y": 1\n  }\n}';
    const edit = editConfigText(text, ["x", "z"], "true");
    expect(edit.ok).toBe(true);
    expect(edit.ok && edit.newText).toBe('{\n  "x": {\n    "y": 1,\n    "z": true\n  }\n}');
  });
  it("stays inline when the object lives on one line", () => {
    const edit = editConfigText('{"a": 1}', ["b"], "2");
    expect(edit.ok && edit.newText).toBe('{"a": 1, "b": 2}');
  });
  it("a comment glued to the last value stays with it; the comma hangs before it", () => {
    const edit = editConfigText('{\n  "a": 1 // one\n}', ["b"], "2");
    expect(edit.ok && edit.newText).toBe('{\n  "a": 1, // one\n  "b": 2\n}');
  });
  it("an existing trailing comma rises to separator; the file keeps one comma", () => {
    const edit = editConfigText('{\n  "a": 1, // one\n}', ["b"], "2");
    expect(edit.ok && edit.newText).toBe('{\n  "a": 1, // one\n  "b": 2\n}');
  });
  it("creates absent ancestors as a chain at the deepest existing object", () => {
    const edit = editConfigText('{\n  "top": 1\n}', ["w", "q"], '"v"');
    // multiline is borrowed from the target object: the chain unfolds line by line
    expect(edit.ok && edit.newText).toBe('{\n  "top": 1,\n  "w": {\n    "q": "v"\n  }\n}');
  });
  it("matches the normalized path, writes at the file's own spelling", () => {
    const edit = editConfigText('{"core-tools": {"Port": 1}}', ["coreTools", "port"], "2");
    expect(edit.ok && edit.newText).toBe('{"core-tools": {"Port": 2}}');
  });
  it("refuses: empty text, unparseable text, duplicates on the path, array ancestors", () => {
    expect(editConfigText("  \n", ["a"], "1")).toEqual({ ok: false, reason: "empty" });
    expect(editConfigText("nonsense", ["a"], "1")).toEqual({ ok: false, reason: "unparseable" });
    expect(editConfigText("\uFEFF{}", ["a"], "1")).toEqual({ ok: false, reason: "unparseable" });
    expect(editConfigText('{\n  "a": 1,\n  "a": 2\n}', ["a"], "3")).toEqual({ ok: false, reason: "duplicate", conflict: "a" });
    // duplicate ANCESTOR: writing w.c is ambiguous because "w" itself is doubled
    expect(editConfigText('{"w": {"c": 1}, "W": {"d": 2}}', ["w", "c"], "3")).toEqual({ ok: false, reason: "duplicate", conflict: "w" });
    expect(editConfigText('{"providers": []}', ["providers", "url"], "1")).toEqual({ ok: false, reason: "ancestor", conflict: "providers" });
  });
});

describe("verifyEdit", () => {
  it("accepts exactly one occurrence of the canonical value, through JSONC", () => {
    expect(verifyEdit('{"a": 2}', ["a"], 2)).toBe(true);
    expect(verifyEdit('{\n  // c\n  "a": [1, 2,] // t\n}', ["a"], [1, 2])).toBe(true); // trailing comma inside the value
    expect(verifyEdit('{"core-tools": {"Port": 2}}', ["CORE_TOOLS", "PORT"], 2)).toBe(true);
  });
  it("trips rollback on mismatch, ambiguity, absence, or a file that stopped parsing", () => {
    expect(verifyEdit('{"a": 1}', ["a"], 2)).toBe(false);
    expect(verifyEdit('{\n"a": 1,\n"a": 2\n}', ["a"], 1)).toBe(false); // the read-back must not sit on an ambiguity
    expect(verifyEdit('{"a": 1}', ["b"], 1)).toBe(false);
    expect(verifyEdit('{"a": 1,,}', ["a"], 1)).toBe(false);
  });
});

describe("buildChainText", () => {
  it("prints inline and multiline chains", () => {
    expect(buildChainText(["a"], '"s"', "", false)).toBe('"a": "s"');
    expect(buildChainText(["a", "b"], "1", "", false)).toBe('"a": { "b": 1 }');
    expect(buildChainText(["a", "b"], "1", "  ", true)).toBe('"a": {\n    "b": 1\n  }');
  });
});

describe("editArrayText", () => {
  const list = '{\n  "providers": [\n    { "name": "a" }, // first\n    { "name": "b" },\n    { "name": "c" }\n  ]\n}';
  const at = (text: string) => locateJsonStructure(text)!;

  it("appends with the array's own multiline formatting", () => {
    const edit = editArrayText(list, at(list), "append", ["providers"], { entry: '{"name": "d"}' });
    expect(edit.ok && edit.newText).toBe('{\n  "providers": [\n    { "name": "a" }, // first\n    { "name": "b" },\n    { "name": "c" },\n    {"name": "d"}\n  ]\n}');
  });
  it("appends into an empty array inline", () => {
    const text = '{"p": []}';
    const edit = editArrayText(text, at(text), "append", ["p"], { entry: "1" });
    expect(edit.ok && edit.newText).toBe('{"p": [1]}');
  });
  it("interior remove keeps the predecessor's comment; the successor's element rises onto its line", () => {
    const edit = editArrayText(list, at(list), "remove", ["providers"], { index: 1 });
    expect(edit.ok && edit.newText).toBe('{\n  "providers": [\n    { "name": "a" }, // first\n    { "name": "c" }\n  ]\n}');
  });
  it("last remove kills the preceding separator comma; no trailing comma orphans", () => {
    const edit = editArrayText(list, at(list), "remove", ["providers"], { index: 2 });
    expect(edit.ok && edit.newText).toBe('{\n  "providers": [\n    { "name": "a" }, // first\n    { "name": "b" }\n  ]\n}');
  });
  it("a bare JSONC trailing comma dies with the last element", () => {
    const text = '{\n  "p": [\n    1,\n    2,\n  ]\n}';
    const edit = editArrayText(text, at(text), "remove", ["p"], { index: 1 });
    expect(edit.ok && edit.newText).toBe('{\n  "p": [\n    1\n  ]\n}');
  });
  it("first remove folds the element's line into the bracket; successor line survives", () => {
    const text = '{\n  "p": [\n    1,\n    2\n  ]\n}';
    const edit = editArrayText(text, at(text), "remove", ["p"], { index: 0 });
    expect(edit.ok && edit.newText).toBe('{\n  "p": [\n    2\n  ]\n}');
  });
  it("a comment glued to the removed line dies with it -- the pinned exception", () => {
    const text = '{\n  "p": [\n    1, // dead\n    2\n  ]\n}';
    const edit = editArrayText(text, at(text), "remove", ["p"], { index: 0 });
    expect(edit.ok && edit.newText).toBe('{\n  "p": [\n    2\n  ]\n}');
  });
  it("refuses: no array at the path, index past the end", () => {
    expect(editArrayText('{"p": [1]}', at('{"p": [1]}'), "remove", ["q"], { index: 0 })).toEqual({ ok: false, reason: "no-array" });
    expect(editArrayText('{"p": [1]}', at('{"p": [1]}'), "remove", ["p"], { index: 5 })).toEqual({ ok: false, reason: "out-of-range" });
  });
  it("every ok edit above re-locates and verifies as JSON", () => {
    const cases: Array<[string, KeySeg[], { entry?: string; index?: number }]> = [
      [list, ["providers"], { entry: '{"name": "d"}' }],
      [list, ["providers"], { index: 1 }],
      [list, ["providers"], { index: 2 }],
    ];
    for (const [text, segs, args] of cases) {
      const edit = editArrayText(text, at(text), args.index === undefined ? "append" : "remove", segs, args);
      expect(edit.ok).toBe(true);
      // JSONC files: strip before the parse (the loader's equivalence).
      if (edit.ok) expect(() => JSON.parse(stripJsonc(edit.newText).text)).not.toThrow();
    }
  });
});
