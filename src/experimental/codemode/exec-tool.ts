// exec: the argv-only program spawn registered by codemode (beside head/tail),
// model-invisible through the same shadow, callable from scripts and any dispatcher.
//
// Two-door rule: the shadow takes every shell door off the MODEL WIRE (bash and exec
// alike -- the model gets neither, only codemode). Script side the doors are NOT
// symmetric: callableInfos (bridge.ts) supersedes every tool declaring a
// `shellCall` descriptor -- and every `userGate.shellTools` overlay name -- out
// of the run's callable table and the discovery meta-ops. `exec` is the exempt
// door and a script's ONLY program route: control over what executes comes from
// argv + the spawn env gate, not from resolving shell-text parsing edge cases.
// The shared rule space (the bash-anchored shell vocab in
// @utils/approvals/rules.ts) gates each dispatch at the nested TOOL_CALL
// pipeline. Codemode off: exec leaves the wire with the surface, bash stays.
//
// Direct spawn, NO shell: `command` (PATH-resolved), `args`, `env` (only
// allowlisted names). No command line is ever assembled -- `echo ";"` is one arg.
// The env channel is where exec differs: `execModelEnv.allow` is enforced HERE (hard
// refusal, never a silent drop), which is why the descriptor declares envSpawnGated
// and the approvals layer skips bash's env-flag demotion for this door. The shipped
// allowlist is pinned disjoint from EXEC_ENV_VARS so no code/trust-path name spawns
// on the model's word.
//
// Both execution paths build the child env via the bash tool's agentSpawnEnv
// (scrubbed base, agent defaults, allowlisted model env last). On the pooled plane
// the allowlist rides the wire as a required scalar (E1: a defaulted copy would
// enforce a different gate than the host); a missing value refuses construction.

import { spawn, type ChildProcess } from "node:child_process";
import { AssistantRetryableError, ConfigError, ToolError } from "@core/error.ts";
import { parseToolInput, ToolResult } from "@core/extensions/tool-utils.ts";
import type { Tool, ToolDef, ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/tool-context.ts";
import type { ConfigKnob, CoreContext } from "@core/extensions/types.ts";
import { getExtensionConfig, readKnob } from "@core/extensions/types.ts";
import type { WireToolConfig } from "@core/tool-exec-protocol.ts";
import { envScrubExtraKeys } from "@utils/env.ts";
import { OWN_PROCESS_GROUP, killProcessGroup } from "@utils/process-group.ts";
import { agentSpawnEnv } from "@extensions/bash-tool/index.ts";
import { EXEC_KILL_GRACE_MS, EXEC_MAX_OUTPUT_CHARS, EXEC_TIMEOUT_MS } from "./options.ts";

export const EXEC_TOOL_NAME = "exec";

const PARAM_KEYS = ["command", "args", "env"] as const;

export interface ExecToolOptions {
  /** Wall deadline for one program (options.ts constant in production; the
   *  test seam is a plain short scalar). */
  timeoutMs: number;
  /** SIGTERM -> SIGKILL escalation gap for the spawned group. */
  killGraceMs: number;
  /** In-memory output cap across both streams. */
  maxOutputChars: number;
  /**
   * The env gate: names the model may set. NO code-side default (the schema
   * default lives in extension.json; unset allowlists NOTHING, fail closed).
   */
  modelEnvAllow: ConfigKnob<readonly string[]>;
  /** Scrub posture + extra keys (same resolved policy the bash tool uses). */
  envScrubExtra?: ConfigKnob<readonly string[] | undefined>;
  envScrubbing?: ConfigKnob<boolean>;
}

type ResolvedCall =
  | { ok: true; command: string; args: string[]; env: Record<string, string> }
  | { ok: false; error: string; hint?: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate the envelope BEFORE spawn: a direct dispatcher call (which skips
 *  pipeline schema validation) must never reach spawn() with half-shaped input. */
export function resolveExecCall(
  input: string | Record<string, unknown> | null,
  allowEnv: readonly string[],
): ResolvedCall {
  const args = parseToolInput(input);
  if (!args || Array.isArray(args) || typeof args !== "object") {
    return {
      ok: false,
      error:
        'exec expects an object: { command: string, args?: string[], env?: Record<string,string> }.',
    };
  }
  const unknown = Object.keys(args).filter(
    (k) => !(PARAM_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0) {
    return {
      ok: false,
      error:
        `exec: unknown parameter(s) ${unknown.map((k) => `\`${k}\``).join(", ")}; ` +
        `allowed: ${PARAM_KEYS.join(", ")}.`,
    };
  }
  const command = args.command;
  if (typeof command !== "string" || command === "") {
    return { ok: false, error: "exec: `command` is required -- the program name (no shell, no path expansion)." };
  }
  let argv: string[] = [];
  if (args.args !== undefined) {
    if (!Array.isArray(args.args)) return { ok: false, error: "exec: `args` must be an array of strings." };
    for (let i = 0; i < args.args.length; i++) {
      if (typeof args.args[i] !== "string") {
        return { ok: false, error: `exec: \`args[${i}]\` is ${typeof args.args[i]}, must be a string (no shell means no composed arguments).` };
      }
    }
    argv = args.args as string[];
  }
  let env: Record<string, string> = {};
  if (args.env !== undefined) {
    if (!isPlainObject(args.env)) return { ok: false, error: "exec: `env` must be an object of string values." };
    for (const [name, value] of Object.entries(args.env)) {
      if (typeof value !== "string") {
        return { ok: false, error: `exec: env \`${name}\` is ${typeof value}, must be a string.` };
      }
      // HARD refusal, never a silent drop: the refused name is worth reporting verbatim.
      if (!allowEnv.includes(name)) {
        return {
          ok: false,
          error:
            `exec: refusing to spawn -- env \`${name}\` is not on the execModelEnv.allow list ` +
            `(allowed: ${allowEnv.length > 0 ? allowEnv.join(", ") : "(empty)"}).`,
          hint: "Drop it from `env`, or ask the operator to add the name to execModelEnv.allow. The spawn did not happen.",
        };
      }
      env[name] = value;
    }
  }
  return { ok: true, command, args: argv, env };
}

export class ExecTool {
  #opts: ExecToolOptions;

  constructor(opts: ExecToolOptions) {
    this.#opts = opts;
  }

  metadata: ToolMetadata = {
    sideEffects: true,
    difficulty: 2,
    tags: ["system"],
    execution: "worker",
    // The approvals argv door (see parseArgvCall / the shell aliasing in rules.ts).
    // envSpawnGated: this tool refuses env names outside execModelEnv.allow at
    // spawn, so approvals skips the bash env-flag shadow here.
    shellCall: { shape: "argv", commandParam: "command", argsParam: "args", envSpawnGated: true },
  };

  toToolDef(): ToolDef {
    return {
      type: "function",
      function: {
        name: EXEC_TOOL_NAME,
        description:
          "Run one program directly (no shell): `command` is the program name, `args` its argv, " +
          "`env` may set ONLY the names on the execModelEnv allow (any other name REFUSES the " +
          "spawn). No pipes, redirections, globs, `$VAR` expansion or word splitting -- argv " +
          "elements arrive verbatim (an argument containing `;` is one argument). Combined " +
          `stdout/stderr are returned; the process runs from the workspace root with a fixed ` +
          `${this.#opts.timeoutMs}ms deadline. This is the script's program door: bash's text ` +
          "door is superseded and not script-callable. Batch and filter around `exec` in the " +
          "script; a non-zero exit is a normal result that folds into the text as `[exit N]`.",
        parameters: {
          type: "object",
          properties: {
            command: {
              type: "string",
              description: "Program name (resolved on PATH) or an absolute path. No shell, no expansion.",
            },
            args: {
              type: "array",
              items: { type: "string" },
              description: "Argument vector, verbatim. Operators are data.",
            },
            env: {
              type: "object",
              additionalProperties: { type: "string" },
              description:
                "Extra environment variables. Names outside execModelEnv.allow are refused with an error (never dropped); the scrubbed base env always applies first.",
            },
          },
          required: ["command"],
          additionalProperties: false,
        },
      },
    };
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const allow = readKnob(this.#opts.modelEnvAllow);
    const resolved = resolveExecCall(input, allow);
    if (!resolved.ok) {
      return resolved.hint
        ? ToolResult.err(resolved.error).withHint(resolved.hint)
        : ToolResult.err(resolved.error);
    }

    // Run from the workspace root like bash (missing workspace inherits CWD).
    const cwd = (ctx?.get?.("workspace") as { root?: string } | undefined)?.root;
    const abortSignal = ctx?.get?.("abortSignal") as AbortSignal | undefined;
    if (abortSignal?.aborted) {
      throw new ToolError("Command cancelled before it started");
    }

    // THE shared builder (agentSpawnEnv): scrubbed base + agent defaults, then
    // the validated + allowlisted model env merged last. Inline and pooled alike.
    const env = agentSpawnEnv(
      this.#opts.envScrubExtra === undefined ? undefined : readKnob(this.#opts.envScrubExtra),
      resolved.env,
      this.#opts.envScrubbing === undefined ? true : readKnob(this.#opts.envScrubbing),
    );

    let proc: ChildProcess;
    try {
      proc = spawn(resolved.command, resolved.args, {
        cwd,
        env,
        ...OWN_PROCESS_GROUP,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return ToolResult.err(`Error: ${(e as Error).message}`);
    }

    return new Promise<ToolResult>((resolve, reject) => {
      const timeoutMs = this.#opts.timeoutMs;
      const cap = this.#opts.maxOutputChars;
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let done = false;
      let timedOut = false;
      let cancelled = false;
      let detachAbort: (() => void) | null = null;
      const decOut = new TextDecoder();
      const decErr = new TextDecoder();

      const append = (current: string, chunk: string): string => {
        if (truncated) return current;
        const next = current + chunk;
        if (next.length > cap) {
          truncated = true;
          return next.slice(0, cap);
        }
        return next;
      };

      // Deliberately does NOT clear the kill timer on a timeout settle --
      // after SIGTERM the group may still be alive (bash tool's discipline).
      const finish = (result: ToolResult | Error) => {
        if (done) return;
        done = true;
        detachAbort?.();
        detachAbort = null;
        if (result instanceof Error) reject(result);
        else resolve(result);
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        stdout = append(stdout, decOut.decode(chunk, { stream: true }));
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr = append(stderr, decErr.decode(chunk, { stream: true }));
      });

      const termTimer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(proc, "SIGTERM");
        finish(
          AssistantRetryableError.WithHint(
            `Command timed out after ${timeoutMs}ms`,
            "Run less per exec call, or filter inside the script around it.",
          ),
        );
      }, timeoutMs);
      // Escalation stays armed until the group actually dies (bash tool's
      // discipline): after TERM a trapped program may live; SIGKILL gets it.
      let killTimer = setTimeout(() => killProcessGroup(proc, "SIGKILL"), timeoutMs + this.#opts.killGraceMs);

      const onAbort = () => {
        cancelled = true;
        clearTimeout(termTimer);
        killProcessGroup(proc, "SIGTERM");
        clearTimeout(killTimer);
        killTimer = setTimeout(() => killProcessGroup(proc, "SIGKILL"), this.#opts.killGraceMs);
        finish(new ToolError("Command cancelled"));
      };
      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
        detachAbort = () => abortSignal.removeEventListener("abort", onAbort);
      }

      proc.on("close", (code: number | null) => {
        clearTimeout(termTimer);
        if (!timedOut && !cancelled) clearTimeout(killTimer);
        if (done) return; // already settled by the timeout/cancel path
        stdout += decOut.decode();
        stderr += decErr.decode();
        let output = [stdout, stderr].filter(Boolean).join("\n");
        if (truncated) output += "\n[output truncated]";
        finish(
          ToolResult.ok(output).withEntries({
            command: resolved.command,
            exit_code: String(code),
            ...(truncated ? { truncated: "true" } : {}),
          }),
        );
      });

      proc.on("error", (err: Error) => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        finish(ToolResult.err(`Error: ${err.message}`));
      });
    });
  }
}

/** The inline entry: the env allowlist is a live reader over the resolved
 *  `execModelEnv` block (schema-owned default; unset allowlists NOTHING). */
export function createExecTool(core: CoreContext): ExecTool {
  return new ExecTool({
    timeoutMs: EXEC_TIMEOUT_MS,
    killGraceMs: EXEC_KILL_GRACE_MS,
    maxOutputChars: EXEC_MAX_OUTPUT_CHARS,
    modelEnvAllow: () => {
      const list =
        getExtensionConfig<{ allow?: unknown }>(core, "execModelEnv").allow;
      return Array.isArray(list) ? list.filter((n): n is string => typeof n === "string") : [];
    },
    envScrubExtra: () => envScrubExtraKeys(core.config),
    envScrubbing: () => core.resolved?.envScrubbing !== false,
  });
}

// ── Pool-runner wire factory ─────────────────────────────────────────────────

/**
 * Factory the POOLED RUNNER builds this tool from. E1: the env allowlist is a
 * REQUIRED plain wire value -- the runner boots no config, and a defaulted
 * second copy of the gate is how a plane drifts from the host. Missing/malformed
 * refuses construction (loud invoke failure), like `reqWireNum`.
 */
export const WIRE_TOOL_FACTORIES: Record<string, (cfg: WireToolConfig) => Tool> = {
  exec: (cfg) => {
    const allow = cfg.execModelEnv?.allow;
    if (!Array.isArray(allow) || allow.some((n) => typeof n !== "string")) {
      throw new ConfigError("tool-exec ctx: missing string[] config execModelEnv.allow");
    }
    return new ExecTool({
      timeoutMs: EXEC_TIMEOUT_MS,
      killGraceMs: EXEC_KILL_GRACE_MS,
      maxOutputChars: EXEC_MAX_OUTPUT_CHARS,
      modelEnvAllow: allow,
      envScrubExtra: cfg.envScrubExtra,
      envScrubbing: cfg.envScrubbing !== false,
    }) as unknown as Tool;
  },
};
