/**
 * The house key-path grammar: "compaction.strategy", "providers[0].url".
 * One home for the addressing rescue, the JSONC editor and the snapshot
 * rows share. Two spellings that must never drift: formatKeyPath prints
 * the WIRE spelling (the file's own key casing), spellPath the canonical
 * LOOKUP spelling (normalized keys, the locator's path identity).
 */

/** One segment: an object key or an array index. */
export type KeySeg = string | number;

/** The WIRE spelling of a path: the file's own key casing. */
export function formatKeyPath(segs: readonly KeySeg[]): string {
  let p = "";
  for (const s of segs) p += typeof s === "number" ? `[${s}]` : p ? `.${s}` : s;
  return p;
}

/** Parse the wire grammar: dotted keys, `[n]` index suffixes. Null on
 *  anything the locator could not express (empty segments, stray or
 *  out-of-grammar brackets, keys containing '.' or '[' -- those stay
 *  file-only, honestly unstamped). */
export function parseKeyPath(keyPath: string): KeySeg[] | null {
  const segs: KeySeg[] = [];
  let i = 0;
  const n = keyPath.length;
  for (;;) {
    let j = i;
    while (j < n && !".[]".includes(keyPath[j]!)) j++;
    if (j === i) return null; // empty key segment (leading dot, "..", "[0].x[")
    segs.push(keyPath.slice(i, j));
    i = j;
    while (i < n && keyPath[i] === "[") {
      const close = keyPath.indexOf("]", i + 1);
      if (close < 0) return null;
      const digits = keyPath.slice(i + 1, close);
      if (!/^\d{1,6}$/.test(digits)) return null;
      segs.push(Number(digits));
      i = close + 1;
    }
    if (i === n) return segs;
    if (keyPath[i] !== ".") return null;
    i++;
  }
}

/** The checkKeys normalization (rescue consumes it too): keys compare
 *  case-insensitively with "-" and "_" interchangeable. */
export function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/[-_]/g, "");
}

/** The canonical LOOKUP spelling: keys normalized, indices exact --
 *  "providers[0].url" and "providers[0].URL" agree, "providers[1].url" is
 *  its own address. The locator's path identity (member list, arrays map,
 *  verify read-back); the client sees formatKeyPath's spelling. */
export const spellPath = (segs: readonly KeySeg[]): string =>
  segs.map((s) => (typeof s === "number" ? `[${s}]` : normalizeKey(s))).join(".");
