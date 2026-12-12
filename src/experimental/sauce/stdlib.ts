// sauce P3: the pure stdlib (DESIGN 2.4's vocabulary, pure slice).
//
// Every name here is a frozen stdlib entry with NO host surface: pure
// functions over sauce values, charged through the builtin context so the
// budgets (5.1 steps via regex attempts, 5.3 memory/output) mean what they
// say (the P1 stdlib contract). The mediated operations (grep, glob, read,
// read_lines, write, list_dir, cd, exec) live in host/commands.ts over the
// broker; this module is everything else the design's 2.4 table names that
// needs no host implementation.
//
// Two forms exist, and they are interchangeable WHEREVER THE MEANING PARSES
// (relaxing the old "they are NOT interchangeable" rule):
//   - a STAGE declares an input shape (`input: "lines"`) and consumes the
//     pipeline's carried stream -- `read_lines "f" | head 2`;
//   - the same stage CALLED takes the stream as its FIRST argument --
//     `head(read_lines "f", 2)` -- when the arity parses: args[0] is
//     seam-convertible to the declared input and the remaining positional
//     count matches the stage's `callParams` (absent = 0). A call that does
//     not parse cleanly (`tail("80")`, `sub("a", "b")`) is a clean
//     type_error teaching both forms;
//   - a CALL (no `input`) takes arguments and consumes no stream --
//     `lines(read "f")`; a call used after '|' is still a clean type_error.
//
// Deliberate omissions (each is a promotion candidate, open item 2 -- not
// part of the 2.4 v1 candidate vocabulary): line_count, hash, which, diff,
// each. Deliberate deferrals (they need host surface the seam does not yet
// carry): append, exists, size, rm (rides exec, P2's decision), http.

import { sauceError } from "./errors.ts";
import type { BuiltinContext, BuiltinDef } from "./evaluator.ts";
import { splitLines } from "./stream.ts";
import {
  describeValue,
  estimateBytes,
  isBytes,
  isList,
  isRecord,
  SauceBytes,
  type SauceValue,
} from "./value.ts";

/** The frozen pure command table. Merged with the mediated table by
 *  host/commands.ts (the evaluator sees one table). */
export function pureCommands(): Record<string, BuiltinDef> {
  return {
    // ── line ops (2.4) ──────────────────────────────────────────────────────

    /** lines(text) -> list<string>: the text->lines split (2.3's rule, the
     *  same one the seams use). A call, not a stage: pipe a stream into a
     *  stage that declares its input (head/tail/slice) instead. */
    lines: {
      call: (args, _kw, ctx) => {
        const text = stringArg(args[0], "lines", "a string of text");
        const out = splitLines(text, ctx.limits.maxLineBytes);
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** count(list) -> number: the element count. A call: `count(lines(read "f"))`. */
    count: {
      call: (args, _kw, _ctx) => {
        const list = listArg(args[0], "count");
        return list.length;
      },
    },

    /** split(text, sep) -> list<string>: split a string on a separator. */
    split: {
      call: (args, _kw, ctx) => {
        const text = stringArg(args[0], "split", "a string");
        const sep = stringArg(args[1], "split", "a separator string");
        const out = text.split(sep);
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** join(sep, list) -> string: concatenate a list of strings with a
     *  separator (the explicit lines->text conversion). Strict: every
     *  element must be a string -- the narrow `+` list coercion is `+`
     *  only; join stays explicit. */
    join: {
      call: (args, _kw, ctx) => {
        const sep = stringArg(args[0], "join", "a separator string");
        const list = listArg(args[1], "join");
        for (let i = 0; i < list.length; i++) {
          if (typeof list[i] !== "string") {
            throw sauceError(
              "type_error",
              `join concatenates a list of strings, got ${describeValue(list[i]!)} at index ${i}`,
              "convert non-string elements with str first; join takes (separator, list-of-strings)",
            );
          }
        }
        const out = (list as string[]).join(sep);
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** field(s, sep, i) -> string: the i-th field (1-based, awk's $i) of a
     *  string split on sep. Out of range is an index_error, not an empty
     *  string -- a scalar access is explicit. */
    field: {
      call: (args, _kw, _ctx) => {
        const s = stringArg(args[0], "field", "a string");
        const sep = stringArg(args[1], "field", "a separator string");
        const i = intArg(args[2], "field", "a 1-based field index");
        const parts = s.split(sep);
        if (i < 1 || i > parts.length) {
          throw sauceError(
            "index_error",
            `field ${i} is out of range (the string has ${parts.length} field(s) on "${sep}")`,
            "fields are 1-based (awk's $1 is field 1); count them with split + count first",
          );
        }
        return parts[i - 1]!;
      },
    },

    /** fields(sep, i) -- stage: every line's i-th field (1-based). A line
     *  with too few fields yields "" (awk prints an empty $i; the stream
     *  must not die on one short line). */
    fields: {
      input: "lines",
      callParams: 2,
      call: (args, _kw, ctx) => {
        const sep = stringArg(args[0], "fields", "a separator string");
        const i = intArg(args[1], "fields", "a 1-based field index");
        if (i < 1) {
          throw sauceError(
            "index_error",
            `fields takes a 1-based field index, got ${i}`,
            "awk's $1 is field 1; there is no field 0",
          );
        }
        const out = (ctx.stream as string[]).map((line) => {
          const parts = line.split(sep);
          return i <= parts.length ? parts[i - 1]! : "";
        });
        chargeLines(ctx, out);
        return out;
      },
    },

    /** sort -- stage: sort the lines (the language's own string order,
     *  UTF-16 code units -- the same rule `<` uses). */
    sort: {
      input: "lines",
      callParams: 0,
      call: (_args, _kw, ctx) => {
        const out = [...(ctx.stream as string[])].sort();
        chargeLines(ctx, out);
        return out;
      },
    },

    /** uniq -- stage: collapse ADJACENT duplicate lines (unix uniq: sort
     *  first, then uniq, for the distinct set). */
    uniq: {
      input: "lines",
      callParams: 0,
      call: (_args, _kw, ctx) => {
        const out: string[] = [];
        for (const line of ctx.stream as string[]) {
          if (out.length === 0 || out[out.length - 1] !== line) out.push(line);
        }
        chargeLines(ctx, out);
        return out;
      },
    },

    /** count_by -- stage: count occurrences of each distinct line; the
     *  result is a list of { value, count } records, count-descending
     *  (ties by value), the `uniq -c | sort -rn` shape. */
    count_by: {
      input: "lines",
      callParams: 0,
      call: (_args, _kw, ctx) => {
        const counts = new Map<string, number>();
        for (const line of ctx.stream as string[]) {
          counts.set(line, (counts.get(line) ?? 0) + 1);
        }
        const entries = [...counts.entries()].sort((a, b) =>
          b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
        );
        const out: SauceValue[] = entries.map(([value, count]) =>
          new Map<string, SauceValue>([
            ["value", value],
            ["count", count],
          ]),
        );
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** trim -- stage: strip leading/trailing whitespace from each line. */
    trim: {
      input: "lines",
      callParams: 0,
      call: (_args, _kw, ctx) => {
        const out = (ctx.stream as string[]).map((line) => line.trim());
        chargeLines(ctx, out);
        return out;
      },
    },

    /** sub(pattern, replacement) -- stage: replace the FIRST occurrence of
     *  the regex pattern in each line (sed 's/old/new/'). The replacement
     *  is literal -- no backreferences (documented tightening). */
    sub: {
      input: "lines",
      callParams: 2,
      call: (args, _kw, ctx) => {
        const pattern = stringArg(args[0], "sub", "a regex pattern");
        const replacement = stringArg(args[1], "sub", "a replacement string");
        const out = (ctx.stream as string[]).map((line) => {
          const m = ctx.regexExec(pattern, line);
          return m === null ? line : line.slice(0, m.start) + replacement + line.slice(m.end);
        });
        chargeLines(ctx, out);
        return out;
      },
    },

    /** suball(pattern, replacement) -- stage: replace ALL occurrences
     *  (sed 's/old/new/g'). */
    suball: {
      input: "lines",
      callParams: 2,
      call: (args, _kw, ctx) => {
        const pattern = stringArg(args[0], "suball", "a regex pattern");
        const replacement = stringArg(args[1], "suball", "a replacement string");
        const out = (ctx.stream as string[]).map((line) => {
          const matches = ctx.regexFindAll(pattern, line);
          if (matches.length === 0) return line;
          let out = "";
          let pos = 0;
          for (const m of matches) {
            out += line.slice(pos, m.start) + replacement;
            pos = m.end;
          }
          return out + line.slice(pos);
        });
        chargeLines(ctx, out);
        return out;
      },
    },

    /** find_line(pattern) -- stage: the 1-based index of the first line
     *  matching the regex, or null when nothing matches (grep -n's locate). */
    find_line: {
      input: "lines",
      callParams: 1,
      call: (args, _kw, ctx) => {
        const pattern = stringArg(args[0], "find_line", "a regex pattern");
        const lines = ctx.stream as string[];
        for (let i = 0; i < lines.length; i++) {
          if (ctx.regexExec(pattern, lines[i]!) !== null) return i + 1;
        }
        return null;
      },
    },

    // ── data (2.4) ──────────────────────────────────────────────────────────

    /** json(text) -> value: parse JSON text into sauce values (objects are
     *  records, arrays are lists). The record-building surface the env gate
     *  needs: `exec(["env"], env: json('{"LANG":"C"}'))`. */
    json: {
      call: (args, _kw, ctx) => {
        const text = stringArg(args[0], "json", "a string of JSON text");
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (e) {
          throw sauceError(
            "type_error",
            `json: the text is not valid JSON -- ${(e as Error).message}`,
            "read the file first (read) to inspect what json is parsing; JSON objects become records, arrays become lists",
          );
        }
        const out = fromJson(parsed);
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** len(v) -> number: the length of a string (UTF-16 code units), list
     *  (elements), or record (keys). */
    len: {
      call: (args, _kw, _ctx) => {
        const v = args[0];
        if (v === undefined) throw sauceError("type_error", "len takes one argument", "len(string|list|record)");
        if (typeof v === "string") return v.length;
        if (isList(v)) return v.length;
        if (isRecord(v)) return v.size;
        throw sauceError(
          "type_error",
          `len takes a string, list, or record, got ${describeValue(v)}`,
          "bytes have no len; count their decoded text with lines + count",
        );
      },
    },

    /** keys(record) -> list<string>: the record's keys, insertion order. */
    keys: {
      call: (args, _kw, ctx) => {
        const rec = recordArg(args[0], "keys");
        const out = [...rec.keys()];
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** has(record, key) -> bool: whether the record holds the key. */
    has: {
      call: (args, _kw, _ctx) => {
        const rec = recordArg(args[0], "has");
        const key = stringArg(args[1], "has", "a key string");
        return rec.has(key);
      },
    },

    /** range(a, b) -> list<number>: the integers a..b INCLUSIVE (the same
     *  span the `..` operator names). Charged per element like the `..`
     *  construction, so a giant range dies on a budget, not on patience. */
    range: {
      call: (args, _kw, ctx) => {
        const a = intArg(args[0], "range", "a whole number");
        const b = intArg(args[1], "range", "a whole number");
        const out: number[] = [];
        for (let i = a; i <= b; i++) {
          ctx.chargeSteps(1); // the `..` construction's per-element charge
          ctx.chargeMemory(8);
          out.push(i);
        }
        return out;
      },
    },

    /** str(v) -> string: the explicit stringifier (2.2 has no general
     *  coercion table; str is the explicit door -- the narrow string+list
     *  `+` coercion is `+` only). Strings pass through; numbers and bools
     *  stringify; null is "null"; lists and records are JSON. */
    str: {
      call: (args, _kw, ctx) => {
        const v = args[0];
        if (v === undefined) throw sauceError("type_error", "str takes one argument", "str(value)");
        const out = stringify(v);
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** to_text(v) -> string, and a STAGE that turns the carried stream into
     *  text: bytes decode with U+FFFD replacement (the declared policy,
     *  2.2), strings pass through, lines join with \n, and records (a
     *  count_by result) become their JSON text, one per line. The stage form
     *  is what makes a lines-producing pipeline end in something a reader
     *  can read: `read_lines "f" | head 5 | to_text`. */
    to_text: {
      stage: STAGE_SHAPES,
      call: (args, _kw, ctx) => {
        if (ctx.stream !== null) {
          const out = streamText(ctx.stream, "to_text");
          ctx.chargeMemory(estimateBytes(out));
          return out;
        }
        const v = args[0];
        if (v === undefined) throw sauceError("type_error", "to_text takes one argument", "to_text(bytes|string|list)");
        const out = streamText(v, "to_text");
        ctx.chargeMemory(estimateBytes(out));
        return out;
      },
    },

    /** to_bytes(v) -> bytes, and the same stage over bytes: text encodes as
     *  UTF-8, bytes pass through, lines join with \n first, records take
     *  their JSON text. */
    to_bytes: {
      stage: STAGE_SHAPES,
      call: (args, _kw, ctx) => {
        if (ctx.stream !== null) return stageBytes(streamText(ctx.stream, "to_bytes"), ctx);
        const v = args[0];
        if (v === undefined) throw sauceError("type_error", "to_bytes takes one argument", "to_bytes(string|bytes|list)");
        if (isBytes(v)) return v;
        return stageBytes(streamText(v, "to_bytes"), ctx);
      },
    },

    // ── process (2.4) ───────────────────────────────────────────────────────

    /** sleep(seconds) -> null: wait. The wait is clamped to the run's wall
     *  deadline (5.4), so a sleep-only program cannot outlive the wall; the
     *  deadline still errors the run on the program's next step. */
    sleep: {
      call: (args, _kw, ctx) => {
        const raw = args[0];
        const seconds =
          typeof raw === "number" && Number.isFinite(raw) && raw >= 0
            ? raw
            : typeof raw === "string" && /^\d+$/.test(raw)
              ? Number(raw)
              : null;
        if (seconds === null) {
          throw sauceError(
            "type_error",
            `sleep takes a non-negative number of seconds, got ${raw === undefined ? "nothing" : describeValue(raw)}`,
            "sleep N waits N seconds (bash's unit); the run's wall deadline clamps the wait",
          );
        }
        const remaining = ctx.deadlineMs - Date.now();
        const wait = Math.min(seconds * 1000, Math.max(0, remaining));
        return new Promise<SauceValue>((resolve) => {
          setTimeout(() => resolve(null), wait);
        });
      },
    },
  };
}

/** The shapes a converting stage reads (H1). Records are in the list because
 *  a records-valued stage result (count_by) has to be able to end somewhere:
 *  its text form is the stage's own conversion, not a fifth 2.3 seam. */
const STAGE_SHAPES = ["text", "lines", "bytes", "records"] as const;

/** The text a value or stream becomes: text passes through, bytes decode with
 *  U+FFFD replacement (2.2's declared policy), lines join with \n, and a
 *  record becomes its JSON text. `name` names the builtin in the error.
 *  Exported for the evaluator's `+` coercion: string + list concatenates
 *  through THIS conversion -- one place owns the list->text rule. */
export function streamText(v: SauceValue, name: string): string {
  if (typeof v === "string") return v;
  if (isBytes(v)) return new TextDecoder("utf-8").decode(v.data);
  if (isList(v)) {
    const out: string[] = [];
    for (const item of v) {
      if (typeof item === "string") out.push(item);
      else if (isRecord(item)) out.push(stringify(item));
      else {
        throw sauceError(
          "type_error",
          `${name} joins a stream of text or records, got ${describeValue(item)}`,
          "convert elements with str first, or join them with an explicit separator",
        );
      }
    }
    return out.join("\n");
  }
  throw sauceError(
    "type_error",
    `${name} takes bytes, a string, a list of strings or records, got ${describeValue(v)}`,
    "bytes decode to text with U+FFFD replacement; for other values use str",
  );
}

function stageBytes(text: string, ctx: BuiltinContext): SauceBytes {
  const out = new SauceBytes(new TextEncoder().encode(text));
  ctx.chargeMemory(estimateBytes(out));
  return out;
}

// ── argument helpers (each error carries the form it teaches back) ──────────

function stringArg(v: SauceValue | undefined, name: string, want: string): string {
  if (typeof v !== "string") {
    throw sauceError(
      "type_error",
      `${name} takes ${want}, got ${v === undefined ? "nothing" : describeValue(v)}`,
      `${name} is a call: ${name}(${want}); sugar words arrive as plain strings, so quote what must be text`,
    );
  }
  return v;
}

function listArg(v: SauceValue | undefined, name: string): SauceValue[] {
  if (v === undefined || !isList(v)) {
    throw sauceError(
      "type_error",
      `${name} takes a list, got ${v === undefined ? "nothing" : describeValue(v)}`,
      `${name} is a call over a list value (lines, split, glob results via lines, range); pipe a stream into a stage that declares its input instead`,
    );
  }
  return v;
}

function recordArg(v: SauceValue | undefined, name: string): Map<string, SauceValue> {
  if (v === undefined || !isRecord(v)) {
    throw sauceError(
      "type_error",
      `${name} takes a record, got ${v === undefined ? "nothing" : describeValue(v)}`,
      `records come from json(text) and operation results; ${name} reads a record's keys`,
    );
  }
  return v;
}

function intArg(v: SauceValue | undefined, name: string, want: string): number {
  // A number literal (call form) or an integer string (sugar form -- cmdcall
  // argv elements are plain strings, 2.6 rule 2; the same acceptance P2's
  // head/tail/slice use).
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  throw sauceError(
    "type_error",
    `${name} takes ${want}, got ${v === undefined ? "nothing" : describeValue(v)}`,
    `write ${name} N with N a whole number (sugar words are strings; the parser does not coerce)`,
  );
}

function chargeLines(ctx: BuiltinContext, lines: readonly string[]): void {
  let bytes = 0;
  for (const l of lines) bytes += l.length + 1;
  ctx.chargeOutput(bytes, lines.length);
}

/** JSON -> sauce values: objects become records (Maps), arrays stay lists,
 *  primitives pass. JSON cannot produce undefined/functions, so the cast is
 *  total over the parsed shape. */
function fromJson(v: unknown): SauceValue {
  if (v === null) return null;
  if (Array.isArray(v)) return v.map(fromJson);
  if (typeof v === "object") {
    const out = new Map<string, SauceValue>();
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out.set(k, fromJson(val));
    }
    return out;
  }
  return v as string | number | boolean;
}

function stringify(v: SauceValue): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (isBytes(v)) return `[${v.data.length} bytes]`;
  return JSON.stringify(plain(v)) ?? "";
}

function plain(v: SauceValue): unknown {
  if (isRecord(v)) return Object.fromEntries([...v].map(([k, val]) => [k, plain(val)]));
  if (isList(v)) return v.map(plain);
  return v;
}