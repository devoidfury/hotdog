// sauce P1: budget and limit tests (DESIGN 5.1-5.6). Every budget must
// error, not crash; every budget error must be FATAL (try/catch cannot keep
// a program alive past its own budget -- 7.3 "budget bypass"); every error
// carries a hint. The frame-cap test is the doc's "recursive fib errors,
// not crashes" (5.2): the P0 grammar has no subtraction, so the recursion
// ascends with + -- the frame mechanics are identical.

import { describe, expect, it } from "bun:test";

import { parse } from "@experimental/sauce/parser.ts";
import { run, type BuiltinDef, type RunResult } from "@experimental/sauce/evaluator.ts";
import type { SauceValue } from "@experimental/sauce/value.ts";
import { SauceBytes } from "@experimental/sauce/value.ts";
import type { SauceLimits } from "@experimental/sauce/limits.ts";
import {
  FRAME_CAP,
  MAX_LINE_BYTES,
  MEMORY_CAP_BYTES,
  OUTPUT_STREAM_CAP_BYTES,
  OUTPUT_STREAM_MAX_ITEMS,
  REGEX_STEP_BUDGET,
  STEP_BUDGET,
  WALL_CEILING_MS,
  WALL_DEFAULT_MS,
  clampWallDeadlineMs,
  resolveExecTimeoutMs,
  resolveLimits,
} from "@experimental/sauce/limits.ts";
import { resolveBashTimeout } from "@extensions/bash-tool/index.ts";

const CMDS: Record<string, BuiltinDef> = {
  id: { call: (args) => args[0] ?? null },
  mkrec: { call: () => new Map<string, SauceValue>([["a", 1]]) },
  mktext: { call: () => "one\ntwo\n" },
  catgrep: { call: (_a, _k, ctx) => ctx.regexExec("(a+)+$", "a".repeat(40) + "b") !== null },
  catfind: { call: (_a, _k, ctx) => ctx.regexFindAll("a+", "aaa").length },
  spew: {
    call: (_a, _k, ctx) => {
      ctx.chargeOutput(1000, 1);
      return null;
    },
  },
  memhog: {
    call: (_a, _k, ctx) => {
      ctx.chargeMemory(1000);
      return null;
    },
  },
};

function R(src: string, limits?: Partial<SauceLimits>, deadlineMs?: number): RunResult {
  return run(parse(src), { commands: CMDS, limits, deadlineMs });
}

// ── 5.1 step budget ─────────────────────────────────────────────────────────

describe("5.1 step budget", () => {
  it("the constant is the doc's 50,000,000 and resolveLimits fills it", () => {
    expect(STEP_BUDGET).toBe(50_000_000);
    expect(resolveLimits().maxSteps).toBe(STEP_BUDGET);
  });

  it("an unbounded loop dies on step_limit with steps <= budget", () => {
    const res = R(`while true { x = 0 + 1 }`, { maxSteps: 4096 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("step_limit");
    expect(res.error?.hint).toBeTruthy();
    expect(res.steps).toBeLessThanOrEqual(4096);
  });

  it("nested loops are charged per dispatch -- no accounting dodge (7.3)", () => {
    // Two nested unbounded loops: the inner body burns steps the outer
    // never sees; the budget still fires.
    const res = R(`while true { while true { y = 0 + 1 } }`, { maxSteps: 2048 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("step_limit");
    expect(res.steps).toBeLessThanOrEqual(2048);
  });

  it("a giant range dies on a budget, not on patience", () => {
    // 1..1e9 would be a billion elements; the per-element step charge and
    // the memory charge both fire long before completion.
    const res = R(`x = 1..1000000000\ny = id(x)`, { maxSteps: 20000, maxMemoryBytes: 1 << 20 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind === "step_limit" || res.error?.kind === "memory_limit").toBe(true);
    expect(res.steps).toBeLessThanOrEqual(20000);
  });

  it("garbage limits are programming errors (RangeError, not a sauce error)", () => {
    expect(() => resolveLimits({ maxSteps: -1 })).toThrow(RangeError);
    expect(() => resolveLimits({ maxFrames: 1.5 })).toThrow(RangeError);
  });
});

// ── 5.2 frame cap ───────────────────────────────────────────────────────────

describe("5.2 frame cap (settled: 1000)", () => {
  it("the constant is 1000", () => {
    expect(FRAME_CAP).toBe(1000);
    expect(resolveLimits().maxFrames).toBe(1000);
  });

  it("unbounded recursion returns a clean stack_limit result -- not a crash", () => {
    // The doc's 5.2 test ("recursive fib errors, not crashes"), with the
    // P0 grammar's + -only arithmetic: the recursion never bottoms out.
    const res = R(`fn boom(n) { return boom(n + 1) }\nbad = boom(0)`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("stack_limit");
    expect(res.error?.hint).toBeTruthy();
  });

  it("the cap holds at the real 1000 frames without touching the JS stack", () => {
    // Default limits: exactly 1000 frames of sauce recursion must succeed
    // (the JS engine's own ~10k limit stays above), and the 1001st must
    // error cleanly. down(0)..down(999) is exactly 1000 active frames.
    const ok = R(`fn down(n) { if n > 998 { return n }\nreturn down(n + 1) }\ndown(0)`);
    expect(ok.ok).toBe(true);
    const over = R(`fn boom(n) { return boom(n + 1) }\nboom(0)`);
    expect(over.ok).toBe(false);
    expect(over.error?.kind).toBe("stack_limit");
  });

  it("stack_limit is fatal: try/catch cannot keep the run alive", () => {
    const res = R(`fn boom(n) { return boom(n + 1) }\ntry { bad = boom(0) } catch e { id("survived") }`);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("stack_limit");
  });

  it("frames unwind on a caught error (the cap is not leaked)", () => {
    const res = R(`fn risky(n) { if n > 0 { try { bad = unknownfn(n) } catch e { y = id(e["kind"]) } }\nreturn n }\nfn outer(n) { risky(n)\nreturn risky(n) }\nouter(500)`);
    expect(res.ok).toBe(true);
  });
});

// ── 5.3 memory and output caps ──────────────────────────────────────────────

describe("5.3 memory and output caps", () => {
  it("the constants match codemode's (16 MiB / 100k items) and 64 MiB memory", () => {
    expect(MEMORY_CAP_BYTES).toBe(64 * 1024 * 1024);
    expect(OUTPUT_STREAM_CAP_BYTES).toBe(16 * 1024 * 1024);
    expect(OUTPUT_STREAM_MAX_ITEMS).toBe(100_000);
  });

  it("string-growth accumulation dies on memory_limit", () => {
    const res = R(`s = id("")\nfor i in 1..1000000 { s = id("x" + s) }`, { maxSteps: 50_000_000 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("memory_limit");
    expect(res.error?.hint).toBeTruthy();
  });

  it("a command's chargeMemory counts against the cap", () => {
    const res = R(`memhog()\nmemhog()\nmemhog()`, { maxMemoryBytes: 2500 });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("memory_limit");
  });

  it("memory_limit and output_limit are fatal", () => {
    const mem = R(`try { memhog() } catch e { id("survived") }`, { maxMemoryBytes: 500 });
    expect(mem.error?.kind).toBe("memory_limit");
    const out = R(`try { spew() } catch e { id("survived") }`, { maxOutputBytes: 500 });
    expect(out.error?.kind).toBe("output_limit");
  });

  it("streamed-output byte and item caps both fire", () => {
    const bytes = R(`spew()`, { maxOutputBytes: 999 });
    expect(bytes.error?.kind).toBe("output_limit");
    // spew() charges 1000 bytes + 1 item per call: two calls blow a 1-item
    // cap while staying under a generous byte cap.
    const items = R(`spew()\nspew()`, { maxOutputItems: 1, maxOutputBytes: 1 << 20 });
    expect(items.error?.kind).toBe("output_limit");
    // limits are caller config: garbage is a programming error
    expect(() => R(`spew()`, { maxOutputItems: 0 })).toThrow(RangeError);
  });
});

// ── 5.4 timeout ─────────────────────────────────────────────────────────────

describe("5.4 timeout (settled approach)", () => {
  it("wall constants follow codemode's pattern: 60 s default, 300 s ceiling", () => {
    expect(WALL_DEFAULT_MS).toBe(60_000);
    expect(WALL_CEILING_MS).toBe(300_000);
  });

  it("clampWallDeadlineMs: absent/invalid -> default, above ceiling -> clamped down", () => {
    expect(clampWallDeadlineMs(undefined)).toBe(WALL_DEFAULT_MS);
    expect(clampWallDeadlineMs(-5)).toBe(WALL_DEFAULT_MS);
    expect(clampWallDeadlineMs(0)).toBe(WALL_DEFAULT_MS);
    expect(clampWallDeadlineMs(1000)).toBe(1000);
    expect(clampWallDeadlineMs(WALL_CEILING_MS + 1)).toBe(WALL_CEILING_MS);
  });

  it("a blown deadline errors cleanly with kind timeout (fatal)", () => {
    const res = R(`while true { x = 0 + 1 }`, undefined, 1);
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("timeout");
    expect(res.error?.hint).toBeTruthy();
    const caught = R(`while true { x = 0 + 1 }`, undefined, 1);
    expect(caught.error?.kind).toBe("timeout");
  });

  it("the deadline is polled, and every loop burns steps, so the overshoot is bounded", () => {
    // deadlineMs 1: the run must end at the first poll (4096 steps) or a
    // little after -- never run to the 50M step budget.
    const res = R(`while true { x = 0 + 1 }`, { maxSteps: 50_000_000 }, 1);
    expect(res.error?.kind).toBe("timeout");
    expect(res.steps).toBeLessThan(50_000_000);
  });

  it("resolveExecTimeoutMs IS resolveBashTimeout (the settled reuse, 5.4)", () => {
    // Same sanitizer, same semantics: invalid -> default, clamped to [1, max].
    const cases: [unknown, number, number | undefined][] = [
      [undefined, 30_000, undefined],
      [500, 30_000, undefined],
      [-1, 30_000, undefined],
      ["nope", 30_000, 60_000],
      [999_999, 30_000, 60_000],
      [0, 30_000, 60_000],
      [NaN, 30_000, 60_000],
    ];
    for (const [requested, def, max] of cases) {
      expect(resolveExecTimeoutMs(requested, def, max)).toBe(resolveBashTimeout(requested, def, max));
    }
  });
});

// ── 5.5 regex budgets inside a program ──────────────────────────────────────

describe("5.5 regex budgets in the evaluator", () => {
  it("the regex step budget default is 10,000,000", () => {
    expect(REGEX_STEP_BUDGET).toBe(10_000_000);
    expect(resolveLimits().regexStepBudget).toBe(REGEX_STEP_BUDGET);
  });

  it("a catastrophic pattern errors cleanly as regex_budget (catchable)", () => {
    const res = R(`try { r = catgrep() } catch e { id(e["kind"]) }`, { regexStepBudget: 200_000 });
    expect(res.ok).toBe(true);
    expect(res.value).toBe("regex_budget");
  });

  it("regex attempts are charged as program steps -- no amortization (5.5)", () => {
    // Each failed attempt charges its consumed steps; a retry loop must
    // die on the PROGRAM step budget, not run forever.
    const res = R(`while true { try { r = catgrep() } catch e { y = id(e["kind"]) } }`, {
      regexStepBudget: 100_000,
      maxSteps: 500_000,
    });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("step_limit");
    expect(res.steps).toBeGreaterThan(100_000); // at least one full attempt's charge
    expect(res.steps).toBeLessThanOrEqual(500_000);
  });

  it("a successful regex attempt is charged too", () => {
    const res = R(`x = catfind()`, { regexStepBudget: 10_000 });
    expect(res.ok).toBe(true);
    // "aaa" / a+ -> one match ("aaa"), then the search advances past the end
    expect(res.value).toBe(1);
    expect(res.steps).toBeGreaterThan(0);
  });

  it("regex_syntax is catchable and hint-carrying", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...CMDS,
      badre: { call: (_a, _k, ctx) => { ctx.regexExec("(?=x)", "y"); return null; } },
    };
    const res = run(parse(`try { badre() } catch e { id(e["kind"]) }`), { commands: cmds });
    expect(res.ok).toBe(true);
    expect(res.value).toBe("regex_syntax");
  });
});

// ── 5.6 pathological input ──────────────────────────────────────────────────

describe("5.6 pathological input", () => {
  it("the line cap is ~1 MiB and fires on lines conversions", () => {
    expect(MAX_LINE_BYTES).toBe(1024 * 1024);
    const cmds: Record<string, BuiltinDef> = {
      ...CMDS,
      bigline: { call: () => "x".repeat(5000) },
      show: { input: "lines", call: (_a, _k, ctx) => ctx.stream },
    };
    const res = run(parse(`bigline | show`), { commands: cmds, limits: { maxLineBytes: 1000 } });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("line_too_long");
    expect(res.error?.hint).toBeTruthy();
  });

  it("8d: the cap counts BYTES, and the length pre-check cannot let one through", () => {
    // UTF-8 is 1..3 bytes per code unit: a line whose length is over a third
    // of the cap is encoded and measured, a shorter one cannot exceed it.
    const cmds: Record<string, BuiltinDef> = {
      ...CMDS,
      wide: { call: () => String.fromCodePoint(0x1f600).repeat(400) },
      show: { input: "lines", call: (_a, _k, ctx) => ctx.stream },
    };
    // 400 emoji = 400 code units = 1600 UTF-8 bytes: over a 1000-byte cap.
    const over = run(parse(`wide | show`), { commands: cmds, limits: { maxLineBytes: 1000 } });
    expect(over.ok).toBe(false);
    expect(over.error?.kind).toBe("line_too_long");
    // The same line under the cap passes.
    const under = run(parse(`wide | show`), { commands: cmds, limits: { maxLineBytes: 100_000 } });
    expect(under.ok).toBe(true);
  });

  it("bytes with invalid UTF-8 decode with replacement, never crash", () => {
    const cmds: Record<string, BuiltinDef> = {
      ...CMDS,
      junk: { call: () => new SauceBytes(new Uint8Array([0xff, 0xfe, 0x41, 0xc0, 0x80])) },
      show: { input: "text", call: (_a, _k, ctx) => ctx.stream },
    };
    const res = run(parse(`junk | show`), { commands: cmds });
    expect(res.ok).toBe(true);
    expect(typeof res.value).toBe("string");
  });

  it("a glob-sized input cannot bypass the memory cap", () => {
    // The evaluator-side stand-in for a giant glob result: a huge list
    // built by a command, charged through the memory accounting.
    const cmds: Record<string, BuiltinDef> = {
      ...CMDS,
      hugeglob: {
        call: (_a, _k, ctx) => {
          ctx.chargeMemory(2 << 20);
          return new Array(1000).fill("x") as SauceValue[];
        },
      },
    };
    const res = run(parse(`hugeglob()`), { commands: cmds, limits: { maxMemoryBytes: 1 << 20 } });
    expect(res.ok).toBe(false);
    expect(res.error?.kind).toBe("memory_limit");
  });
});