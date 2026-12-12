// sauce P1: pipeline seam typing (DESIGN 2.3) and the line-length cap (5.6).
//
// 2.3: "Each stage declares the stream shape it consumes/produces; the
// evaluator checks the seam and inserts only the four documented
// conversions." Anything else is a type error at the seam, not a silent
// coercion. The four conversions, verbatim from the doc:
//
//   text  -> lines   split on \n (trailing newline dropped)
//   lines -> text    join with \n
//   bytes -> lines   UTF-8 decode with U+FFFD replacement, then split
//   bytes -> text    UTF-8 decode with U+FFFD replacement
//
// Shape inference for a carried value (the evaluator's side of the seam):
//   string        -> text
//   bytes         -> bytes
//   list          -> lines when every element is a string, records when every
//                    element is a record, unshaped otherwise; the empty list
//                    is lines (a harmless default -- an empty list converts
//                    to an empty lines stream under any lines-shaped seam)
//   scalar record -> text when it carries a string `stdout` field: that is
//                    rule 2.6.7 ("In a pipeline the carried stream is
//                    stdout"), made concrete on the evaluator side. Any other
//                    record (and any non-list, non-string, non-bytes value)
//                    is unshaped.
//
// Records as streams: a `records` shape passes through only to a stage that
// declares `records` input. There is no records->text/lines conversion in the
// doc's four, so any other seam involving records is a type error.

import { sauceError } from "./errors.ts";
import { describeValue, isBytes, isList, isRecord, type SauceBytes, type SauceValue } from "./value.ts";

export type StreamShape = "text" | "lines" | "bytes" | "records";

const UTF8 = new TextDecoder("utf-8"); // fatal: false -> U+FFFD replacement (2.3)
const UTF8_ENCODER = new TextEncoder();

/** The stream shape a carried value presents at a seam, or null when the
 *  value is not a stream (unshaped). */
export function shapeOf(v: SauceValue): StreamShape | null {
  if (typeof v === "string") return "text";
  if (isBytes(v)) return "bytes";
  if (isList(v)) {
    if (v.length === 0) return "lines";
    let allStrings = true;
    let allRecords = true;
    for (const item of v) {
      if (typeof item !== "string") allStrings = false;
      if (!isRecord(item)) allRecords = false;
      if (!allStrings && !allRecords) return null;
    }
    if (allStrings) return "lines";
    if (allRecords) return "records";
    return null;
  }
  if (isRecord(v)) {
    const stdout = v.get("stdout");
    return typeof stdout === "string" ? "text" : null;
  }
  return null;
}

/** Split text into lines: split on \n, drop the trailing newline (2.3).
 *  Mechanical rule, pinned by tests: "a\nb\n" -> ["a","b"]; "a\n\n" ->
 *  ["a",""]; "" -> [""] (no trailing newline to drop). The 5.6 line-length
 *  cap applies here (and to bytes->lines). Exported for the P3 stdlib's
 *  `lines` builtin so the split rule lives in exactly one place. */
export function splitLines(text: string, maxLineBytes: number): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
    lines.pop();
  }
  checkLineLengths(lines, maxLineBytes);
  return lines;
}

function checkLineLengths(lines: string[], maxLineBytes: number): void {
  for (const line of lines) {
    // UTF-8 is 1..3 bytes per code unit, so a line shorter than a third of
    // the cap cannot reach it: compare first, encode only near the boundary.
    if (3 * line.length <= maxLineBytes) continue;
    if (UTF8_ENCODER.encode(line).length > maxLineBytes) {
      throw sauceError(
        "line_too_long",
        `a line is longer than the ${maxLineBytes}-byte cap (5.6)`,
        "read with a head/tail window or split the file; single-line files over the cap are refused, not truncated",
      );
    }
  }
}

/** The value that actually flows at a seam: a scalar record with a string
 *  `stdout` field presents its stdout as the stream (2.6.7 rule 7: "In a
 *  pipeline the carried stream is stdout"); any other value presents itself. */
export function seamValueOf(v: SauceValue): SauceValue {
  if (isRecord(v)) {
    const stdout = v.get("stdout");
    if (typeof stdout === "string") return stdout;
  }
  return v;
}

/** Whether a shape has a documented seam path to another: the four
 *  documented conversions plus identity (2.3). Pure predicate -- the work is
 *  convertStream's; this only answers "is there a path", for the evaluator's
 *  stage call form (a stage invoked with the stream as its first argument),
 *  which must not throw to ask. */
export function seamConvertible(from: StreamShape, to: StreamShape): boolean {
  if (from === to) return true;
  return (
    (from === "text" && to === "lines") ||
    (from === "lines" && to === "text") ||
    (from === "bytes" && to === "lines") ||
    (from === "bytes" && to === "text")
  );
}

/** The four documented seam conversions. `from === to` passes through. Any
 *  pair outside the four (anything touching `records`, or lines/bytes ->
 *  each other in an undocumented direction) is a type error at the seam. */
export function convertStream(
  v: SauceValue,
  from: StreamShape,
  to: StreamShape,
  maxLineBytes: number,
): SauceValue {
  if (from === to) return v;
  if (from === "text" && to === "lines") return splitLines(v as string, maxLineBytes);
  if (from === "lines" && to === "text") return (v as string[]).join("\n");
  if (from === "bytes" && to === "text") return UTF8.decode(asBytes(v).data);
  if (from === "bytes" && to === "lines") {
    const text = UTF8.decode(asBytes(v).data);
    return splitLines(text, maxLineBytes);
  }
  throw sauceError(
    "type_error",
    `cannot convert ${from} to ${to} at a pipeline seam (2.3 allows only text->lines, lines->text, bytes->lines, bytes->text)`,
    "the four documented conversions are the only seams; restructure the pipeline or convert explicitly with to_text/to_bytes",
  );
}

function asBytes(v: SauceValue): SauceBytes {
  if (isBytes(v)) return v;
  throw sauceError(
    "type_error",
    `pipeline seam expected bytes, got ${describeValue(v)}`,
    "only bytes convert to text/lines at a seam",
  );
}