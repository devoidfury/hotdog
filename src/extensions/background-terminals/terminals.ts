// Terminal registry for the background-terminals tools -- the state that
// makes run_terminal / terminal_output / stop_terminal one feature instead
// of three spawns. Process state, inline plane: the worker plane builds
// tools per invoke and shares nothing, so the registry must live here.
//
// Posture mirrors bash-tool (src/extensions/bash-tool/index.ts): explicit
// bash, owned process group, scrubbed env, bounded output. The differences
// are the point of the feature: no timeout (stop_terminal and SESSION_END
// are the only reapers), a rolling ring buffer instead of cap-and-stop, and
// a settle-once exit that fires the wake notice exactly once.

import { spawn, type ChildProcess } from "node:child_process";
import { OWN_PROCESS_GROUP, killProcessGroup } from "@utils/process-group.ts";
import { formatError } from "@core/error.ts";

/** Per-terminal output ring cap (chars). Rolling: the OLDEST content is
 *  dropped and counted, so a chatty watcher keeps its recent output instead
 *  of blinding after the first burst (bash's cap-and-stop is the synchronous
 *  tool's shape). Known ceiling (same as bash): a single line longer than
 *  the cap is kept whole. */
export const MAX_RING_BUFFER_CHARS = 262_144;

/** Per-session terminal cap: live AND exited-unreclaimed records. A session
 *  that needs more has a leak, not a use case. */
export const MAX_TERMINALS_PER_SESSION = 16;

/** Grace between SIGTERM and SIGKILL -- bash-tool's KILL_GRACE_MS value. */
export const KILL_GRACE_MS = 2000;

/** Default tail lines for terminal_output; clamp ceiling is the house
 *  display cap (INTERNAL_MAX_OUTPUT_LINES lives in tool-utils; re-declared
 *  here as a plain constant to keep this module free of tool-layer imports
 *  beyond error/format). */
export const TAIL_LINES_DEFAULT = 200;
export const MAX_TAIL_LINES = 600;

/** Lines of output tail the wake notice carries (bounded: the notice rides
 *  the model's context). */
const WAKE_TAIL_LINES = 40;

export interface TerminalExitInfo {
  shellId: string;
  sessionId: string;
  /** First line of the command, <=60 chars (bash's display posture). */
  commandLine: string;
  exitCode: number | null;
  durationMs: number;
  /** Last <=WAKE_TAIL_LINES lines of the ring buffer. */
  tail: string;
}

export interface TerminalRecord {
  shellId: string;
  sessionId: string;
  proc: ChildProcess;
  command: string;
  startedAt: number;
  /** Rolling output ring (stdout+stderr interleaved by arrival order;
   *  stream boundaries are not preserved -- pipe capture only, no pty). */
  ring: string;
  /** Chars dropped from the head of the ring by MAX_RING_BUFFER_CHARS. */
  droppedChars: number;
  /** Settle-once: true after the first exit settlement (wake fired or
   *  suppressed). Guards the close/error path against double delivery. */
  settled: boolean;
  /** True once stop_terminal (or SESSION_END) initiated the kill: the exit
   *  notice is suppressed because the caller already has the outcome. */
  stopInitiated: boolean;
  /** SESSION_END set: the session's bus is going away; never deliver. */
  wakeSuppressed: boolean;
  exitCode: number | null;
  durationMs: number;
  /** Resolves on the close event (or error); stop_terminal awaits it
   *  bounded, the ladder timers outlive it (a group that traps TERM still
   *  dies -- bash's finish() doctrine). */
  closed: Promise<{ exitCode: number | null }>;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export interface TerminalStartOptions {
  sessionId: string;
  command: string;
  cwd: string | undefined;
  env: Record<string, string>;
  /** Invoked EXACTLY ONCE per terminal, on exit, unless the wake was
   *  suppressed (stop-initiated exit, session end). The caller owns
   *  delivery (the TaskManager completion path); the registry owns timing. */
  onExit: (info: TerminalExitInfo) => void;
}

export class TerminalRegistry {
  #records = new Map<string, TerminalRecord>();
  #nextId = 0;

  get size(): number {
    return this.#records.size;
  }

  /** Live (unsettled) records for a session -- for error hints. */
  liveIds(sessionId: string): string[] {
    return [...this.#records.values()]
      .filter((r) => r.sessionId === sessionId && !r.settled)
      .map((r) => r.shellId);
  }

  countFor(sessionId: string): number {
    let n = 0;
    for (const r of this.#records.values()) if (r.sessionId === sessionId) n++;
    return n;
  }

  get(shellId: string): TerminalRecord | undefined {
    return this.#records.get(shellId);
  }

  start(opts: TerminalStartOptions): TerminalRecord {
    if (this.countFor(opts.sessionId) >= MAX_TERMINALS_PER_SESSION) {
      throw new Error(
        `Terminal cap reached: session ${opts.sessionId} already holds ${MAX_TERMINALS_PER_SESSION} terminals (live or exited-unreclaimed). Stop or wait out ones you no longer need.`,
      );
    }
    const shellId = `term-${++this.#nextId}`;
    const proc = spawn(opts.command, [], {
      shell: "bash",
      cwd: opts.cwd,
      ...OWN_PROCESS_GROUP,
      // ignore keeps stdin-reading commands from hanging; no interactive
      // stdin is in scope.
      stdio: ["ignore", "pipe", "pipe"],
      env: opts.env,
    });

    const record: TerminalRecord = {
      shellId,
      sessionId: opts.sessionId,
      proc,
      command: opts.command,
      startedAt: Date.now(),
      ring: "",
      droppedChars: 0,
      settled: false,
      stopInitiated: false,
      wakeSuppressed: false,
      exitCode: null,
      durationMs: 0,
      closed: new Promise(() => {}), // replaced below by the real settle
      killTimer: null,
    };

    // Stateful decoders per stream: a multibyte sequence split across chunks
    // must not decode to U+FFFD (bash-tool's pattern).
    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();
    let closedResolve: (v: { exitCode: number | null }) => void = () => {};
    record.closed = new Promise((resolve) => {
      closedResolve = resolve;
    });

    const append = (text: string): void => {
      if (record.settled) return;
      record.ring += text;
      if (record.ring.length > MAX_RING_BUFFER_CHARS) {
        const drop = record.ring.length - MAX_RING_BUFFER_CHARS;
        record.ring = record.ring.slice(drop);
        record.droppedChars += drop;
      }
    };
    proc.stdout?.on("data", (chunk: Buffer) =>
      append(stdoutDecoder.decode(chunk, { stream: true })),
    );
    proc.stderr?.on("data", (chunk: Buffer) =>
      append(stderrDecoder.decode(chunk, { stream: true })),
    );

    // Settle-once: the close and error paths funnel through here; the wake
    // fires exactly once unless suppressed. The KILL timer is NOT cleared on
    // settle: a group that traps TERM must still die (bash's doctrine).
    const settle = (exitCode: number | null): void => {
      if (record.settled) return;
      record.settled = true;
      record.exitCode = exitCode;
      record.durationMs = Date.now() - record.startedAt;
      // Flush decoder-held trailing sequences into the ring before reading.
      append(stdoutDecoder.decode());
      append(stderrDecoder.decode());
      closedResolve({ exitCode });
      if (record.wakeSuppressed || record.stopInitiated) return;
      try {
        opts.onExit({
          shellId: record.shellId,
          sessionId: record.sessionId,
          commandLine: firstLine(record.command),
          exitCode,
          durationMs: record.durationMs,
          tail: tailLines(record.ring, WAKE_TAIL_LINES),
        });
      } catch (e: unknown) {
        // A wake that fails to deliver must not take the settle down with
        // it: the record is settled and pollable regardless.
        formatError(e);
      }
    };

    proc.on("close", (code: number | null) => settle(code));
    proc.on("error", (err: Error) => {
      // Spawn-time failure: surface as an exit with the message in the ring
      // so terminal_output explains it, and the wake reports it as failed.
      append(`spawn error: ${err.message}`);
      settle(null);
    });

    this.#records.set(shellId, record);
    return record;
  }

  /** Last `n` lines of the ring, newest kept; a head marker when cut. */
  outputTail(record: TerminalRecord, lines: number): { text: string; cut: boolean } {
    const text = record.ring;
    if (!text) return { text: "", cut: false };
    const all = text.split("\n");
    if (all.length <= lines) return { text, cut: record.droppedChars > 0 };
    const kept = all.slice(all.length - lines).join("\n");
    return {
      text: `[... ${all.length - lines} more lines]\n${kept}`,
      cut: true,
    };
  }

  /** The kill ladder: TERM to the group, KILL after the grace period. The
   *  KILL timer is armed, never pre-cleared; a dead group makes it a no-op.
   *  Returns once TERM has been signalled (callers await `closed`
   *  separately when they need the outcome). */
  sendKillLadder(record: TerminalRecord): void {
    record.stopInitiated = true;
    killProcessGroup(record.proc, "SIGTERM");
    if (record.killTimer) clearTimeout(record.killTimer);
    record.killTimer = setTimeout(() => {
      killProcessGroup(record.proc, "SIGKILL");
    }, KILL_GRACE_MS);
  }

  /** SESSION_END: suppress wakes (the bus is going away), fire the ladder
   *  without awaiting it (teardown must not block on a grace period), and
   *  drop the session's records wholesale (the loop-detect reclaim shape). */
  endSession(sessionId: string): void {
    for (const [id, record] of this.#records) {
      if (record.sessionId !== sessionId) continue;
      record.wakeSuppressed = true;
      if (!record.settled) this.sendKillLadder(record);
      this.#records.delete(id);
    }
  }
}

function firstLine(command: string): string {
  const line = command.trim().split("\n")[0] ?? "";
  return line.length > 60 ? line.slice(0, 60) + "…" : line;
}

function tailLines(text: string, n: number): string {
  if (!text) return "";
  const lines = text.split("\n");
  return lines.length <= n ? text : lines.slice(lines.length - n).join("\n");
}