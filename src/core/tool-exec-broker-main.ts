// The tool exec plane's broker CHILD program: spawned by the supervisor as
// `bun <this file> --idle-reap-ms=<n>`. It holds no conversation state, no
// credentials, no user-data access -- tool code lives only in pool entries
// (`RUNNER_ENTRY` in `tool-exec-layout.ts`). Pool entries are keyed
// (sessionId, class); an entry is either the supervisor's fence argv
// (`bwrap <plan> -- bun <runner>` on Linux, `sandbox-exec -p <profile>
// /usr/bin/env ... bun <runner>` on macOS; prepended verbatim at
// spawnEntry()) or a plain
// `bun <runner>`, because isolation is argv: the child adds no policy here,
// and the runner can never tell fenced from unfenced -- same code, degraded
// path included.
//
// The client half (the `ToolExecBroker` stub the host imports, fence
// planning, respawn accounting) lives in `tool-exec-broker.ts`; this module
// never imports it, and nothing in the supervisor process calls into it --
// the only callers here are the child-half unit tests, through the seams
// exported at the bottom.

import { spawn, type ChildProcess } from "node:child_process";
import { logger } from "@utils/logger.ts";
import { formatError } from "./error.ts";
import { idleReapMsOrDefault, PROJECT_ROOT, RUNNER_ENTRY } from "./tool-exec-layout.ts";
import {
  encodeFrame,
  coerceLogFrameLevel,
  LineDecoder,
  type OutboundFrame,
  type InboundFrame,
  type InvokeFrame,
  type ExecClass,
  type WireFence,
  type WireToolDescriptor,
} from "./tool-exec-protocol.ts";

interface PoolEntry {
  proc: ChildProcess;
  pending: Set<string>;
  dead: boolean;
  /** Idle-reap timer; null while the entry is serving a call. */
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Identity of the fence plan this entry was spawned under ("" = plain spawn). */
  fenceId: string;
  /** Deferred hard-kill timer armed by dropEntry (the runner should drain on its own). */
  killTimer: ReturnType<typeof setTimeout> | null;
  /** Set once this entry's process death has been reported (noteEntryGone fires from both exit and error). */
  goneSent?: boolean;
}

/** One `release` frame's watched set: the entries THAT frame dropped. */
interface ReleaseWatch {
  seq: number;
  entries: Set<PoolEntry>;
}

/** Broker-child state: the pool plus the knobs handed down as argv. */
interface BrokerState {
  pool: Map<string, PoolEntry>;
  idleReapMs: number;
  /**
   * The supervisor's register frame, stored verbatim (this child validates
   * nothing -- the runner does). Replayed as the FIRST frame to every
   * runner this child spawns, so no invoke can outrun a runner's tool map.
   */
  descriptors: WireToolDescriptor[];
  /**
   * Sessions with `release` frames awaiting confirmation, FIFO per session:
   * each frame appends the entries it dropped, and acks drain from the head
   * ONLY -- an ack for seq N therefore proves every entry dropped at seq
   * <= N is process-dead. A frame with nothing to drop still queues (an
   * empty bucket cannot jump ahead of a still-draining older bucket: an
   * early ack would license the supervisor to rm a dir the older bucket's
   * runner has bound).
   */
  pendingRelease: Map<string, ReleaseWatch[]>;
}

function poolKey(session: string, cls: string): string {
  return `${session} ${cls}`;
}

function writeSupervisor(frame: unknown): void {
  process.stdout.write(encodeFrame(frame) + "\n");
}

/**
 * The supervisor hands the child its knobs on argv -- the same reason the
 * fence is argv: the configured path and the default path stay one code path.
 * Unknown flags are ignored, so a newer supervisor cannot break an older
 * broker child.
 */
function parseBrokerArgs(argv: string[]): { idleReapMs: number } {
  let idleReapMs: number | undefined;
  for (const arg of argv) {
    const m = /^--idle-reap-ms=(\d+)$/.exec(arg);
    if (m) idleReapMs = Number(m[1]);
  }
  // The supervisor always emits the flag; a missing one (older supervisor,
  // hand-spawned child) takes the layout module's shared default rather than
  // dying before the "ready" frame -- same leniency as ignoring unknown flags.
  return { idleReapMs: idleReapMsOrDefault(idleReapMs) };
}

function runBroker(): void {
  const state: BrokerState = {
    pool: new Map(),
    descriptors: [],
    pendingRelease: new Map(),
    ...parseBrokerArgs(process.argv.slice(2)),
  };
  writeSupervisor({ op: "ready" });

  const decoder = new LineDecoder();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    let lines: string[];
    try {
      lines = decoder.push(chunk);
    } catch (e) {
      // The supervisor's frame stream is unresyncable past an overflow and a
      // broker that cannot hear orders is worse than a dead one: EOF the pool
      // (runners drain, same as the "end" path) and exit non-zero. The
      // supervisor counts that as broker death on its existing respawn path.
      writeSupervisor({
        op: "log",
        level: "error",
        msg: `frame overflow from supervisor: ${formatError(e)}; broker exiting`,
      });
      endRunnerPipes(state);
      process.exit(1);
    }
    for (const line of lines) handleFrame(line, state);
  });
  process.stdin.on("end", () => {
    // Supervisor gone: EOF every runner and exit. The runners cancel their
    // in-flight work and kill their process groups on that EOF, then leave;
    // hard-killing them here would orphan a detached bash group instead of
    // reaping it. (A runner wedged past its own drain outlives us only on the
    // unfenced path: fenced entries go down with their jail either way --
    // --die-with-parent takes the runner, and --unshare-pid takes setsid'd
    // grandchildren down with the namespace.)
    endRunnerPipes(state);
    process.exit(0);
  });
}

/** End every runner's stdin: EOF is the drain signal (see the "end" handler). */
function endRunnerPipes(state: BrokerState): void {
  for (const entry of state.pool.values()) {
    try {
      entry.proc.stdin?.end();
    } catch {
      // already gone
    }
  }
}

function handleFrame(line: string, state: BrokerState): void {
  let frame: OutboundFrame;
  try {
    frame = JSON.parse(line) as OutboundFrame;
  } catch {
    writeSupervisor({
      op: "log",
      level: "error",
      msg: `malformed frame from supervisor dropped: ${line.slice(0, 200)}`,
    });
    return;
  }
  switch (frame.op) {
    case "invoke":
      routeInvoke(frame, state);
      return;
    case "cancel":
      routeCancel(frame.id, state);
      return;
    case "warm":
      ensureEntry(poolKey(frame.session, frame.class), state, undefined, frame.fence);
      return;
    case "reap":
      reapEntries(frame.session, frame.class, state);
      return;
    case "release":
      releaseSession(frame.session, frame.seq, state);
      return;
    case "register":
      // The supervisor's first frame, so this lands before the first
      // warm/invoke; a malformed payload degrades to "no tools", never a
      // guess.
      state.descriptors = Array.isArray(frame.tools) ? frame.tools : [];
      return;
  }
}

function routeInvoke(frame: InvokeFrame, state: BrokerState): void {
  const key = poolKey(frame.session, frame.class ?? "rw");
  const entry = ensureEntry(key, state, frame.id, frame.fence);
  if (!entry) return; // ensureEntry already answered the caller
  entry.pending.add(frame.id);
  clearIdle(entry);
  // The fence is broker-side plumbing: the runner never sees its own jail plan.
  const { fence: _fence, ...runnerFrame } = frame;
  entry.proc.stdin!.write(encodeFrame(runnerFrame) + "\n", (err) => {
    if (!err) return;
    entry!.pending.delete(frame.id);
    writeSupervisor({
      id: frame.id,
      ok: false,
      error: { message: `[tool-exec] runner write failed: ${err.message}`, expected: false },
    });
  });
}

/**
 * The pool's single spawn path: invoke and warm share it, which is what makes
 * warm a real pre-spawn instead of a second copy of the logic. On spawn
 * failure, `failId` answers the waiting caller (a warm frame has no id, so it
 * only logs). A live entry whose fence id differs from the frame's is
 * replaced: isolation is argv, so changing the plan means a new process (a
 * fence-less warm followed by a fenced invoke lands here).
 */
function ensureEntry(
  key: string,
  state: BrokerState,
  failId?: string,
  fence?: WireFence,
): PoolEntry | null {
  const wantFenceId = fence?.id ?? "";
  const existing = state.pool.get(key);
  if (existing && !existing.dead) {
    if (existing.fenceId === wantFenceId) {
      armIdle(existing, key, state);
      return existing;
    }
    // Deliberate policy swap, not a crash: pending calls get the
    // executor-replaced shape so the model-facing error says what happened.
    dropEntry(existing, key, state, "executor-replaced");
  }
  let entry: PoolEntry;
  try {
    entry = spawnEntry(key, state, fence);
  } catch (e) {
    const message = `[tool-exec] executor spawn failed: ${formatError(e)}`;
    if (failId !== undefined) {
      writeSupervisor({ id: failId, ok: false, error: { message, expected: false } });
    } else {
      writeSupervisor({ op: "log", level: "error", msg: message });
    }
    return null;
  }
  state.pool.set(key, entry);
  armIdle(entry, key, state);
  return entry;
}

/** Route a cancel to the entry holding the id. */
function routeCancel(id: string, state: BrokerState): void {
  for (const entry of state.pool.values()) {
    if (entry.dead || !entry.pending.has(id)) continue;
    try {
      entry.proc.stdin?.write(encodeFrame({ id, op: "cancel" }) + "\n");
    } catch (e) {
      writeSupervisor({
        op: "log",
        level: "warn",
        msg: `cancel frame write failed for ${id}: ${formatError(e)}`,
      });
    }
    return;
  }
  // Nothing holds it: the call already answered (its reply is in flight) or
  // was cancelled twice. There is nothing to interrupt, and the supervisor
  // never waits for either outcome.
}

/** Drop the entries matching (session?, class?): idle teardown, session delete. */
function reapEntries(
  session: string | undefined,
  cls: ExecClass | undefined,
  state: BrokerState,
): void {
  for (const [key, entry] of [...state.pool]) {
    const entryClass = key.slice(key.lastIndexOf(" ") + 1);
    const entrySession = key.slice(0, key.lastIndexOf(" "));
    if (session !== undefined && entrySession !== session) continue;
    if (cls !== undefined && entryClass !== cls) continue;
    writeSupervisor({ op: "log", level: "debug", msg: `reaping ${key}` });
    dropEntry(entry, key, state);
  }
}

/**
 * The `release` frame: session end. Drop the session's entries exactly like
 * a session reap, append them (plus an empty bucket when nothing matched) to
 * the session's FIFO watch queue, and drain acks from the head: `released`
 * for seq N answers ONLY when every entry dropped at seq <= N is PROCESS-dead
 * (noteEntryGone) -- a draining runner may still have the supervisor's
 * scratch dir bound. A re-fired SESSION_END inside an earlier frame's drain
 * window therefore cannot smuggle an early ack through its empty doomed set.
 * Entries spawned after a release frame are not watched: the supervisor's
 * plan() disarms the pending release the moment the session comes back to
 * life, so a resumed session's fresh entry (and its scratch dir) are never
 * in the ack's blast radius.
 */
function releaseSession(session: string, seq: number, state: BrokerState): void {
  const watch: ReleaseWatch = { seq, entries: new Set() };
  for (const [key, entry] of [...state.pool]) {
    if (key.slice(0, key.lastIndexOf(" ")) !== session) continue;
    watch.entries.add(entry);
    dropEntry(entry, key, state);
  }
  const queue = state.pendingRelease.get(session);
  if (queue) queue.push(watch);
  else state.pendingRelease.set(session, [watch]);
  drainReleases(session, state);
}

/** Pop and answer every head bucket with no live watches left (FIFO). */
function drainReleases(session: string, state: BrokerState): void {
  const queue = state.pendingRelease.get(session);
  if (!queue) return;
  while (queue.length > 0 && queue[0]!.entries.size === 0) {
    const { seq } = queue.shift()!;
    writeSupervisor({ op: "released", session, seq });
  }
  if (queue.length === 0) state.pendingRelease.delete(session);
}

/**
 * A runner PROCESS death (exit or error handler): drop the entry from every
 * watch bucket of its session, then drain. Fires from both handlers (a spawn
 * ENOENT errors without ever exiting); the flag keeps it exactly-once per
 * entry.
 */
function noteEntryGone(key: string, entry: PoolEntry, state: BrokerState): void {
  if (entry.goneSent) return;
  entry.goneSent = true;
  const session = key.slice(0, key.lastIndexOf(" "));
  const queue = state.pendingRelease.get(session);
  if (queue) for (const watch of queue) watch.entries.delete(entry);
  drainReleases(session, state);
}

function clearIdle(entry: PoolEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function armIdle(entry: PoolEntry, key: string, state: BrokerState): void {
  clearIdle(entry);
  if (state.idleReapMs <= 0) return; // 0 disables the reaper
  if (entry.pending.size > 0) return; // a busy entry is not idle, whatever the clock says
  // unref so the reaper is never the reason a broker outlives its stdin.
  entry.idleTimer = setTimeout(() => dropEntry(entry, key, state), state.idleReapMs);
  entry.idleTimer.unref?.();
}

function spawnEntry(key: string, state: BrokerState, fence?: WireFence): PoolEntry {
  // Isolation is argv: a fence is a complete spawn command computed
  // supervisor-side (`bwrap <plan> -- bun <runner>`, or the seatbelt
  // equivalent on macOS). Without one it is the
  // plain `bun <runner>`. The child adds no policy here, and the runner can
  // never tell fenced from unfenced -- same code, degraded path included.
  const [fenceCmd, ...fenceArgs] = fence?.prefix ?? [];
  const useFence = fence !== undefined && fenceCmd !== undefined;
  const proc = useFence
    ? spawn(fenceCmd, fenceArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: PROJECT_ROOT,
      })
    : spawn(process.execPath, [RUNNER_ENTRY], {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: PROJECT_ROOT,
      });
  const entry: PoolEntry = {
    proc,
    pending: new Set<string>(),
    dead: false,
    idleTimer: null,
    fenceId: useFence ? fence.id : "",
    killTimer: null,
  };
  // Same reasoning as the broker child: pipe errors must not become unhandled
  // 'error' events in the broker.
  proc.stdin?.on("error", () => {});
  proc.stdout?.on("error", () => {});
  proc.stderr?.on("error", () => {});
  // Register first, on EVERY spawn (invoke and warm share this one path):
  // pipe frames arrive in write order, so no invoke is handled before the
  // descriptors land. A stillborn pipe dies with the entry through the
  // error/exit handlers below.
  try {
    proc.stdin?.write(encodeFrame({ op: "register", tools: state.descriptors }) + "\n");
  } catch {
    // the entry's error/exit handlers answer whatever was asked of it
  }

  const out = new LineDecoder();
  proc.stdout!.setEncoding("utf8");
  proc.stdout!.on("data", (chunk: string) => {
    let lines: string[];
    try {
      lines = out.push(chunk);
    } catch (e) {
      // Runner frame overflow: the stdout stream is untrustworthy from here
      // on, so treat it exactly like any other runner death -- failEntry ->
      // dropEntry answers every pending call with the executor-died shape and
      // ends the runner's stdin (with the hard-kill fallback). The guard
      // against a repeated throw once the entry is already dead keeps the
      // log honest (no duplicate warn per chunk).
      if (!entry.dead) {
        failEntry(entry, key, state, `frame overflow from runner: ${formatError(e)}`);
      }
      return;
    }
    for (const line of lines) relayRunnerLine(key, entry, line, state);
  });
  // stderr is a log channel, not a frame stream: a runaway line only loses
  // itself. Drop it, tell the supervisor once, and resume at the next chunk
  // with a fresh decoder (newline-delimited logs are line-independent).
  let err = new LineDecoder();
  proc.stderr!.setEncoding("utf8");
  proc.stderr!.on("data", (chunk: string) => {
    try {
      for (const line of err.push(chunk)) {
        writeSupervisor({ op: "log", level: "warn", msg: `runner[${key}]: ${line}` });
      }
    } catch (e) {
      writeSupervisor({
        op: "log",
        level: "warn",
        msg: `runner[${key}] stderr frame overflow dropped: ${formatError(e)}`,
      });
      err = new LineDecoder();
    }
  });
  proc.on("error", (e: Error) => {
    // A spawn error (ENOENT, EACCES) never follows with an exit event, so
    // the release watch is closed here too.
    failEntry(entry, key, state, `executor spawn failed: ${formatError(e)}`);
    noteEntryGone(key, entry, state);
  });
  proc.on("exit", (code) => {
    // entry.dead is set by dropEntry BEFORE the graceful EOF drain, so a code-0 exit after
    // that is the reap's own consequence, not a crash, demote it to debug
    const reaped = entry.dead && code === 0;
    failEntry(
      entry,
      key,
      state,
      reaped ? "executor reaped" : `executor exited (code ${code ?? "signal"})`,
      reaped ? "debug" : "warn",
    );
    noteEntryGone(key, entry, state);
  });
  return entry;
}

/**
 * Forward a runner reply verbatim -- after checking the id belongs to this
 * entry. Call ids are supervisor-scoped (one uuid space across all
 * sessions), so entry-level ownership is the only thing standing between a
 * hostile runner and another session's pending call.
 */
function relayRunnerLine(
  key: string,
  entry: PoolEntry,
  line: string,
  state: BrokerState,
): void {
  let frame: InboundFrame;
  try {
    frame = JSON.parse(line) as InboundFrame;
  } catch {
    writeSupervisor({
      op: "log",
      level: "error",
      msg: `runner[${key}] malformed frame dropped: ${line.slice(0, 200)}`,
    });
    return;
  }
  if ("ok" in frame) {
    // Ownership gate: relay only replies for calls THIS entry holds pending.
    // The supervisor's pending map is global across sessions, so a buggy or
    // compromised runner (the defined adversary: model-authored code) that
    // guesses another entry's call id must not forge that session's tool
    // result through this channel. Late post-cancel replies still relay:
    // routeCancel deliberately leaves the id pending until the reply lands.
    if (!entry.pending.has(frame.id)) {
      logger.warn(`[tool-exec] runner[${key}] reply for unowned id ${frame.id} dropped`);
      return;
    }
    entry.pending.delete(frame.id);
    // The idle clock restarts here (armIdle ignores a still-busy entry).
    armIdle(entry, key, state);
    process.stdout.write(line + "\n");
    return;
  }
  if (frame.op === "log") {
    // The runner is the declared adversary: its level is model-authored text
    // and must never index the logger directly. Off-set levels degrade to
    // warn here, at the relay, so the supervisor never sees a hostile one.
    writeSupervisor({
      op: "log",
      level: coerceLogFrameLevel(frame.level),
      msg: `runner[${key}]: ${frame.msg}`,
    });
  }
}

/** A runner died with its own explanation: log it and drop the entry. */
function failEntry(
  entry: PoolEntry,
  key: string,
  state: BrokerState,
  message: string,
  level: "debug" | "warn" = "warn",
): void {
  writeSupervisor({ op: "log", level, msg: `runner[${key}]: ${message}` });
  dropEntry(entry, key, state);
}

/**
 * Remove an entry and end its process. Anything pending gets the
 * executor-died shape (crash) or the executor-replaced shape (a deliberate
 * fence-plan swap) -- for a reap that raced a live call, death and replacement
 * answer alike, since the supervisor's answer is the same either way: the
 * entry you were talking to is gone. Re-filling is lazy: the next call on this
 * key spawns a fresh entry.
 *
 * EOF first, hard kill only as fallback (increment-3 review): the runner
 * cancels its in-flight calls on stdin EOF and kills bash's whole process
 * group, and that SIGKILL escalation needs ~2s of the runner staying alive
 * to land. Killing the runner outright as the first strike would orphan a
 * detached shell -- which is precisely the leak this entry exists to prevent.
 */
function dropEntry(
  entry: PoolEntry,
  key: string,
  state: BrokerState,
  failKind: "executor-died" | "executor-replaced" = "executor-died",
): void {
  clearIdle(entry);
  if (entry.dead) return;
  entry.dead = true;
  if (state.pool.get(key) === entry) state.pool.delete(key);
  for (const id of entry.pending) {
    writeSupervisor({ id, ok: false, error: { kind: failKind, poolKey: key } });
  }
  entry.pending.clear();
  try {
    entry.proc.stdin?.end();
  } catch {
    // already gone
  }
  entry.killTimer = setTimeout(
    () => {
      try {
        entry.proc.kill();
      } catch {
        // already gone
      }
    },
    // Covers the runner's full cancel escalation plus slack; a healthy runner
    // exits long before this fires.
    3000,
  );
  entry.killTimer.unref?.();
}

// Test seams for the child half: a spawned broker child never reports coverage
// back to the test process, so tests/core/tool-exec-broker-worker.test.ts
// drives these in-process. The supervisor never calls any of them.
export {
  type PoolEntry,
  type BrokerState,
  poolKey,
  parseBrokerArgs,
  handleFrame,
  spawnEntry,
  relayRunnerLine,
  noteEntryGone,
  endRunnerPipes,
};

if (import.meta.main) {
  runBroker();
}
