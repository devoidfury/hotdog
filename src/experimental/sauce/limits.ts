// sauce P1: the frozen budget table (DESIGN 5: "All constants in a frozen
// options.ts-style table ... not config"). Values are the design's, each with
// its source; where the design says "reuse the existing implementation"
// (5.4), this module imports the real thing instead of restating it.

// The exec-timeout sanitizer is REUSED, not reimplemented (settled decision
// 3: "a second timeout vocabulary is a second place the kill ladder can
// drift"). Precedent for the cross-extension import: codemode's exec tool
// imports agentSpawnEnv from the bash tool (src/experimental/codemode/
// exec-tool.ts:38). P2's broker calls resolveExecTimeoutMs when it builds the
// spawn; P1 pins the semantics with a test against the original.
import { resolveBashTimeout } from "@extensions/bash-tool/index.ts";

/** 5.1: program step cap. One eval step per AST node dispatch, loop
 *  iterations and calls included. */
export const STEP_BUDGET = 50_000_000;

/** 5.2 (settled): call-stack cap, in sauce frames. */
export const FRAME_CAP = 1000;

/** 5.3: retained values per program. */
export const MEMORY_CAP_BYTES = 64 * 1024 * 1024;

/** 5.3: streamed-output caps -- the same values codemode enforces
 *  (src/experimental/codemode/options.ts:43,48). */
export const OUTPUT_STREAM_CAP_BYTES = 16 * 1024 * 1024;
export const OUTPUT_STREAM_MAX_ITEMS = 100_000;

/** 5.4 (settled): wall-clock pattern -- codemode's WALL_DEFAULT_MS /
 *  WALL_CEILING_MS values (src/experimental/codemode/options.ts:30,33),
 *  clamp-down-never-honor (codemode tool.ts:118-120). */
export const WALL_DEFAULT_MS = 60_000;
export const WALL_CEILING_MS = 300_000;

/** 5.5 (settled): regex steps per match attempt. */
export const REGEX_STEP_BUDGET = 10_000_000;

/** 5.5: repetition-nesting guard for the backtracker. The linear fast path
 *  (width-1, capture-free children) never recurses per repetition; the
 *  recursive path caps nesting so a pathological subject errors cleanly
 *  instead of overflowing the JS stack. */
export const REGEX_QUANT_DEPTH_CAP = 500;

/** 5.5: {n,m} repeat bounds the compiler accepts. Above this the pattern is
 *  a regex_syntax error (the host would attempt it; sauce refuses -- a
 *  documented tightening, see p1-report.md). */
export const REGEX_REPEAT_MAX = 1_000_000;

/** 5.6: line-length cap on lines conversions (a 100 MB single-line file is
 *  a DoS; the doc says "~1 MiB/line with a named error"). */
export const MAX_LINE_BYTES = 1024 * 1024;

/** How often the wall-clock deadline is polled, in steps (5.4). Every loop
 *  burns steps, so polling the clock every N steps bounds the overshoot to N
 *  dispatches without paying Date.now() per step. */
export const DEADLINE_CHECK_INTERVAL = 4096;

export interface SauceLimits {
  maxSteps: number;
  maxFrames: number;
  maxMemoryBytes: number;
  maxOutputBytes: number;
  maxOutputItems: number;
  /** Wall deadline in ms from run start (already clamped; see
   *  clampWallDeadlineMs for the envelope-facing clamp). */
  wallDeadlineMs: number;
  regexStepBudget: number;
  maxLineBytes: number;
}

const DEFAULT_LIMITS: SauceLimits = {
  maxSteps: STEP_BUDGET,
  maxFrames: FRAME_CAP,
  maxMemoryBytes: MEMORY_CAP_BYTES,
  maxOutputBytes: OUTPUT_STREAM_CAP_BYTES,
  maxOutputItems: OUTPUT_STREAM_MAX_ITEMS,
  wallDeadlineMs: WALL_DEFAULT_MS,
  regexStepBudget: REGEX_STEP_BUDGET,
  maxLineBytes: MAX_LINE_BYTES,
};

/** Fill defaults over a partial override. Limits are caller-supplied
 *  configuration (a host knob, not program text), so garbage is a programming
 *  error: this throws RangeError rather than minting a sauce error. */
export function resolveLimits(partial?: Partial<SauceLimits>): SauceLimits {
  const limits = { ...DEFAULT_LIMITS, ...partial };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof SauceLimits)[]) {
    const v = limits[key];
    if (!Number.isSafeInteger(v) || v < 1) {
      throw new RangeError(`sauce limits: ${key} must be a positive integer, got ${String(v)}`);
    }
  }
  return limits;
}

/** 5.4 wall clamp, codemode tool.ts semantics: absent or invalid -> default;
 *  above the ceiling -> clamped down, never honored. */
export function clampWallDeadlineMs(requested: number | undefined): number {
  if (requested === undefined) return WALL_DEFAULT_MS;
  if (!Number.isFinite(requested) || requested <= 0) return WALL_DEFAULT_MS;
  return Math.min(requested, WALL_CEILING_MS);
}

/** 5.4 (settled): the per-exec timeout is the bash tool's own, sanitized by
 *  the bash tool's own sanitizer. Thin wrapper so the call site names sauce;
 *  the semantics ARE resolveBashTimeout's (invalid -> default, clamped to
 *  [1, maxTimeoutMs]). Pinned by a test that compares against the original
 *  over a table of inputs. */
export function resolveExecTimeoutMs(requested: unknown, defaultMs: number, maxMs?: number): number {
  return resolveBashTimeout(requested, defaultMs, maxMs);
}