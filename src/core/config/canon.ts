/**
 * The one canonical-JSON comparator for config's three "changed" seams
 * (store's diff, live's subscriber filter, the hook value guard): one
 * function, so the seams cannot disagree on what changed. RULINGS, pinned
 * by tests/core/config-canon.test.ts:
 * - Key order is not a change (sorted recursively); array order is.
 * - unset reads as "\u0000", so unset-vs-unset is equal and an explicit
 *   null stays a write: unset-vs-null is a change.
 * - JSON coercion collapses are accepted ceilings: NaN/Infinity stringify
 *   to "null", class instances to their own-enumerable keys. Config bags
 *   are JSON-shaped.
 * - Cyclic input throws; each seam rules on it (store aborts the
 *   generation, live over-fires, a hook guard reports failure).
 */

/** Key-sorted JSON; undefined reads as "\u0000" (JSON.stringify(undefined)
 *  is not a string). Throws on cyclic input. */
export function canon(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "\u0000";
}

export function canonEqual(a: unknown, b: unknown): boolean {
  return canon(a) === canon(b);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = sortKeys(src[key]);
    return out;
  }
  return value;
}
