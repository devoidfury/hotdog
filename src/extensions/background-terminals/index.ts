// Background terminals: run_terminal / terminal_output / stop_terminal.
//
// Long-lived processes (dev servers, watchers, builds) get a shell_id and an
// owned process group; bash stays synchronous for everything short. The wake
// matters more than the poll: on child exit the registry fires exactly one
// completion notice through the task-completion path (TaskManager ->
// MessageBus, steering + system tag), so a waiting turn ENDS and the notice
// arrives instead of a poll loop. loop-detect already flags the repeated
// terminal_output signature; its nudge now teaches the wake pattern.
//
// Approvals parity with bash is structural: the tools declare bash's exact
// shellCall descriptor, so user-gate tokenizes `command` with the same
// vocabulary and bash-anchored rules alias onto these calls via the shell
// family flag. The tool never calls decide() -- neither does bash.
//
// Non-scope: no pty (pipe capture only), no shell-state persistence, no
// interactive stdin (stdio ignore), no pager, no config knobs beyond the
// core-injected `enabled`.

import {
  toolDef,
  param,
  ToolResult,
  parseToolInput,
} from "@core/extensions/tool-utils.ts";
import { HOOKS } from "@core/hooks.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import {
  CoreContext,
  ExtensionInstance,
  ToolContext,
  getExtensionConfig,
} from "@core/extensions/types.ts";
import { TaskManager } from "@core/session/task-manager.ts";
import { TASK_STATUS, type TaskStatus } from "@core/session/task-types.ts";
import { formatError, ToolError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import { envScrubExtraKeys } from "@utils/env.ts";
import type { Workspace } from "@utils/workspace.ts";
import { TASK_MANAGER_SERVICE } from "../subagents/index.ts";
import { agentSpawnEnv } from "../bash-tool/index.ts";
import {
  TerminalRegistry,
  TAIL_LINES_DEFAULT,
  MAX_TAIL_LINES,
  KILL_GRACE_MS,
  type TerminalExitInfo,
  type TerminalRecord,
} from "./terminals.ts";

/** bash's shellCall descriptor, verbatim: the gate tokenizes `command`
 *  with the bash vocabulary and the shell-family flag aliases bash-anchored
 *  rules onto these calls. */
const SHELL_CALL = { shape: "text", commandParam: "command" } as const;

/** The wake notice body (the heading is TaskManager's, status-word per the
 *  owner ruling). Child output rides as `untrusted` inside the delivery. */
function wakeBody(info: TerminalExitInfo): string {
  return (
    `Background terminal ${info.shellId} exited.\n` +
    `command: ${info.commandLine}\n` +
    `exit_code: ${info.exitCode}\n` +
    `duration_ms: ${info.durationMs}\n` +
    `output tail:\n${info.tail || "(no output)"}`
  );
}

/** TaskManager completion status for one exit: stop-initiated exits are
 *  suppressed before delivery (stop_terminal already answered), so only
 *  natural exits reach here. */
function statusForExit(exitCode: number | null): TaskStatus {
  return exitCode === 0 ? TASK_STATUS.COMPLETED : TASK_STATUS.FAILED;
}

interface TerminalToolDeps {
  registry: TerminalRegistry;
  /** Resolved at SPAWN time by the caller: scrub posture + extras. */
  spawnEnv: () => Record<string, string>;
  /** TaskManager for the wake path: tool-context mount first (subagents
   *  mounts it on every call context), service registry as fallback. */
  taskManager: (ctx: ToolContext) => TaskManager | null;
}

function sessionIdOf(ctx: ToolContext): string {
  const agent = ctx?.get?.("agent") as { sessionId?: string } | undefined;
  return agent?.sessionId ?? "standalone";
}

export class RunTerminalTool {
  static readonly TOOL_NAME = "run_terminal";
  metadata: ToolMetadata = {
    sideEffects: true,
    difficulty: 2,
    tags: ["system"],
    // Approvals reads `command` as a shell command line, exactly like bash:
    // same descriptor, same tokenizer, same rule vocabulary.
    shellCall: SHELL_CALL,
    argDisplay: { command: { preview: "first-line", syntax: "shell" } },
    display: [{ kind: "code", source: "args", arg: "command", lang: "shell" }],
  };

  constructor(private deps: TerminalToolDeps) {}

  toToolDef() {
    return toolDef(
      RunTerminalTool.TOOL_NAME,
      `ONLY for processes that outlive the call (dev server, watcher, build that keeps running) -- a command you run to completion belongs in \`bash\`, which returns its full output synchronously; do NOT use this tool for short commands. ` +
        `Start a long-lived process in the background and return immediately with its shell_id. ` +
        `Runs under bash with an owned process group; combined stdout/stderr is captured to a bounded ring buffer. ` +
        `You will receive a completion notice when the process exits -- do NOT poll in a loop: end the turn and the notice arrives. ` +
        `Use terminal_output to inspect live output, stop_terminal to end it. No timeout: stopped only by stop_terminal or session end.`,
      {
        properties: {
          command: param("string", "The shell command to run in the background."),
        },
        required: ["command"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'command' string",
      );
    }
    const command = args.command as string;
    if (!command) {
      return ToolResult.err("Error: command is required");
    }
    // An already-cancelled run never even spawns (bash's queued-call guard).
    // NOTE: the run signal is NOT wired past this point -- the terminal must
    // outlive the run that started it; that is the whole wake pattern.
    const abortSignal = ctx?.get?.("abortSignal") as AbortSignal | undefined;
    if (abortSignal?.aborted) {
      throw new ToolError("Command cancelled before it started");
    }

    const workspace = ctx?.get?.("workspace") as Workspace | undefined;
    const sessionId = sessionIdOf(ctx);
    let record: TerminalRecord;
    try {
      record = this.deps.registry.start({
        sessionId,
        command,
        cwd: workspace?.root,
        env: this.deps.spawnEnv(),
        onExit: (info) => this.deliverWake(ctx, info),
      });
    } catch (e: unknown) {
      return ToolResult.err(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }

    return ToolResult.ok(
      `Terminal ${record.shellId} started (pid ${record.proc.pid}). ` +
        `You will receive a completion notice when it exits -- end the turn; do not poll.`,
    ).withEntries({
      shell_id: record.shellId,
      pid: String(record.proc.pid ?? ""),
      status: "running",
    });
  }

  /** The wake: exactly-once delivery through the task-completion path
   *  (TaskManager owns the framing -- harness source, untrusted body,
   *  steering + system tag on the owner session's bus). */
  private deliverWake(ctx: ToolContext, info: TerminalExitInfo): void {
    const tasks = this.deps.taskManager(ctx);
    if (!tasks) return; // no bus to wake: the terminal stays pollable
    try {
      tasks.deliverTaskCompletion(info.shellId, wakeBody(info), {
        sessionId: info.sessionId,
      }, statusForExit(info.exitCode));
    } catch (e: unknown) {
      // Delivery failure must not break the settle; the record is already
      // settled and terminal_output still answers.
      logger.error(`[background-terminals] wake delivery failed for ${info.shellId}: ${formatError(e)}`);
    }
  }
}

export class TerminalOutputTool {
  static readonly TOOL_NAME = "terminal_output";
  metadata: ToolMetadata = {
    sideEffects: false,
    difficulty: 1,
    tags: ["system"],
  };

  constructor(private deps: TerminalToolDeps) {}

  toToolDef() {
    return toolDef(
      TerminalOutputTool.TOOL_NAME,
      `Read the captured output of a background terminal (run_terminal). Returns the tail plus status: ` +
        `"running", or "exited" with exit_code and duration_ms. Prefer waiting for the exit completion notice ` +
        `over repeated polling -- identical polls of a quiet terminal trip the loop detector.`,
      {
        properties: {
          shell_id: param("string", "The terminal id returned by run_terminal."),
          tail: param("integer", `Maximum output lines to return (default ${TAIL_LINES_DEFAULT}, max ${MAX_TAIL_LINES}).`),
        },
        required: ["shell_id"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'shell_id' string (optional: tail)",
      );
    }
    const shellId = args.shell_id as string;
    if (!shellId) {
      return ToolResult.err("Error: shell_id is required");
    }
    const record = this.deps.registry.get(shellId);
    if (!record) {
      const live = this.deps.registry.liveIds(sessionIdOf(ctx));
      return ToolResult.err(`Error: unknown terminal '${shellId}'`).withHint(
        live.length
          ? `Live terminals in this session: ${live.join(", ")}. Exited terminals are reclaimed at session end.`
          : "No live terminals in this session. Start one with run_terminal.",
      );
    }

    const requested = args.tail;
    const lines =
      typeof requested === "number" && Number.isFinite(requested) && requested > 0
        ? Math.min(Math.floor(requested), MAX_TAIL_LINES)
        : TAIL_LINES_DEFAULT;
    const tail = this.deps.registry.outputTail(record, lines);
    let text = tail.text;
    const cut = tail.cut;

    const entries: Record<string, string> = {
      shell_id: record.shellId,
      status: record.settled ? "exited" : "running",
    };
    if (record.settled) {
      entries.exit_code = String(record.exitCode);
      entries.duration_ms = String(record.durationMs);
    }
    if (cut || record.droppedChars > 0) {
      entries.truncated = "true";
      if (record.droppedChars > 0) {
        text = `[... ${record.droppedChars} earlier chars dropped]\n${text}`;
      }
    }
    return ToolResult.ok(text || "(no output yet)").withEntries(entries);
  }
}

export class StopTerminalTool {
  static readonly TOOL_NAME = "stop_terminal";
  metadata: ToolMetadata = {
    sideEffects: true,
    difficulty: 2,
    tags: ["system"],
  };

  constructor(private deps: TerminalToolDeps) {}

  toToolDef() {
    return toolDef(
      StopTerminalTool.TOOL_NAME,
      `Stop a background terminal (run_terminal): SIGTERM to the whole process group, then SIGKILL after a ${KILL_GRACE_MS}ms grace period. ` +
        `Returns the final status. Stopping an exited terminal is a no-op that returns its recorded outcome.`,
      {
        properties: {
          shell_id: param("string", "The terminal id returned by run_terminal."),
        },
        required: ["shell_id"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'shell_id' string",
      );
    }
    const shellId = args.shell_id as string;
    if (!shellId) {
      return ToolResult.err("Error: shell_id is required");
    }
    const record = this.deps.registry.get(shellId);
    if (!record) {
      const live = this.deps.registry.liveIds(sessionIdOf(ctx));
      return ToolResult.err(`Error: unknown terminal '${shellId}'`).withHint(
        live.length
          ? `Live terminals in this session: ${live.join(", ")}.`
          : "No live terminals in this session.",
      );
    }

    if (record.settled) {
      // Already exited: report the recorded outcome; no kill, no new wake
      // (settle-once -- the exit notice already fired or was suppressed).
      return this.statusResult(record);
    }

    this.deps.registry.sendKillLadder(record);
    // Await the close bounded by the grace period + a margin: TERM usually
    // lands well inside it. If the group somehow outlives that, report
    // "stopping" -- the KILL escalation stays armed and the record still
    // settles (settle-once).
    const closed = await Promise.race([
      record.closed,
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), KILL_GRACE_MS + 500),
      ),
    ]);
    if (!closed) {
      return ToolResult.ok(
        `Terminal ${shellId} stopping: SIGTERM sent, SIGKILL armed for ${KILL_GRACE_MS}ms.`,
      ).withEntries({ shell_id: shellId, status: "stopping" });
    }
    return this.statusResult(record);
  }

  private statusResult(record: TerminalRecord): ToolResult {
    return ToolResult.ok(
      `Terminal ${record.shellId} exited with code ${record.exitCode} after ${record.durationMs}ms.`,
    ).withEntries({
      shell_id: record.shellId,
      status: "exited",
      exit_code: String(record.exitCode),
      duration_ms: String(record.durationMs),
    });
  }
}

// ── Extension Entry Point ───────────────────────────────────────────────────

export function create(core: CoreContext): ExtensionInstance {
  const registry = new TerminalRegistry();

  // bashTool.env rides the same boot-snapshot trust model as bash itself
  // (a subprocess env map is a code-execution channel, not a knob); the
  // scrub posture and extra-key list resolve per spawn, like bash's.
  const bashEnv = getExtensionConfig<{ env?: Record<string, unknown> }>(
    core,
    "bashTool",
  ).env as Record<string, string> | undefined;

  const deps: TerminalToolDeps = {
    registry,
    spawnEnv: () =>
      agentSpawnEnv(
        envScrubExtraKeys(core.config),
        bashEnv,
        core.resolved?.envScrubbing !== false,
      ),
    taskManager: (ctx) =>
      (ctx?.get?.("taskManager") as TaskManager | null | undefined) ??
      (core.services?.has?.(TASK_MANAGER_SERVICE)
        ? (core.services.get(TASK_MANAGER_SERVICE) as TaskManager)
        : null),
  };

  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register(RunTerminalTool.TOOL_NAME, new RunTerminalTool(deps));
        registry.register(TerminalOutputTool.TOOL_NAME, new TerminalOutputTool(deps));
        registry.register(StopTerminalTool.TOOL_NAME, new StopTerminalTool(deps));
      },

      // Session teardown: kill every owned process group for the session
      // (ladder fired, not awaited -- teardown must not block on the grace
      // period), suppress pending wakes (the bus is going away), and drop
      // the session's records wholesale (the loop-detect reclaim shape).
      // Ceiling: a hotdog crash (SIGKILL) leaves detached groups behind --
      // same trade-off as bash-tool's detached children, documented in
      // src/utils/process-group.ts; no orphan scan covers bare children.
      [HOOKS.SESSION_END]: ({ sessionId }: { sessionId: string }) => {
        registry.endSession(sessionId);
      },
    },
  };
}