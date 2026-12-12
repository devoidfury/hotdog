// sauce P1: the value model (DESIGN 2.2, 2.3).
//
// Seven data values, no prototype chain: null, bool, number, string, bytes,
// list, record. Representation choice, and why:
//
//   - null / boolean / number / string are the JS natives of the same names
//     (one numeric type, no bigint, no numeric coercion -- 2.2; the narrow
//     string+list `+` coercion is the single exception, and it reuses the
//     to_text conversion).
//   - bytes is a SauceBytes wrapper over Uint8Array. A bare Uint8Array would
//     be confusable with the host's own byte buffers; the wrapper makes the
//     value model total and the type guard exact.
//   - list is a JS array. The evaluator dispatches over AST nodes only and
//     never exposes list methods to program text, so the array's prototype is
//     unreachable from a sauce program -- "records are data; behavior is
//     builtin functions and user fns" (2.2) holds by construction.
//   - record is a Map<string, SauceValue>: insertion-ordered, key-lookup is
//     O(1), and -- unlike a plain object -- there is no prototype chain to
//     reach. A record cannot grow a "class" because there are no classes.
//
// Structured values, not byte soup (2.3): a pipeline carries these values
// between stages; the only conversions are the four documented seam
// conversions in stream.ts.

/** Opaque bytes value. Conversions to/from string are explicit builtins
 *  (to_text/to_bytes, P3) with a declared replacement policy; the pipeline
 *  seams in stream.ts do the bytes->text decode with U+FFFD replacement. */
export class SauceBytes {
  readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }
}

export type SauceValue =
  | null
  | boolean
  | number
  | string
  | SauceBytes
  | SauceValue[]
  | Map<string, SauceValue>;

export function isBytes(v: SauceValue): v is SauceBytes {
  return v instanceof SauceBytes;
}

export function isList(v: SauceValue): v is SauceValue[] {
  return Array.isArray(v);
}

export function isRecord(v: SauceValue): v is Map<string, SauceValue> {
  return v instanceof Map;
}

/** 2.5: only `false` and `null` are falsy. `0`, `""`, `[]`, `{}` are true.
 *  One rule, no coercion surprises. */
export function truthy(v: SauceValue): boolean {
  return v !== false && v !== null;
}

/** Structural equality for `==` / `!=` (2.2: one equality, deep, typed).
 *  Bytes compare by content; records by key set and values (order-insensitive
 *  keys, insertion order is data-irrelevant for equality). */
export function deepEqual(a: SauceValue, b: SauceValue): boolean {
  if (a === b) return true;
  if (isBytes(a) || isBytes(b)) {
    return isBytes(a) && isBytes(b) && bytesEqual(a.data, b.data);
  }
  if (isList(a)) {
    if (!isList(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i]!, b[i]!)) return false;
    }
    return true;
  }
  if (isList(b)) return false;
  if (isRecord(a)) {
    if (!isRecord(b) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !deepEqual(v, b.get(k)!)) return false;
    }
    return true;
  }
  if (isRecord(b)) return false;
  return false;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Ordering for `< <= > >=` (2.2 does not name an order; this is the frozen
 *  P1 rule): numbers compare numerically, strings by UTF-16 code-unit order
 *  (same as the host's `<` on strings, which keeps the differential regex
 *  tests honest). Anything else -- mixed types, lists, records, bytes,
 *  bools -- returns null and the evaluator mints a type_error. */
export function compareOrderable(a: SauceValue, b: SauceValue): number | null {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

/** Shallow storage estimate for the memory budget (5.3). Primitives
 *  (null/bool/number) charge 0 -- they are immediates, not allocations;
 *  the DoS surface is strings, bytes, lists and records, which charge
 *  their real storage (strings at 2 bytes/code unit, UTF-16; list
 *  header+slots; record header+entries; bytes at content length).
 *  The evaluator charges this at every construction site; builtins charge
 *  their own internal allocations through the builtin context (P3 stdlib
 *  contract). The accounting is monotonic per run -- it over-approximates the
 *  retained set by design (a program that allocates and discards is charged
 *  for the churn), which can only over-error, never under. */
export function estimateBytes(v: SauceValue): number {
  if (typeof v === "string") return 2 * v.length;
  if (isBytes(v)) return v.data.byteLength;
  if (isList(v)) return 16 + 8 * v.length;
  if (isRecord(v)) return 64 + 32 * v.size;
  return 0;
}

/** Short type description for error messages: `number 5`, `string "ab"`,
 *  `list(3)`, `record(2)`, `bytes(7)`, `null`, `true`. Strings are cut off
 *  at 16 code units so an error message cannot carry a megabyte. */
export function describeValue(v: SauceValue): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return `number ${v}`;
  if (typeof v === "string") {
    const shown = v.length > 16 ? `${v.slice(0, 16)}...` : v;
    return `string ${JSON.stringify(shown)}`;
  }
  if (isBytes(v)) return `bytes(${v.data.byteLength})`;
  if (isList(v)) return `list(${v.length})`;
  return `record(${v.size})`;
}