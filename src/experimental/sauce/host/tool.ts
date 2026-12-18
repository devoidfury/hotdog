// sauce P3: the model-facing tool -- the extension's one wire surface
// (DESIGN 7.2: "Tool def description carrying the envelope, caps, and argv
// doctrine"). One `sauce` call runs one sauce program; the program's
// operations ride the host's gates, caps and journal (the P2 seam), and the
// assembled one-tool-result (header, output block, host-recorded digest)
// comes back as a single ToolResult -- codemode's shape, open item 4.
//
// The envelope is exactly { source (required string), timeout_ms?,
// max_output_chars? } with additionalProperties: false: an invented key is
// a schema error, and resolveRunOptions() re-checks pre-execution at the tool
// boundary (refusals are model-fixable errors with hints). Over-ceiling
// values clamp down, never honored; absent options take the defaults.
//
// Approvals: the inner operations are decided by the broker under the
// session's compiled rule-set (4.1 step 3). The rules are resolved the same
// way the user-gate resolves them at boot -- the same exported utility
// (resolveAccessRules), the same inputs (the userGate block, the access dir,
// the boot profile's overrides) -- so sauce's inner ops see the same
// rule-set the gate sees. Access files are re-read per call (a runtime write
// lands); the boot profile is fixed for the process (the gate's own
// disclosed limitation). A run has no prompt surface, so an ask verdict
// fails closed (4.1: "fail pending approvals closed").

import { parseToolInput, ToolResult } from "@core/extensions/tool-utils.ts";
import type { Tool, ToolDef, ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/tool-context.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { getExtensionConfig } from "@core/extensions/types.ts";
import { formatError } from "@core/error.ts";
import { join } from "node:path";
import { compileApprovalRules, type ApprovalRules, type ResolvedUserGateConfig } from "@utils/approvals/rules.ts";
import { ACCESS_SUBPATH, resolveAccessRules } from "@utils/approvals/access.ts";
import { WALL_CEILING_MS, WALL_DEFAULT_MS } from "../limits.ts";
import { OUTPUT_KEEP_CHARS, SAUCE_TOOL_NAME } from "../options.ts";
import { runSauce } from "./run.ts";

export const SAUCE_TOOL_DESCRIPTION =
  "Run a sauce script -- a shell-like language. One call can replace a sequence of " +
  "model<->tool round trips. There is no shell string, no word splitting, no globbing, " +
  "no $VAR expansion. Redirection: exactly four tokens are recognized in a command call " +
  "-- 2>&1 (merge stderr into stdout), 2>/dev/null (the value is stdout), >/dev/null and " +
  "1>/dev/null (the value is stderr); every other redirect shape refuses -- file " +
  "redirection is out of scope (output files are written with write). " +
  "Sugar: a statement starting with a bare word or quoted string is a command call, each word " +
  "exactly one argument (`git status --short` runs git with argv [\"git\",\"status\",\"--short\"]). " +
  "Pipelines move values: `read_lines \"f\" | head 20`; a stage is a builtin that " +
  "declares a stage form -- external commands are not stages (argv in, record out), so " +
  "sequence external work with `;` or bind the record. A stage also runs as a call with " +
  "the stream first (`tail(xs, 2)`), and a pipeline parses inside a call's argument list " +
  "(`to_text(r.stdout | tail 2)`). Doors: `exec` is the only program " +
  "door (argv only, no shell); read/read_lines/write/list_dir/glob/grep/find/cd are the " +
  "file doors; every operation is mediated (gate, caps, journal) and errors carry hints. " +
  "Options `timeout_ms` and `max_output_chars` tighten the host defaults; values above " +
  "the host ceilings are clamped down, never loosened.";

const PARAM_KEYS = ["source", "timeout_ms", "max_output_chars"] as const;

export interface ResolvedRunOptions {
  source: string;
  /** Wall deadline already clamped to WALL_CEILING_MS. */
  timeoutMs: number;
  /** Output characters kept (head + tail); clamped to OUTPUT_KEEP_CHARS. */
  maxOutputChars: number;
  /** Human-readable clamp notes, e.g. "timeout_ms=300000 (clamped down from 999999)". */
  envelopeNotes: string[];
}

export type RunOptionsResolution =
  | { ok: true; opts: ResolvedRunOptions }
  | { ok: false; error: string };

function positiveInteger(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/**
 * Validate + resolve the call envelope BEFORE anything runs: non-integer /
 * zero / negative options and unknown properties are refused with a
 * model-fixable error; over-ceiling values clamp down; absent options take
 * the defaults. (codemode tool.ts's resolveRunOptions, same shape.)
 */
export function resolveRunOptions(
  input: string | Record<string, unknown> | null,
): RunOptionsResolution {
  const parsed = parseToolInput(input);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    return {
      ok: false,
      error:
        "sauce expects an object with a `source` string " +
        '(e.g. {"source":"read \\"README.md\\" | head 20"}).',
    };
  }

  const unknown = Object.keys(parsed).filter(
    (k) => !(PARAM_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0) {
    return {
      ok: false,
      error:
        `sauce: unknown parameter(s) ${unknown.map((k) => `\`${k}\``).join(", ")}; ` +
        `allowed: ${PARAM_KEYS.join(", ")}.`,
    };
  }

  const source = parsed.source;
  if (typeof source !== "string" || source.trim().length === 0) {
    return {
      ok: false,
      error: "sauce: `source` is required -- the sauce program to run, as a string.",
    };
  }

  const envelopeNotes: string[] = [];

  let timeoutMs = WALL_DEFAULT_MS;
  const rawTimeout = parsed.timeout_ms;
  if (rawTimeout !== undefined) {
    if (!positiveInteger(rawTimeout)) {
      return {
        ok: false,
        error:
          `sauce: \`timeout_ms\` must be a positive integer of milliseconds ` +
          `(got ${JSON.stringify(rawTimeout)}).`,
      };
    }
    timeoutMs = rawTimeout as number;
    if (timeoutMs > WALL_CEILING_MS) {
      envelopeNotes.push(`timeout_ms=${WALL_CEILING_MS} (clamped down from ${rawTimeout})`);
      timeoutMs = WALL_CEILING_MS;
    } else {
      envelopeNotes.push(`timeout_ms=${timeoutMs}`);
    }
  } else {
    envelopeNotes.push(`timeout_ms=${WALL_DEFAULT_MS} (default)`);
  }

  let maxOutputChars = OUTPUT_KEEP_CHARS;
  const rawOutput = parsed.max_output_chars;
  if (rawOutput !== undefined) {
    if (!positiveInteger(rawOutput)) {
      return {
        ok: false,
        error:
          `sauce: \`max_output_chars\` must be a positive integer of characters ` +
          `(got ${JSON.stringify(rawOutput)}).`,
      };
    }
    maxOutputChars = rawOutput as number;
    if (maxOutputChars > OUTPUT_KEEP_CHARS) {
      envelopeNotes.push(
        `max_output_chars=${OUTPUT_KEEP_CHARS} (clamped down from ${rawOutput})`,
      );
      maxOutputChars = OUTPUT_KEEP_CHARS;
    } else {
      envelopeNotes.push(`max_output_chars=${maxOutputChars}`);
    }
  } else {
    envelopeNotes.push(`max_output_chars=${OUTPUT_KEEP_CHARS} (default)`);
  }

  return { ok: true, opts: { source, timeoutMs, maxOutputChars, envelopeNotes } };
}

export interface SauceToolDeps {
  /** Injected rule-set (tests); resolved from the userGate block otherwise. */
  rules?: ApprovalRules;
}

export class SauceTool implements Tool {
  #core: CoreContext;
  #deps: SauceToolDeps;

  constructor(core: CoreContext, deps: SauceToolDeps = {}) {
    this.#core = core;
    this.#deps = deps;
  }

  metadata: ToolMetadata = {
    sideEffects: true,
    difficulty: 4,
    tags: ["system"],
    display: [{ kind: "code", lang: "sauce", source: "args", arg: "source" }],
  };

  toToolDef(): ToolDef {
    return {
      type: "function",
      function: {
        name: SAUCE_TOOL_NAME,
        description: SAUCE_TOOL_DESCRIPTION,
        parameters: {
          type: "object",
          properties: {
            source: {
              type: "string",
              description:
                "The sauce program to run: statements separated by newlines or `;`, " +
                "pipelines with `|`, sugar command words, frozen builtins. No shell " +
                "syntax exists -- `&&`, `>`, `$VAR` and word splitting are not part " +
                "of the language.",
            },
            timeout_ms: {
              type: "integer",
              minimum: 1,
              description:
                `Wall-clock deadline in milliseconds. Default ${WALL_DEFAULT_MS}; ` +
                `host ceiling ${WALL_CEILING_MS} -- larger values are clamped down, never honored.`,
            },
            max_output_chars: {
              type: "integer",
              minimum: 1,
              description:
                `Output characters kept (head + tail). Default ${OUTPUT_KEEP_CHARS}; ` +
                "it can only be lowered, never raised.",
            },
          },
          required: ["source"],
          additionalProperties: false,
        },
      },
    };
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const resolved = resolveRunOptions(input);
    if (!resolved.ok) {
      return new ToolResult({
        error: resolved.error,
        hint:
          "Retry with a valid envelope: `source` (string) required; " +
          "`timeout_ms` / `max_output_chars` optional positive integers.",
      });
    }

    const workspace = ctx?.get("workspace");
    if (!workspace) {
      return new ToolResult({
        error:
          "sauce: the tool context carries no workspace -- the program's paths " +
          "have no boundary to resolve against. The script was NOT executed.",
        hint: "This is a host wiring problem, not a program problem; report it.",
      });
    }

    let rules: ApprovalRules;
    try {
      rules = this.#resolveRules();
    } catch (e) {
      return new ToolResult({
        error: `sauce: approval rules could not be resolved -- ${formatError(e)}. The script was NOT executed.`,
        hint: "Fix the userGate config (hotdog rescue diagnoses it); a run never starts ungated.",
      });
    }

    // The session identity (the agent's sessionId, mounted on the
    // context by the ToolExecutor) keys the per-session cwd state, so cd
    // persists across calls within a session. No agent (hand-built context)
    // or no sessionId: no key, no persistence (the pre-fix behavior).
    const agent = ctx?.get("agent") as { sessionId?: unknown } | undefined;
    const sessionKey =
      typeof agent?.sessionId === "string" && agent.sessionId !== ""
        ? agent.sessionId
        : undefined;

    const run = await runSauce(resolved.opts.source, {
      workspace,
      rules,
      sessionKey,
      deadlineMs: resolved.opts.timeoutMs,
      maxOutputChars: resolved.opts.maxOutputChars,
      abortSignal: ctx?.get("abortSignal"),
    });

    return new ToolResult({
      output: run.result,
      error: run.error,
      hint: run.hint ?? undefined,
    });
  }

  /**
   * The session's compiled rule-set, resolved the way the user-gate resolves
   * it at boot: the same exported utility (resolveAccessRules), the same
   * inputs. Gate off -> no prompts, no enforcement: inner ops run ungated
   * (the operator's chosen posture). Injection wins (tests).
   */
  #resolveRules(): ApprovalRules {
    if (this.#deps.rules !== undefined) return this.#deps.rules;
    const raw = getExtensionConfig<ResolvedUserGateConfig>(this.#core, "userGate");
    if (raw.enabled !== true) {
      return compileApprovalRules({ default: "allow" });
    }
    const configDir =
      typeof this.#core.resolved?.configDir === "string" && this.#core.resolved.configDir !== ""
        ? this.#core.resolved.configDir
        : null;
    const bootProfile = this.#core.resolved?.profileDef ?? null;
    const resolution = resolveAccessRules({
      block: raw,
      accessDir: configDir !== null ? join(configDir, ACCESS_SUBPATH) : null,
      profileSelection: bootProfile?.accessRules,
      profileOverrides: {
        allow: bootProfile?.accessAllow,
        ask: bootProfile?.accessAsk,
        deny: bootProfile?.accessDeny,
      },
    });
    return resolution.rules;
  }
}