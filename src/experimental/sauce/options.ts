// sauce P2: the operation bridge's frozen constants (DESIGN 4.1, 5.x, and
// open item 4). Like codemode's options.ts, these are v1 constants, not
// config keys -- except where the design says to REUSE an existing knob
// (the exec timeout rides the bash tool's own knobs, 5.4), in which case the
// value arrives as a broker option and these are the shipped defaults.

/** 4.1 step 4 (budgets): the run's operation cap -- codemode's 255-call
 *  doctrine (src/experimental/codemode/options.ts:36). Exhaustion errors the
 *  program (the fatal `op_limit` kind), never silently truncates; applied
 *  operations are not undone. */
export const MAX_OPS = 255;

/** The tool name sauce's operations present to the approvals layer. Shell
 *  rules anchor on `bash` and alias onto any `shell`-flagged call, so
 *  `bash.cmd=rm` vetoes sauce's `exec ["rm", ...]` with no new vocabulary
 *  (DESIGN 3.2); a `sauce.*` rule names sauce ops directly. */
export const SAUCE_TOOL_NAME = "sauce";

// ── exec spawn plane (DESIGN 3.1 exec row, 3.2, 5.4) ────────────────────────
// The per-exec timeout is the BASH TOOL's (settled decision 3: "a second
// timeout vocabulary is a second place the kill ladder can drift"); these are
// the shipped bashTool defaults, overridable per broker (production wiring
// reads the bashTool config block; the prototype takes options).

/** bashTool.bashTimeoutMs shipped default (src/extensions/bash-tool/extension.json). */
export const EXEC_TIMEOUT_DEFAULT_MS = 60_000;
/** bashTool.maxTimeoutMs shipped default. */
export const EXEC_TIMEOUT_MAX_MS = 600_000;
/** SIGTERM -> SIGKILL escalation gap for the spawned process group
 *  (codemode's EXEC_KILL_GRACE_MS). */
export const EXEC_KILL_GRACE_MS = 2_000;
/** In-memory output cap across both streams (the bash tool's own
 *  MAX_OUTPUT_CHARS; past it the result says truncated). */
export const EXEC_MAX_OUTPUT_CHARS = 1_000_000;

/** The env gate's shipped default: the names a model-set `env` may carry
 *  (codemode's execModelEnv.allow default). Unset allowlists NOTHING --
 *  the broker fails closed, like the schema default. */
export const EXEC_ENV_ALLOW_DEFAULT: readonly string[] = ["LANG", "LC_ALL", "TZ", "NO_COLOR"];

// ── digest + result assembly (open item 4: codemode's shape) ────────────────
// The digest is capped separately from the output budget; the values are
// codemode's (src/experimental/codemode/options.ts:88-93,40).

export const DIGEST_MAX_ROWS = 256;
export const DIGEST_ARGS_MAX_CHARS = 8192;
export const DIGEST_ARGS_TOTAL_MAX_CHARS = 32_768;
export const DIGEST_ERROR_MAX_CHARS = 500;

/** Output characters kept (head + tail around one elision marker) before the
 *  result rides the ordinary cap stack. */
export const OUTPUT_KEEP_CHARS = 40_000;