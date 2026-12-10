// The $N$ note-expansion lever: a pure scanner that rewrites `$N$(key)$N$`
// markers in model output against the session's notes store.
//
// GRAMMAR. A marker is `$N$(` + a run of note-key characters + `)$N$`, and
// the run must pass the note() key grammar (validateNoteKey, the single
// source of truth). Anything that only looks like a marker -- `$NX$...`, an
// unclosed `$N$(key`, a digit-first key, an over-length key, an empty key, a
// key with a foreign character in it -- is not a marker and is emitted
// verbatim. The scan is single-pass and left-to-right with no backtracking:
// a failed match emits one `$` and resumes at the next character, so a
// well-formed marker embedded right after a malformed span still expands.
//
// INERTNESS. An expanded value is appended to the output and never rescanned:
// a value containing `$N$(...)$N$` (or any other marker) is output literally,
// so a stored value cannot bootstrap a second expansion round and cannot
// smuggle further markers through.
//
// ESCAPE HATCH. A backslash immediately before the opening `$N$` escapes the
// marker: `\$N$(key)$N$` outputs the literal `$N$(key)$N$`, and the backslash
// is consumed. Only the opening `$N$(` is defanged; what follows is scanned
// normally, so a second marker right after an escaped one still expands. A
// lone backslash anywhere else (not before `$N$(`) is literal text.
//
// JSON ARGUMENTS (opts.json). Tool-call arguments are JSON text, and the
// choice here is textual scan-with-escaping rather than parse-and-walk,
// because:
//   - In valid JSON `$`, `(` and `)` cannot appear outside a string, so every
//     marker occurrence is necessarily inside one; and a marker contains no
//     `"`, so it cannot span a string boundary. Escaping the inserted value
//     with JSON string escaping (JSON.stringify semantics) therefore keeps
//     the document valid without ever parsing it -- an escaped value can
//     neither terminate its string nor start an escape sequence.
//   - parse-and-walk would round numbers beyond 2^53, normalize number
//     formatting and whitespace, and fail outright on the truncated, invalid
//     argument JSON that tool-call-repair exists to cope with; the textual
//     scan degrades gracefully there (expand what it can; such a call fails
//     on its own JSON parse error regardless).
//   - It matches the repo's surgical-text-transformation idiom
//     (tool-call-repair's grammar scan, the marker mangler).
//   One JSON-specific rule: a `\\` pair (JSON's literal-backslash escape) is
//   kept intact, so a content backslash before a marker is not misread as an
//   escape-hatch backslash and valid JSON stays valid. A LONE `\` before
//   `$N$(` is the escape hatch; `\$` is not a legal JSON escape, so that text
//   is already invalid JSON and consuming the backslash repairs it to `$`.
//
// UNDEFINED KEYS. A grammar-valid key with no note is reported in
// `missingKeys` (order of first use, deduplicated) and its span is emitted
// verbatim; the caller (the PROVIDER_RESPONSE hook) turns that into a
// refuseToolCalls verdict. This module stays pure: no store, no I/O.

import { validateNoteKey } from "./store.ts";

/** The marker opening: `$N$(`. The close is `$N$`; the key sits between. */
export const MARKER_OPEN = "$N$(";
export const MARKER_CLOSE = "$N$";

/** Note-key characters for the shape scan. The grammar verdict itself is
 *  validateNoteKey()'s, so shape and verdict can never drift apart. */
const KEY_CHAR = /[A-Za-z0-9_.\-]/;

export type NoteLookup = (key: string) => string | undefined;

export interface ExpandResult {
  /** The text with every well-formed marker for a defined key replaced. */
  text: string;
  /** Grammar-valid keys with no note, in order of first use, deduplicated. */
  missingKeys: string[];
}

/** JSON string-content escaping for splicing a value into argument JSON:
 *  quotes, backslashes, control bytes -- exactly what JSON.stringify emits
 *  between the surrounding quotes. */
function jsonEscape(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

export function expandMarkers(
  text: string,
  lookup: NoteLookup,
  opts: { json?: boolean } = {},
): ExpandResult {
  const json = opts.json === true;
  const n = text.length;
  let out = "";
  let i = 0;
  const missingKeys: string[] = [];

  while (i < n) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (json && text[i + 1] === "\\") {
        // JSON escape pair `\\`: a literal backslash in string content. Keep
        // the pair intact; it is not an escape-hatch backslash.
        out += "\\\\";
        i += 2;
        continue;
      }
      if (text.startsWith(MARKER_OPEN, i + 1)) {
        // Escape hatch: consume the backslash, emit the opening literally.
        out += MARKER_OPEN;
        i += 1 + MARKER_OPEN.length;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "$" && text.startsWith(MARKER_OPEN, i)) {
      let j = i + MARKER_OPEN.length;
      while (j < n && KEY_CHAR.test(text[j]!)) j += 1;
      const key = text.slice(i + MARKER_OPEN.length, j);
      const complete = j < n && text[j] === ")" && text.startsWith(MARKER_CLOSE, j + 1);
      if (complete && key !== "" && validateNoteKey(key) === null) {
        const value = lookup(key);
        if (value !== undefined) {
          // The value goes straight to the output: never rescanned (inert).
          out += json ? jsonEscape(value) : value;
          i = j + 1 + MARKER_CLOSE.length;
          continue;
        }
        if (!missingKeys.includes(key)) missingKeys.push(key);
        // Undefined key: fall through to the generic failure path -- the
        // span is emitted verbatim like any non-marker text.
      }
      // Not an expandable marker: emit one `$` and rescan from the next
      // character (single pass, left to right, no backtracking).
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, missingKeys };
}