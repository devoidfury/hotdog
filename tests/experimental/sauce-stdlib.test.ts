// sauce P3: the pure stdlib (DESIGN 2.4's pure vocabulary) -- every builtin
// exercised through the REAL parser (source in, RunResult out) against the
// pure command table. Covers: the happy paths, the error surface (every
// error carries a hint that teaches the form back), the stage-vs-call form
// rule, the budget charging (memory/output), and the wall-clamped sleep.
//
// Term-position note (P0's frozen grammar): a term-start string is a cmdcall,
// not a text value -- so pipeline sources here are `lines(...)`/`join(...)`
// calls, the positions the grammar offers them.

import { describe, expect, it } from "bun:test";

import { parse } from "@experimental/sauce/parser.ts";
import { run, runAsync, type RunResult } from "@experimental/sauce/evaluator.ts";
import { pureCommands } from "@experimental/sauce/stdlib.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { SauceBytes } from "@experimental/sauce/value.ts";
import type { SauceLimits } from "@experimental/sauce/limits.ts";

const COMMANDS = pureCommands();

function R(src: string, limits?: Partial<SauceLimits>): RunResult {
  return run(parse(src), { commands: COMMANDS, limits });
}

function plain(v: SauceValue): unknown {
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [k, plain(val)]));
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof SauceBytes) return [...v.data];
  return v;
}

// ── line ops ────────────────────────────────────────────────────────────────

describe("stdlib: line ops (2.4)", () => {
  it("lines splits text on the seam rule (trailing newline dropped)", () => {
    expect(plain(R(`lines("a\\nb\\n")`).value)).toEqual(["a", "b"]);
    expect(plain(R(`lines("a\\n\\n")`).value)).toEqual(["a", ""]);
    expect(plain(R(`lines("")`).value)).toEqual([""]);
  });

  it("count counts a list", () => {
    expect(plain(R(`count(lines("a\\nb\\nc"))`).value)).toBe(3);
    expect(plain(R(`count(range(1, 5))`).value)).toBe(5);
  });

  it("split breaks a string on a separator", () => {
    expect(plain(R(`split("a,b,c", ",")`).value)).toEqual(["a", "b", "c"]);
  });

  it("join concatenates a list of strings", () => {
    expect(plain(R(`join(",", split("a,b,c", ","))`).value)).toBe("a,b,c");
    expect(plain(R(`join("\\n", lines("a\\nb"))`).value)).toBe("a\nb");
  });

  it("join refuses a non-string element with a teaching hint", () => {
    const r = R(`join(",", range(1, 3))`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(r.error?.hint).toContain("str");
  });

  it("field takes the 1-based awk field", () => {
    expect(plain(R(`field("a b c", " ", 2)`).value)).toBe("b");
  });

  it("field out of range is an index_error", () => {
    const r = R(`field("a b", " ", 5)`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("index_error");
    expect(r.error?.hint).toContain("1-based");
  });

  it("fields maps every line's field (awk parity: short lines yield empty)", () => {
    expect(plain(R(`lines("a b\\nc") | fields(" ", 2)`).value)).toEqual(["b", ""]);
    expect(plain(R(`lines("a b c\\nd e") | fields(" ", 1)`).value)).toEqual(["a", "d"]);
  });

  it("fields rejects a 0 field index", () => {
    const r = R(`lines("a") | fields(" ", 0)`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("index_error");
  });

  it("sort orders the lines", () => {
    expect(plain(R(`lines("b\\na\\nc") | sort`).value)).toEqual(["a", "b", "c"]);
  });

  it("uniq collapses adjacent duplicates (unix uniq)", () => {
    expect(plain(R(`lines("a\\na\\nb\\na") | uniq`).value)).toEqual(["a", "b", "a"]);
    expect(plain(R(`lines("a\\na\\nb\\na") | sort | uniq`).value)).toEqual(["a", "b"]);
  });

  it("count_by groups and counts, count-descending", () => {
    const r = R(`lines("x\\ny\\nx\\nx") | count_by`);
    expect(r.ok).toBe(true);
    expect(plain(r.value)).toEqual([
      { value: "x", count: 3 },
      { value: "y", count: 1 },
    ]);
  });

  it("trim strips each line", () => {
    expect(plain(R(`lines("  a  \\n\\tb\\n") | trim`).value)).toEqual(["a", "b"]);
  });

  it("sub replaces the first occurrence per line (sed s///)", () => {
    expect(plain(R(`lines("aaa\\nbbb") | sub("a", "z")`).value)).toEqual(["zaa", "bbb"]);
  });

  it("suball replaces all occurrences per line (sed s///g)", () => {
    expect(plain(R(`lines("aaa\\nbbb") | suball("a", "z")`).value)).toEqual(["zzz", "bbb"]);
  });

  it("sub's replacement is literal (no backreferences)", () => {
    expect(plain(R(`lines("aXb") | sub("X", "$1")`).value)).toEqual(["a$1b"]);
  });

  it("find_line locates the first matching line (1-based, null when absent)", () => {
    expect(plain(R(`lines("a\\nb\\nc") | find_line("b")`).value)).toBe(2);
    expect(plain(R(`lines("a\\nb") | find_line("zz")`).value)).toBe(null);
  });

  it("the regex builtins carry the restricted-language errors", () => {
    const r = R(`lines("a") | sub("(?i)x", "y")`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("regex_syntax");
    expect(r.error?.hint).toBeTruthy();
  });
});

// ── data ────────────────────────────────────────────────────────────────────

describe("stdlib: data (2.4)", () => {
  it("json parses into sauce values (objects are records)", () => {
    const r = R(`json("{\\"a\\": 1, \\"b\\": [true, null]}")`);
    expect(r.ok).toBe(true);
    expect(plain(r.value)).toEqual({ a: 1, b: [true, null] });
  });

  it("json on invalid text is a type_error with a teaching hint", () => {
    const r = R(`json("not json")`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(r.error?.hint).toContain("read");
  });

  it("len counts strings, lists and records", () => {
    expect(plain(R(`len("abc")`).value)).toBe(3);
    expect(plain(R(`len(range(1, 4))`).value)).toBe(4);
    expect(plain(R(`len(json("{\\"a\\": 1}"))`).value)).toBe(1);
  });

  it("len refuses bytes with a hint", () => {
    const r = R(`len(to_bytes("hi"))`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
  });

  it("keys and has read a record", () => {
    expect(plain(R(`keys(json("{\\"a\\": 1, \\"b\\": 2}"))`).value)).toEqual(["a", "b"]);
    expect(plain(R(`has(json("{\\"a\\": 1}"), "a")`).value)).toBe(true);
    expect(plain(R(`has(json("{\\"a\\": 1}"), "z")`).value)).toBe(false);
  });

  it("range is inclusive (the .. span)", () => {
    expect(plain(R(`range(1, 4)`).value)).toEqual([1, 2, 3, 4]);
    expect(plain(R(`range(3, 1)`).value)).toEqual([]);
  });

  it("str is the explicit stringifier", () => {
    expect(plain(R(`str(42)`).value)).toBe("42");
    expect(plain(R(`str(true)`).value)).toBe("true");
    expect(plain(R(`str(null)`).value)).toBe("null");
    expect(plain(R(`str(json("{\\"a\\": 1}"))`).value)).toBe(`{"a":1}`);
  });

  it("to_text decodes bytes, passes strings, joins lists", () => {
    expect(plain(R(`to_text(to_bytes("hi"))`).value)).toBe("hi");
    expect(plain(R(`to_text("hi")`).value)).toBe("hi");
    expect(plain(R(`to_text(lines("a\\nb"))`).value)).toBe("a\nb");
  });

  it("to_bytes encodes strings; bytes pass through", () => {
    const r = R(`to_bytes("hi")`);
    expect(r.ok).toBe(true);
    expect(r.value).toBeInstanceOf(SauceBytes);
    expect(plain(R(`to_text(to_bytes("hi"))`).value)).toBe("hi");
  });

  it("to_bytes refuses a number", () => {
    const r = R(`to_bytes(42)`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
  });
});

// ── H1: the converting stages ───────────────────────────────────────────────
//
// Every stage declared an input and produced a stream, so nothing in the
// language turned a stream back into text: `read_lines "f" | head 5` ended in
// a JSON array, and `| to_text` failed as a call with no argument. to_text and
// to_bytes are stages now -- piped, they read the stream and produce a VALUE.
// The four 2.3 seam conversions are unchanged for every other stage.

describe("stdlib: to_text / to_bytes as pipeline stages (H1)", () => {
  it("a lines stream becomes text joined with newlines", () => {
    expect(plain(R(`split("a,b,c", ",") | to_text`).value)).toBe("a\nb\nc");
  });

  it("a text stream passes through and bytes decode", () => {
    expect(plain(R(`str(1) | to_text`).value)).toBe("1");
    expect(plain(R(`to_bytes("hi") | to_text`).value)).toBe("hi");
  });

  it("a records stream becomes one JSON text per record", () => {
    // count_by's result is a records stream: this is the stage that lets it
    // flow onward instead of dead-ending at the program's value.
    expect(plain(R(`lines("a\\na\\nb") | count_by | to_text`).value)).toBe(
      '{"value":"a","count":2}\n{"value":"b","count":1}',
    );
  });

  it("to_bytes stages the same stream into bytes", () => {
    const r = R(`split("a,b", ",") | to_bytes`);
    expect(r.ok).toBe(true);
    expect(r.value).toBeInstanceOf(SauceBytes);
    expect(plain(R(`split("a,b", ",") | to_bytes | to_text`).value)).toBe("a\nb");
  });

  it("a value that is not a stream is refused at the seam, naming what a stage reads", () => {
    const r = R(`42 | to_text`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(String(r.error?.message)).toContain("converting stage");
    expect(String(r.error?.hint)).toBeTruthy();
  });

  it("the call forms are unchanged (a stage called without '|' is a call)", () => {
    expect(plain(R(`to_text(split("a,b", ","))`).value)).toBe("a\nb");
    expect(plain(R(`to_text("hi")`).value)).toBe("hi");
  });
});

// ── process ─────────────────────────────────────────────────────────────────

describe("stdlib: process (2.4)", () => {
  it("sleep waits and resolves null", async () => {
    const started = Date.now();
    const r = await runAsync(parse(`sleep 0`), { commands: COMMANDS });
    expect(r.ok).toBe(true);
    expect(r.value).toBe(null);
    expect(Date.now() - started).toBeLessThan(1000);
  }, 5000);

  it("sleep clamps its wait to the wall deadline (a sleep-only program cannot outlive the wall)", async () => {
    // A 60s sleep in a 200ms-deadline run: the clamp keeps the wait at the
    // deadline, so the run finishes instead of hanging.
    const started = Date.now();
    const r = await runAsync(parse(`sleep 60`), { commands: COMMANDS, deadlineMs: 200 });
    expect(r.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  it("sleep refuses a non-number", () => {
    const r = R(`sleep("abc")`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(r.error?.hint).toContain("seconds");
  });

  it("sleep accepts the sugar form (a bare word is a string argv element)", async () => {
    const r = await runAsync(parse(`sleep 0`), { commands: COMMANDS });
    expect(r.ok).toBe(true);
  }, 5000);
});

// ── the form rule (stage vs call) ───────────────────────────────────────────

describe("stdlib: the stage-vs-call form rule", () => {
  it("a stage called without a stream is a clean type_error", () => {
    const r = R(`sort`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(r.error?.hint).toContain("pipe");
  });

  it("a call used after '|' refuses -- it declares no stage form (flight-3 defect 1)", () => {
    // The old behavior dropped the stream and ran the call as if the pipe
    // were not there; a stage that cannot consume the stream now refuses.
    const r = R(`lines("a") | count`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("type_error");
    expect(r.error?.message).toContain("no stage form");
    expect(r.error?.hint).toContain("bind");
  });

  it("an unknown command names the frozen vocabulary back", () => {
    const r = R(`gret "x"`);
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("name_error");
    expect(r.error?.hint).toContain("sort");
    expect(r.error?.hint).toContain("json");
  });
});

// ── budgets (5.3): the stdlib charges what it allocates ─────────────────────

describe("stdlib: budget charging (5.3)", () => {
  it("a giant range dies on the memory budget, not on patience", () => {
    const r = R(`range(1, 100000000)`, { maxMemoryBytes: 1024 * 1024 });
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("memory_limit");
  });

  it("a lines stage past the output cap errors cleanly", () => {
    const r = R(`lines("aaaa") | fields(" ", 1)`, { maxOutputBytes: 2 });
    expect(r.ok).toBe(false);
    expect(r.error?.kind).toBe("output_limit");
  });
});