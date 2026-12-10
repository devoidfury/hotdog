// notes-store expansion lever: unit tests for the pure scanner
// (expand.ts) plus handler-level tests that drive the real PROVIDER_RESPONSE
// hook over a real sidecar. Same fixture discipline as notes-store.test.ts:
// HOTDOG_DATA_DIR is pinned to a fresh temp dir, hooks are driven directly,
// no core double, no mock.module.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolContext } from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import type { StreamResult } from "@core/llm-client/stream-processor.ts";
import { create as createNotesStore } from "@experimental/notes-store/index.ts";
import { expandMarkers, MARKER_CLOSE, MARKER_OPEN } from "@experimental/notes-store/expand.ts";
import { NotesStoreRegistry } from "@experimental/notes-store/store.ts";
import { NoteTool } from "@experimental/notes-store/tools.ts";

const savedDataDir = process.env.HOTDOG_DATA_DIR;
let dataRoot = "";

beforeAll(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "hotdog-notes-expand-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

/** Build a marker literally: `[-unpack-[key]-unpack-]`. */
function marker(key: string): string {
  return "[-unpack-[" + key + "]-unpack-]";
}

function lookup(values: Record<string, string>) {
  return (key: string): string | undefined => values[key];
}

describe("expandMarkers -- grammar constants", () => {
  it("pins the distinct open/close marker tokens", () => {
    expect(MARKER_OPEN).toBe("[-unpack-[");
    expect(MARKER_CLOSE).toBe("]-unpack-]");
  });
});

describe("expandMarkers -- prose text", () => {
  it("expands a marker inline, leaving surrounding text alone", () => {
    const r = expandMarkers("before " + marker("a") + " after", lookup({ a: "VALUE" }));
    expect(r.text).toBe("before VALUE after");
    expect(r.missingKeys).toEqual([]);
  });

  it("expands adjacent markers", () => {
    const r = expandMarkers(marker("a") + marker("b"), lookup({ a: "A", b: "B" }));
    expect(r.text).toBe("AB");
  });

  it("expands markers at string boundaries and as the whole text", () => {
    const values = lookup({ a: "A" });
    expect(expandMarkers(marker("a"), values).text).toBe("A");
    expect(expandMarkers("x" + marker("a"), values).text).toBe("xA");
    expect(expandMarkers(marker("a") + "x", values).text).toBe("Ax");
  });

  it("expanded values are inert -- never rescanned, never reported", () => {
    // a's value looks like a marker for an UNDEFINED key, and c's value looks
    // like one too; if values were rescanned, "b"/"ghost" would surface.
    const values = lookup({
      a: "[-unpack-[b]-unpack-]",
      c: "[-unpack-[ghost]-unpack-]",
    });
    const r = expandMarkers(marker("a") + marker("c"), values);
    expect(r.text).toBe("[-unpack-[b]-unpack-][-unpack-[ghost]-unpack-]");
    expect(r.missingKeys).toEqual([]);
  });

  it("the escape hatch outputs the literal marker, backslash consumed", () => {
    const r = expandMarkers("\\[-unpack-[a]-unpack-]", lookup({ a: "A" }));
    expect(r.text).toBe("\[-unpack-[a]-unpack-]");
    expect(r.missingKeys).toEqual([]);
  });

  it("the escape works for defined keys; a marker after the escaped one still expands", () => {
    const r = expandMarkers("\\[-unpack-[a]-unpack-] " + marker("b"), lookup({ a: "A", b: "B" }));
    expect(r.text).toBe("\[-unpack-[a]-unpack-] B");
  });

  it("a lone backslash is literal; the second of two backslashes is the hatch", () => {
    // Text mode: `\\[-unpack-[a]-unpack-]` -> the first backslash is
    // literal, the second is immediately before the opening and escapes it.
    expect(expandMarkers("\\\\[-unpack-[a]-unpack-]", lookup({ a: "A" })).text).toBe("\\[-unpack-[a]-unpack-]");
    expect(expandMarkers("a\\b", lookup({})).text).toBe("a\\b");
  });

  it("an escaped opening with no close still consumes the backslash", () => {
    // The rule is anchored on the opening `[-unpack-[`: the escape fires
    // there, whether or not the marker would have closed.
    expect(expandMarkers("\\[-unpack-[a", lookup({ a: "A" })).text).toBe("[-unpack-[a");
  });

  it("undefined key: reported, and the span is emitted verbatim", () => {
    const r = expandMarkers("x " + marker("ghost") + " y", lookup({}));
    expect(r.text).toBe("x " + marker("ghost") + " y");
    expect(r.missingKeys).toEqual(["ghost"]);
  });

  it("collects missing keys in order of first use, deduplicated", () => {
    const r = expandMarkers(
      marker("x") + " then " + marker("y") + " then " + marker("x"),
      lookup({ y: "Y" }),
    );
    // y is defined here; only x is missing -- but x appears twice.
    expect(r.missingKeys).toEqual(["x"]);
    expect(r.text).toBe(marker("x") + " then Y then " + marker("x"));
    const both = expandMarkers(marker("x") + marker("y"), lookup({}));
    expect(both.missingKeys).toEqual(["x", "y"]);
  });

  it("malformed keys are not markers -- verbatim, never reported", () => {
    const values = lookup({ a: "A" });
    const lookalikes = [
      marker("1abc"), // digit-first
      "[-unpack-[]-unpack-]", // empty key
      marker("a b"), // space breaks the key run
      marker("a/b"), // foreign character breaks the run
      "[-unpack-[" + "k".repeat(65) + "]-unpack-]", // over-length key
      "[-unpackX[a", // not the marker opening (X breaks the token)
      "[-unpack-[a]-unpack", // the close token mangled: no marker
      "[-unpack-[a", // unclosed at end of text
      "[-unpack-[", // the opening alone, no key
      "", // empty text
    ];
    for (const input of lookalikes) {
      const r = expandMarkers(input, values);
      expect(r.text).toBe(input);
      expect(r.missingKeys).toEqual([]);
    }
  });

  it("a 64-character key is valid; a 65th character breaks it", () => {
    const k64 = "k".repeat(64);
    expect(expandMarkers(marker(k64), lookup({ [k64]: "V" })).text).toBe("V");
    const k65 = marker("k".repeat(65));
    expect(expandMarkers(k65, lookup({})).text).toBe(k65);
  });

  it("nested-looking markers: the outer is text, the inner expands", () => {
    // An opening immediately followed by another opening: the outer span's
    // key run is empty (the next char is the inner opening's `[`), so the
    // outer is text and the inner marker expands.
    const r = expandMarkers("[-unpack-[" + marker("a"), lookup({ a: "A" }));
    expect(r.text).toBe("[-unpack-[A");
    expect(r.missingKeys).toEqual([]);
  });

  it("a well-formed marker embedded right after a malformed span still expands", () => {
    // Single pass, left to right, no backtracking: the malformed span is
    // verbatim, and the well-formed marker right after it expands.
    const r = expandMarkers(marker("1bad") + marker("real"), lookup({ real: "R" }));
    expect(r.text).toBe(marker("1bad") + "R");
    expect(r.missingKeys).toEqual([]);
  });
});

describe("expandMarkers -- JSON arguments", () => {
  it("expands a marker that is an entire JSON string value; JSON stays valid", () => {
    const args = '{"msg": "' + marker("a") + '"}';
    const r = expandMarkers(args, lookup({ a: "hello world" }), { json: true });
    expect(r.text).toBe('{"msg": "hello world"}');
    expect(JSON.parse(r.text)).toEqual({ msg: "hello world" });
  });

  it("markers at JSON string boundaries expand", () => {
    const values = lookup({ a: "A" });
    const lead = expandMarkers('{"msg": "' + marker("a") + 'tail"}', values, { json: true });
    expect(JSON.parse(lead.text)).toEqual({ msg: "Atail" });
    const trail = expandMarkers('{"msg": "head' + marker("a") + '"}', values, { json: true });
    expect(JSON.parse(trail.text)).toEqual({ msg: "headA" });
  });

  it("escapes quotes, backslashes, and newlines in inserted values", () => {
    const value = 'he said "hi"\nC:\\path\\to\nend';
    const r = expandMarkers('{"msg": "' + marker("a") + '"}', lookup({ a: value }), {
      json: true,
    });
    expect(JSON.parse(r.text)).toEqual({ msg: value });
  });

  it("escapes control characters in inserted values", () => {
    const value = "a\u0001b\u0000c\u001fd";
    const r = expandMarkers('{"msg": "' + marker("a") + '"}', lookup({ a: value }), {
      json: true,
    });
    expect(JSON.parse(r.text)).toEqual({ msg: value });
  });

  it("an escaped value cannot break out of its JSON string", () => {
    // The value mimics JSON structure; escaping must keep it inert.
    const value = '", "pwned": true, "x": "';
    const r = expandMarkers('{"msg": "' + marker("a") + '"}', lookup({ a: value }), {
      json: true,
    });
    const parsed = JSON.parse(r.text) as Record<string, unknown>;
    expect(parsed).toEqual({ msg: value });
    expect(Object.keys(parsed)).toEqual(["msg"]);
  });

  it("expands markers inside larger strings, including adjacent ones", () => {
    const args =
      '{"msg": "pre ' + marker("a") + ' mid ' + marker("b") + ' post", "n": 2}';
    const r = expandMarkers(args, lookup({ a: "A", b: "B" }), { json: true });
    expect(JSON.parse(r.text)).toEqual({ msg: "pre A mid B post", n: 2 });
  });

  it("a marker in key position expands, escaped", () => {
    const args = '{"' + marker("k") + '": 1}';
    const r = expandMarkers(args, lookup({ k: "my key" }), { json: true });
    expect(JSON.parse(r.text)).toEqual({ "my key": 1 });
  });

  it("a JSON backslash pair is kept intact and the marker after it expands", () => {
    // Raw `back\\[-unpack-[a]-unpack-]`: `\\` is JSON's
    // literal-backslash escape, so the marker is NOT escaped and expands;
    // the pair survives byte-for-byte.
    const args = '{"msg": "back\\\\' + marker("a") + '"}';
    const r = expandMarkers(args, lookup({ a: "A" }), { json: true });
    expect(r.text).toBe('{"msg": "back\\\\A"}');
    expect(JSON.parse(r.text)).toEqual({ msg: "back\\A" });
  });

  it("a lone backslash before a marker is the escape hatch; output stays valid JSON", () => {
    // Raw `\[ is not a legal JSON escape -- the input is already invalid;
    // consuming the hatch backslash repairs it to `[-unpack-[a]-unpack-]`
    // literal.
    const args = '{"msg": "\\[-unpack-[a]-unpack-]"}';
    const r = expandMarkers(args, lookup({ a: "A" }), { json: true });
    expect(r.text).toBe('{"msg": "[-unpack-[a]-unpack-]"}');
    expect(JSON.parse(r.text)).toEqual({ msg: "[-unpack-[a]-unpack-]" });
    expect(r.missingKeys).toEqual([]);
  });

  it("undefined keys are reported and the span stays verbatim", () => {
    const args = '{"msg": "' + marker("ghost") + '"}';
    const r = expandMarkers(args, lookup({}), { json: true });
    expect(r.text).toBe(args);
    expect(r.missingKeys).toEqual(["ghost"]);
    expect(JSON.parse(r.text)).toEqual({ msg: marker("ghost") });
  });

  it("non-markers in JSON pass through untouched", () => {
    const args = '{"msg": "[-unpackX[a [-unpack-[b ' + marker("a") + '"}';
    const r = expandMarkers(args, lookup({ a: "A" }), { json: true });
    expect(r.text).toBe('{"msg": "[-unpackX[a [-unpack-[b A"}');
    expect(r.missingKeys).toEqual([]);
  });

  it("a value containing markers is inert inside JSON too", () => {
    const r = expandMarkers(
      '{"msg": "' + marker("a") + '"}',
      lookup({ a: "[-unpack-[b]-unpack-]!" }),
      { json: true },
    );
    expect(JSON.parse(r.text)).toEqual({ msg: "[-unpack-[b]-unpack-]!" });
    expect(r.missingKeys).toEqual([]);
  });
});

// ── handler-level (integration-shaped) ───────────────────────────────────────

function streamResult(opts: { fullText?: string; toolArgs?: string[] } = {}): StreamResult {
  return {
    fullText: opts.fullText ?? "",
    fullReasoning: null,
    finalToolCalls: (opts.toolArgs ?? []).map((args, i) => ({
      id: `call_${i}`,
      type: "function",
      function: { name: `tool_${i}`, arguments: args },
    })),
    usage: null,
    finishReason: "stop",
  };
}

async function runHandler(
  sessionId: string,
  response: StreamResult,
): Promise<unknown> {
  const inst = createNotesStore({} as never);
  const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
    HOOKS.PROVIDER_RESPONSE
  ]!;
  return handler({ response, modelConfig: {}, agent: { sessionId, cancelled: false } });
}

async function seed(sessionId: string, entries: Array<[string, string]>): Promise<void> {
  const note = new NoteTool(new NotesStoreRegistry());
  const ctx = new ToolContext();
  ctx.set("agent", { sessionId });
  for (const [key, value] of entries) {
    const stored = await note.execute(JSON.stringify({ key, value }), ctx);
    expect(stored.isOk()).toBe(true);
  }
}

describe("notes-store expansion lever -- PROVIDER_RESPONSE handler", () => {
  it("expands tool arguments in place; the log keeps the prose marker", async () => {
    await seed("s-expand-ok", [
      ["greeting", "hello there"],
      ["path", "/tmp/x"],
    ]);
    const response = streamResult({
      fullText: "Say " + marker("greeting") + " now.",
      toolArgs: ['{"path": "' + marker("path") + '"}'],
    });
    const verdict = await runHandler("s-expand-ok", response);
    expect(verdict).toBeUndefined();
    // Log retention: the persisted prose keeps the raw marker.
    expect(response.fullText).toBe("Say " + marker("greeting") + " now.");
    // finalToolCalls stays consistent: ids and names survive, args expand.
    expect(response.finalToolCalls).toHaveLength(1);
    expect(response.finalToolCalls![0]!.id).toBe("call_0");
    expect(response.finalToolCalls![0]!.function.name).toBe("tool_0");
    expect(JSON.parse(response.finalToolCalls![0]!.function.arguments)).toEqual({
      path: "/tmp/x",
    });
  });

  it("an undefined key warns and passes through; no refusal", async () => {
    await seed("s-expand-miss", [["known", "V"]]);
    const response = streamResult({
      fullText: "use " + marker("ghost") + " and " + marker("known"),
      toolArgs: ['{"q": "' + marker("ghost") + '"}'],
    });
    const verdict = await runHandler("s-expand-miss", response);
    expect(verdict).toBeUndefined();
    // Log retention: the prose keeps every marker verbatim.
    expect(response.fullText).toBe(
      "use " + marker("ghost") + " and " + marker("known"),
    );
    // Tool arguments: the undefined span stays verbatim.
    expect(JSON.parse(response.finalToolCalls![0]!.function.arguments)).toEqual({
      q: marker("ghost"),
    });
  });

  it("a tool-call-only undefined key warns; the span stays verbatim", async () => {
    const response = streamResult({
      fullText: "no markers here",
      toolArgs: ['{"q": "' + marker("ghost2") + '"}'],
    });
    const verdict = await runHandler("s-expand-args-only", response);
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe("no markers here");
    expect(JSON.parse(response.finalToolCalls![0]!.function.arguments)).toEqual({
      q: marker("ghost2"),
    });
  });

  it("two undefined keys: no refusal, both spans stay verbatim", async () => {
    const response = streamResult({
      fullText: marker("ghost1") + " " + marker("ghost2"),
    });
    const verdict = await runHandler("s-expand-two", response);
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe(marker("ghost1") + " " + marker("ghost2"));
  });

  it("a response without markers passes through untouched", async () => {
    // Neither span is a marker under the asymmetric grammar: the old
    // symmetric token is inert text, and `[-unpackX[a` is not the opening.
    const response = streamResult({
      fullText: "plain text " + "[-unpack-]" + " and [-unpackX[a",
      toolArgs: ['{"a": 1}'],
    });
    const before = { text: response.fullText, args: response.finalToolCalls![0]!.function.arguments };
    const verdict = await runHandler("s-expand-none", response);
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe(before.text);
    expect(response.finalToolCalls![0]!.function.arguments).toBe(before.args);
  });

  it("no session id: pass through without expanding", async () => {
    const response = streamResult({ fullText: marker("a") });
    const inst = createNotesStore({} as never);
    const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
      HOOKS.PROVIDER_RESPONSE
    ]!;
    const verdict = await handler({
      response,
      modelConfig: {},
      agent: { sessionId: "", cancelled: false },
    });
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe(marker("a"));
  });
});