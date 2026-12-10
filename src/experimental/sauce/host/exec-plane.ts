// sauce P2: the exec spawn plane (DESIGN 3.1 exec row, 3.2, 5.4).
//
// Direct spawn, NO shell: `command` (PATH-resolved or absolute), `args`
// verbatim, `env` only allowlisted names. No command line is ever assembled
// -- an argument containing `;` is one argument (3.2: the SEC-01 wrapper-
// evasion class evaporates because no shell string exists).
//
// The pieces are all reused, never restated (3.1's exec row):
//   - env scrub + agent defaults: agentSpawnEnv (bash tool), the SAME builder
//     codemode's exec tool rides (exec-tool.ts:38 precedent);
//   - the fence: planFor (src/utils/exec-plan.ts:208), probe-and-degrade --
//     no backend means the run still happens plain, REPORTED (the result
//     carries `fence: bwrap|seatbelt|absent`, never silently);
//   - the kill ladder: OWN_PROCESS_GROUP + killProcessGroup, SIGTERM ->
//     grace -> SIGKILL (process-group.ts:18,26; the bash tool's discipline --
//     the SIGKILL escalation stays armed until the group actually exits);
//   - the timeout: resolveExecTimeoutMs -> the bash tool's resolveBashTimeout
//     (settled decision 3; limits.ts delegates, semantics cannot drift);
//   - the env gate: HARD refusal of any name outside the allowlist, never a
//     silent drop (codemode exec-tool's doctrine).

import { spawn, type ChildProcess } from "node:child_process";
import { OWN_PROCESS_GROUP, killProcessGroup } from "@utils/process-group.ts";
import { agentSpawnEnv } from "@extensions/bash-tool/index.ts";
import { planFor } from "@utils/exec-plan.ts";
import { resolveExecTimeoutMs } from "../limits.ts";
import {
  EXEC_KILL_GRACE_MS,
  EXEC_MAX_OUTPUT_CHARS,
  EXEC_TIMEOUT_DEFAULT_MS,
  EXEC_TIMEOUT_MAX_MS,
} from "../options.ts";

/** The validated exec envelope (DESIGN 3.2): no field holds a shell string. */
export interface ExecEnvelope {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  /** Sanitized by resolveExecTimeoutMs at spawn (invalid -> default). */
  timeoutMs?: number;
  /** Merge stderr into stdout (2.6.7: the merged stream is explicit). */
  merge?: boolean;
}

export type ExecEnvelopeResolution =
  | { ok: true; envelope: ExecEnvelope }
  | { ok: false; error: string; hint?: string };

const PARAM_KEYS = ["command", "args", "env", "cwd", "timeout_ms", "merge"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validate the envelope BEFORE spawn (codemode exec-tool's doctrine: a direct
 * dispatcher call, which skips pipeline schema validation, must never reach
 * spawn() with half-shaped input). Unknown fields refuse; a non-allowlisted
 * env name is a hard refusal carrying the name verbatim.
 */
export function resolveExecEnvelope(input: unknown, allowEnv: readonly string[]): ExecEnvelopeResolution {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      error:
        "exec expects an object: { command: string, args?: string[], env?: object, cwd?: string, timeout_ms?: number, merge?: boolean }.",
    };
  }
  const unknown = Object.keys(input).filter((k) => !(PARAM_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      error:
        `exec: unknown parameter(s) ${unknown.map((k) => `\`${k}\``).join(", ")}; ` +
        `allowed: ${PARAM_KEYS.join(", ")}.`,
    };
  }
  const command = input.command;
  if (typeof command !== "string" || command === "") {
    return { ok: false, error: "exec: `command` is required -- the program name (no shell, no path expansion)." };
  }
  let args: string[] = [];
  if (input.args !== undefined) {
    if (!Array.isArray(input.args)) return { ok: false, error: "exec: `args` must be an array of strings." };
    for (let i = 0; i < input.args.length; i++) {
      if (typeof input.args[i] !== "string") {
        return {
          ok: false,
          error: `exec: \`args[${i}]\` is ${typeof input.args[i]}, must be a string (no shell means no composed arguments).`,
        };
      }
      args.push(input.args[i] as string);
    }
  }
  let env: Record<string, string> = {};
  if (input.env !== undefined) {
    if (!isPlainObject(input.env)) return { ok: false, error: "exec: `env` must be an object of string values." };
    for (const [name, value] of Object.entries(input.env)) {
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
  if (input.cwd !== undefined && typeof input.cwd !== "string") {
    return { ok: false, error: "exec: `cwd` must be a string." };
  }
  if (input.timeout_ms !== undefined) {
    const t = input.timeout_ms;
    if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) {
      return { ok: false, error: `exec: \`timeout_ms\` must be a positive number of milliseconds (got ${JSON.stringify(t)}).` };
    }
  }
  if (input.merge !== undefined && typeof input.merge !== "boolean") {
    return { ok: false, error: "exec: `merge` must be a boolean." };
  }
  return {
    ok: true,
    envelope: {
      command,
      args,
      env,
      ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      ...(input.timeout_ms !== undefined ? { timeoutMs: input.timeout_ms as number } : {}),
      ...(input.merge !== undefined ? { merge: input.merge as boolean } : {}),
    },
  };
}

export type FenceLabel = "bwrap" | "seatbelt" | "absent";

export interface ExecOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Output hit the in-memory cap (the tail is dropped, marker appended). */
  truncated: boolean;
  /** The per-exec deadline fired (the group was killed). */
  timedOut: boolean;
  /** Set when the spawn itself failed (command not found, EACCES, ...). */
  spawnError: string | null;
  /** The spawn failure's errno (`ENOENT`, `EACCES`, ...), null when the spawn
   *  happened. The broker turns ENOENT into the `program_not_found` kind --
   *  a missing program is a fact worth naming, not an ordinary failure. */
  spawnErrorCode: string | null;
  /** The fence this spawn actually used -- probe-and-degrade, reported. */
  fence: FenceLabel;
}

export interface SpawnExecOptions {
  command: string;
  args: string[];
  /** Already allowlist-validated model env (merged over the scrubbed base). */
  env: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** Fence override: undefined = probe; null = force a plain spawn (tests). */
  fenceBinary?: string | null;
  /** Workspace roots for the fence plan (rw binds). */
  roots: readonly string[];
  /** The per-run scratch dir (bwrap binds it as /tmp); must exist. */
  scratch: string;
  repoRoot?: string;
  killGraceMs?: number;
  maxOutputChars?: number;
  timeoutDefaultMs?: number;
  timeoutMaxMs?: number;
  envScrubExtra?: readonly string[];
  envScrubbing?: boolean;
}

/**
 * Spawn one program with the full stack: scrubbed agent env, the fence when
 * the probe allows it, own process group, the SIGTERM -> grace -> SIGKILL
 * ladder, run-scoped cancellation, and the output cap. Never throws for a
 * spawn failure -- the outcome carries it (a non-zero exit is a normal
 * result; a spawn error is a clean error outcome).
 */
export async function spawnExec(opts: SpawnExecOptions): Promise<ExecOutcome> {
  const timeout = resolveExecTimeoutMs(
    opts.timeoutMs,
    opts.timeoutDefaultMs ?? EXEC_TIMEOUT_DEFAULT_MS,
    opts.timeoutMaxMs ?? EXEC_TIMEOUT_MAX_MS,
  );
  const grace = opts.killGraceMs ?? EXEC_KILL_GRACE_MS;
  const cap = opts.maxOutputChars ?? EXEC_MAX_OUTPUT_CHARS;

  // THE shared builder (agentSpawnEnv): scrubbed base + agent defaults, then
  // the validated + allowlisted model env merged last. Inline and fenced
  // alike -- the fence's setEnv carries the same map, so a jailed program
  // sees what a plain one would (planFor forces HOME/TMPDIR to the scratch).
  const env = agentSpawnEnv(
    opts.envScrubExtra,
    opts.env,
    opts.envScrubbing === undefined ? true : opts.envScrubbing,
  );

  // Probe-and-degrade: planFor returns a null prefix when no backend is
  // available (the probe is real -- bwrapBinary runs a minimal sandbox);
  // the spawn then happens plain and the outcome REPORTS the fence absent.
  let argv: string[] = [opts.command, ...opts.args];
  let fence: FenceLabel = "absent";
  if (opts.fenceBinary !== null) {
    const { prefixArgv, probe } = planFor({
      roots: [...opts.roots],
      cls: "rw",
      scratch: opts.scratch,
      command: opts.command,
      args: opts.args,
      repoRoot: opts.repoRoot,
      binary: opts.fenceBinary,
      setEnv: env,
    });
    if (prefixArgv !== null) {
      argv = prefixArgv;
      fence = probe ?? "absent";
    }
  }

  if (opts.abortSignal?.aborted) {
    return { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false, spawnError: null, spawnErrorCode: null, fence };
  }

  let proc: ChildProcess;
  try {
    proc = spawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd,
      env,
      ...OWN_PROCESS_GROUP,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      truncated: false,
      timedOut: false,
      spawnError: (e as Error).message,
      spawnErrorCode: (e as NodeJS.ErrnoException).code ?? null,
      fence,
    };
  }

  return new Promise<ExecOutcome>((resolve) => {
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
    // The truncation marker rides EVERY settle path (timeout, cancel, error,
    // close), so a capped child always says so.
    const withMarker = (text: string): string => (truncated ? `${text}\n[output truncated]` : text);

    const finish = (outcome: ExecOutcome): void => {
      if (done) return;
      done = true;
      detachAbort?.();
      detachAbort = null;
      resolve(outcome);
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, decOut.decode(chunk, { stream: true }));
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, decErr.decode(chunk, { stream: true }));
    });

    // Deliberately does NOT clear the kill timer on a timeout settle --
    // after SIGTERM the group may still be alive (bash tool's discipline):
    // a trapped program lives; SIGKILL gets it. The timeout settles with the
    // partial output (codemode's exec posture: a deadline is an outcome, not
    // a wait); the escalation stays armed until the group actually exits.
    const termTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(proc, "SIGTERM");
      finish({
        exitCode: null,
        stdout: withMarker(append(stdout, decOut.decode())),
        stderr: append(stderr, decErr.decode()),
        truncated,
        timedOut: true,
        spawnError: null,
        spawnErrorCode: null,
        fence,
      });
    }, timeout);
    let killTimer = setTimeout(() => killProcessGroup(proc, "SIGKILL"), timeout + grace);

    const onAbort = () => {
      cancelled = true;
      clearTimeout(termTimer);
      killProcessGroup(proc, "SIGTERM");
      clearTimeout(killTimer);
      killTimer = setTimeout(() => killProcessGroup(proc, "SIGKILL"), grace);
      finish({
        exitCode: null,
        stdout: withMarker(append(stdout, decOut.decode())),
        stderr: append(stderr, decErr.decode()),
        truncated,
        timedOut: false,
        spawnError: null,
        spawnErrorCode: null,
        fence,
      });
    };
    if (opts.abortSignal) {
      opts.abortSignal.addEventListener("abort", onAbort, { once: true });
      detachAbort = () => opts.abortSignal?.removeEventListener("abort", onAbort);
    }

    proc.on("close", (code: number | null) => {
      clearTimeout(termTimer);
      if (!timedOut && !cancelled) clearTimeout(killTimer);
      if (done) return; // already settled by the cancel path
      // The final flush goes through the same cap check as every other
      // chunk: a settle path that appends directly can push the result past
      // EXEC_MAX_OUTPUT_CHARS.
      stdout = append(stdout, decOut.decode());
      stderr = append(stderr, decErr.decode());
      finish({ exitCode: code, stdout: withMarker(stdout), stderr, truncated, timedOut, spawnError: null, spawnErrorCode: null, fence });
    });

    proc.on("error", (err: Error) => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      finish({
        exitCode: null,
        stdout: withMarker(stdout),
        stderr: "",
        truncated,
        timedOut,
        spawnError: err.message,
        spawnErrorCode: (err as NodeJS.ErrnoException).code ?? null,
        fence,
      });
    });
  });
}