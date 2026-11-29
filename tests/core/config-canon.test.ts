// Tests for core/config/canon.ts, the shared canonical-JSON comparator:
// the rulings pinned in the module doc (key order never a change, array
// order always; unset = unset, unset != null; coercion ceilings; cyclic
// throws) plus the agreement pins -- apply-hooks exports the same function
// object, and store.diffChanged answers through it.

import { describe, it, expect } from "bun:test";
import { canon, canonEqual } from "@core/config/canon.ts";
import { canonEqual as canonEqualFromHooks } from "@core/config/apply-hooks.ts";
import { diffChanged } from "@core/config/store.ts";

describe("canon rulings", () => {
  it("key order is not a change, at any depth", () => {
    expect(canon({ a: 1, b: { x: 1, y: 2 } })).toBe(canon({ b: { y: 2, x: 1 }, a: 1 }));
    expect(canonEqual({ a: 1, b: { x: 1, y: 2 } }, { b: { y: 2, x: 1 }, a: 1 })).toBe(true);
  });

  it("array order IS a change", () => {
    expect(canonEqual([1, 2], [2, 1])).toBe(false);
    expect(canonEqual({ l: [{ a: 1, b: 2 }] }, { l: [{ b: 2, a: 1 }] })).toBe(true);
  });

  it("unset reads as \\u0000: unset-vs-unset equal, unset-vs-null different", () => {
    expect(canon(undefined)).toBe("\u0000");
    expect(canon(null)).toBe("null");
    expect(canonEqual(undefined, undefined)).toBe(true);
    expect(canonEqual(undefined, null)).toBe(false);
    // An explicit key holding undefined reads as unset too.
    expect(canon({ k: undefined })).toBe(canon({}));
  });

  it("type-distinct values stay distinct", () => {
    expect(canonEqual(0, "0")).toBe(false);
    expect(canonEqual(false, 0)).toBe(false);
    expect(canonEqual("", null)).toBe(false);
  });

  it("accepted ceilings: NaN/Infinity stringify to null; class instances reduce to own keys", () => {
    expect(canon(NaN)).toBe("null");
    expect(canon(Infinity)).toBe("null");
    expect(canonEqual(new Date(0), new Date(86_400_000))).toBe(true); // both -> "{}"
  });

  it("cyclic input throws (each seam rules on it its own way)", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canon(cyclic)).toThrow();
    expect(() => canonEqual(cyclic, { ...cyclic })).toThrow();
  });
});

describe("seam agreement pins", () => {
  it("apply-hooks exports THIS canonEqual, not a lookalike", () => {
    expect(canonEqualFromHooks).toBe(canonEqual);
  });

  // Valid in both slots: prev may be pre-boot, next is the committed shape.
  type DiffArg = Parameters<typeof diffChanged>[0] & Parameters<typeof diffChanged>[1];
  const gen = (config: object, resolved: object) =>
    ({ config, resolved }) as unknown as DiffArg;

  it("store.diffChanged: a reordered rebuild is not changed; absent-to-null is", () => {
    const prev = gen({ webui: { port: 1, tls: false } }, {});
    const reordered = gen({ webui: { tls: false, port: 1 } }, {});
    expect(diffChanged(prev, reordered)).toEqual([]);

    const absent = gen({}, {});
    const nulled = gen({ webui: null }, {});
    expect(diffChanged(absent, nulled)).toEqual(["webui"]);
    expect(diffChanged(nulled, gen({ webui: undefined }, {}))).toEqual(["webui"]);
  });
});
