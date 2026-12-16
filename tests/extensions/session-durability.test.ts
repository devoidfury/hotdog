// Session durability (part 1) -- resume protocol tests.
//
// Covers the three facts the protocol rests on:
//   1. tool_started records: fsynced pre-execution writes keyed by tool_call_id
//      that never replay as messages.
//   2. Replay classifies calls with no result: started = outcome-unknown
//      (verify before retry), not-started = safe to retry.
//   3. question_asked records: an asked call with no result is HELD open on
//      replay and reported as a pending question for the UI to re-present.
// Plus the kill -9 definition-of-done: a process SIGKILLed mid-side-effect
// leaves exactly one side effect on disk and replays as outcome-unknown.

import { describe, it, expect, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { open as openHandle } from "node:fs/promises";
import { join } from "node:path";

import {
  replayEntriesIntoContext,
  readSessionEntries,
  restoreSessionIntoAgent,
  collectDurabilityFacts,
  LOG_SOURCE,
  type LogEntry,
} from "@core/session/session-log.ts";
import {
  getSessionRow,
  reconcileSessionIndex,
  closeSessionIndex,
  openSessionIndex,
  deriveSessionState,
  syncSessionFromLog,
  SESSION_STATE,
} from "@core/session/session-index.ts";
import {
  INTERRUPTED_TOOL_RESULT,
  INTERRUPTED_OUTCOME_UNKNOWN,
  INTERRUPTED_NOT_STARTED,
} from "@core/context/repair.ts";
import { create } from "@extensions/session-log/index.ts";
import { HOOKS } from "@core/hooks.ts";
import type { Message } from "@core/context/message.ts";
import { createMockCore, TMP_PARENT, walLifecycleProbe } from "../helpers.ts";

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-durability-"));

// Host gate: bun on macOS links Apple's proprietary SQLite build whose WAL
// lifecycle breaks on macOS 26 (oven-sh/bun#45171 family). The kill -9
// crash test rides the recovery leg alone ("passing" while recovery is
// broken is the poisoned-WAL masking pattern); every describe that REOPENS
// the index across a close rides both legs.
const WAL_OK = walLifecycleProbe();
// Index REOPEN rides both legs, not just recovery: a clean close that
// leaves -wal/-shm sidecars behind poisons the next open with
// SQLITE_IOERR_VNODE (6922, stale -shm remap) even when kill -9 recovery
// itself works -- exactly the macOS 26 runner split (recovery=true,
// cleanClose=false). The kill -9 describe needs only recovery; everything
// that reopens the index across a close needs both.
const WAL_REOPEN_OK = WAL_OK.recovery && WAL_OK.cleanClose;
// tests/setup.ts stubs every console method, so warns from a test module
// print nowhere; the reporter-visible channel is the skip line itself,
// hence the reason rides the describe title (house pattern:
// exec-plan-confinement's bwrap suffix).
const SKIP_WHY_RECOVERY =
  " [SKIPPED: bun:sqlite WAL recovery broken on this host (oven-sh/bun#45171 family) -- " +
  "coverage SKIPPED not passed]";
const SKIP_WHY_REOPEN =
  " [SKIPPED: WAL sidecars survive a clean close on this host, reopen dies on the stale -shm " +
  "(SQLITE_IOERR_VNODE; oven-sh/bun#45171 family) -- coverage SKIPPED not passed]";

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  closeSessionIndex();
  try { rmSync(SESSIONS_DIR, { recursive: true, force: true }); } catch {}
});

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function cleanup(sessionId: string): void {
  try { rmSync(join(SESSIONS_DIR, `${sessionId}.jsonl`)); } catch {}
}

/** Minimal agent sink for replay. */
function recorder() {
  const log: Message[] = [];
  return {
    agent: { addMessage: (m: Message) => void log.push(m) },
    log: log as Array<{ role?: string; toolCallId?: string | null; content?: unknown }>,
  };
}

function entry(over: Partial<LogEntry>): LogEntry {
  return {
    ts: new Date().toISOString(),
    session_id: "s",
    source: LOG_SOURCE.INPUT,
    content: "",
    ...over,
  };
}

describe("tool_started records (session-log extension)", () => {
  it("writes an fsynced started record before execution, keyed by call id", async () => {
    const sessionId = uniqueId("started");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "call_1",
        toolName: "bash",
        input: '{"command":"echo hi"}',
        agent: { sessionId },
      });

      const entries = await readSessionEntries(sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.source).toBe(LOG_SOURCE.TOOL_STARTED);
      expect(entries[0]!.tool_call_id).toBe("call_1");
      expect(entries[0]!.tool_name).toBe("bash");
      expect(entries[0]!.content).toBe('{"command":"echo hi"}');
    } finally {
      cleanup(sessionId);
    }
  });

  it("skips started records without a call id", async () => {
    const sessionId = uniqueId("started-noid");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: undefined,
        toolName: "bash",
        input: "{}",
        agent: { sessionId },
      });
      expect(existsSync(join(SESSIONS_DIR, `${sessionId}.jsonl`))).toBe(false);
    } finally {
      cleanup(sessionId);
    }
  });

  it("started records never replay as messages", () => {
    const { agent, log } = recorder();
    const result = replayEntriesIntoContext(agent, [
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "c1", tool_name: "read" }),
    ]);
    expect(result.replayed).toBe(0);
    expect(log).toHaveLength(0);
  });

  it("fails closed: an unwritable barrier blocks its own call at the TOOL_CALL gate", async () => {
    // notifyHooks swallows hook errors, so a failed started-record write
    // cannot propagate -- it must flip the TOOL_CALL gate instead, or replay
    // would later read the missing record as "never ran, safe to retry".
    const sessionId = uniqueId("barrier");
    const ext = (await create(createMockCore() as never)) as never as {
      hooks: Record<string, (p: unknown) => Promise<unknown>>;
    };
    const gate = ext.hooks[HOOKS.TOOL_CALL]!;
    const preflight = (id: string) =>
      ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: id,
        toolName: "bash",
        input: "{}",
        agent: { sessionId },
      });

    try {
      // Break the sessions dir after create()'s mkdir: writes now fail.
      rmSync(SESSIONS_DIR, { recursive: true, force: true });
      await preflight("call_blocked");
      // Same call reaches the gate: the failed barrier must block it.
      const blocked = (await gate({ toolCallId: "call_blocked", toolName: "bash", agent: { sessionId } })) as
        | Record<string, unknown>
        | undefined;
      expect(blocked!.action).toBe("block");
      expect(String(blocked!.result)).toContain("unwritable");

      // Disk recovered: the next pre-flight lands, that call passes the gate.
      mkdirSync(SESSIONS_DIR, { recursive: true });
      await preflight("call_after_recovery");
      expect(await gate({ toolCallId: "call_after_recovery", toolName: "bash", agent: { sessionId } })).toBeUndefined();

      const entries = await readSessionEntries(sessionId);
      expect(entries.map((e) => e.tool_call_id)).toEqual(["call_after_recovery"]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("barrier failures are per call: another call's successful write does not open the gate", async () => {
    // The hooks (and this extension instance) are shared across webui
    // sessions. A global flag let one session's landed write reset another
    // session's failed barrier, letting an unrecorded side effect through.
    const sessionId = uniqueId("barrier-percall");
    const ext = (await create(createMockCore() as never)) as never as {
      hooks: Record<string, (p: unknown) => Promise<unknown>>;
    };
    const gate = ext.hooks[HOOKS.TOOL_CALL]!;
    const preflight = (id: string) =>
      ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: id,
        toolName: "bash",
        input: "{}",
        agent: { sessionId },
      });

    try {
      rmSync(SESSIONS_DIR, { recursive: true, force: true });
      await preflight("call_x"); // its barrier fails
      mkdirSync(SESSIONS_DIR, { recursive: true });
      await preflight("call_y"); // another call's barrier lands

      // Y's success must not rescue X: X's started record never landed, so
      // X must be refused or replay would claim "never ran, safe to retry".
      const blockedX = (await gate({ toolCallId: "call_x", toolName: "bash", agent: { sessionId } })) as
        | Record<string, unknown>
        | undefined;
      expect(blockedX!.action).toBe("block");
      expect(await gate({ toolCallId: "call_y", toolName: "bash", agent: { sessionId } })).toBeUndefined();

      const entries = await readSessionEntries(sessionId);
      expect(entries.map((e) => e.tool_call_id)).toEqual(["call_y"]);
    } finally {
      cleanup(sessionId);
    }
  });
});

describe("durability barrier keyed by (sessionId, toolCallId)", () => {
  type Ext = {
    hooks: Record<string, (p: unknown) => Promise<unknown> | unknown>;
  };
  const before = (ext: Ext, sessionId: string, toolCallId: string) =>
    ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
      toolCallId,
      toolName: "bash",
      input: "{}",
      agent: { sessionId },
    });
  const gate = (ext: Ext, sessionId: string, toolCallId: string) =>
    ext.hooks[HOOKS.TOOL_CALL]!({
      toolCallId,
      toolName: "bash",
      agent: { sessionId },
    }) as Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;

  it("A's failed write is not cleared by B's successful write for the same local call id", async () => {
    // Local providers reuse ids like call_0 across sessions: the barrier must
    // be keyed by the pair, never by the call id alone.
    const sidA = uniqueId("barrier-pair-a");
    const sidB = uniqueId("barrier-pair-b");
    try {
      const ext = (await create(createMockCore() as never)) as never as Ext;
      mkdirSync(join(SESSIONS_DIR, `${sidA}.jsonl`)); // A's append fails
      await before(ext, sidA, "call_0");
      await before(ext, sidB, "call_0"); // B's record lands for the same id

      const blockedA = await gate(ext, sidA, "call_0");
      expect(blockedA!.action).toBe("block");
      expect(String(blockedA!.result)).toContain("unwritable");
      expect(await gate(ext, sidB, "call_0")).toBeUndefined();
    } finally {
      for (const sid of [sidA, sidB]) {
        try { rmSync(join(SESSIONS_DIR, `${sid}.jsonl`), { recursive: true, force: true }); } catch {}
      }
    }
  });

  it("a failure in A does not block an innocent B call with the same id (reverse order)", async () => {
    const sidA = uniqueId("barrier-pair-rev-a");
    const sidB = uniqueId("barrier-pair-rev-b");
    try {
      const ext = (await create(createMockCore() as never)) as never as Ext;
      mkdirSync(join(SESSIONS_DIR, `${sidA}.jsonl`));
      await before(ext, sidA, "call_0");
      // B never even had a barrier event yet: A's failure must not match B.
      expect(await gate(ext, sidB, "call_0")).toBeUndefined();
      // B's own write then lands too and stays unaffected.
      await before(ext, sidB, "call_0");
      expect(await gate(ext, sidB, "call_0")).toBeUndefined();
      const blockedA = await gate(ext, sidA, "call_0");
      expect(blockedA!.action).toBe("block");
    } finally {
      for (const sid of [sidA, sidB]) {
        try { rmSync(join(SESSIONS_DIR, `${sid}.jsonl`), { recursive: true, force: true }); } catch {}
      }
    }
  });

  it("SESSION_END reclaims only that session's barrier entries, even for a shared call id", async () => {
    const sidA = uniqueId("barrier-pair-end-a");
    const sidB = uniqueId("barrier-pair-end-b");
    try {
      const ext = (await create(createMockCore() as never)) as never as Ext;
      mkdirSync(join(SESSIONS_DIR, `${sidA}.jsonl`));
      mkdirSync(join(SESSIONS_DIR, `${sidB}.jsonl`));
      await before(ext, sidA, "call_0");
      await before(ext, sidB, "call_0");
      (ext.hooks[HOOKS.SESSION_END] as (p: unknown) => void)({ sessionId: sidA });

      // A's failure is gone; B's own failure for the same id survives cleanup.
      expect(await gate(ext, sidA, "call_0")).toBeUndefined();
      const blockedB = await gate(ext, sidB, "call_0");
      expect(blockedB!.action).toBe("block");
    } finally {
      for (const sid of [sidA, sidB]) {
        try { rmSync(join(SESSIONS_DIR, `${sid}.jsonl`), { recursive: true, force: true }); } catch {}
      }
    }
  });
});

describe("replay classification of unanswered tool calls", () => {
  const toolCalls = [
    { id: "c_started", type: "function" as const, function: { name: "bash", arguments: "{}" } },
    { id: "c_never", type: "function" as const, function: { name: "bash", arguments: "{}" } },
  ];

  it("started-without-result synthesizes the outcome-unknown wording", () => {
    const { agent, log } = recorder();
    replayEntriesIntoContext(agent, [
      entry({ source: LOG_SOURCE.LLM, content: "running", tool_calls: toolCalls }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "c_started", tool_name: "bash" }),
    ]);
    expect(log).toHaveLength(3); // assistant + 2 synthesized
    const synthesized = log.filter((m) => m.role === "tool");
    expect(synthesized).toHaveLength(2);
    expect(synthesized.find((m) => m.toolCallId === "c_started")!.content).toBe(
      INTERRUPTED_OUTCOME_UNKNOWN,
    );
    expect(synthesized.find((m) => m.toolCallId === "c_never")!.content).toBe(
      INTERRUPTED_NOT_STARTED,
    );
    // Neither is the old generic string.
    for (const m of synthesized) expect(m.content).not.toBe(INTERRUPTED_TOOL_RESULT);
  });

  it("a landed result outranks the started record", () => {
    const { agent, log } = recorder();
    replayEntriesIntoContext(agent, [
      entry({ source: LOG_SOURCE.LLM, content: "running", tool_calls: toolCalls }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "c_started" }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, tool_call_id: "c_started", content: "done" }),
    ]);
    const results = log.filter((m) => m.role === "tool");
    expect(results).toHaveLength(2);
    expect(results.find((m) => m.toolCallId === "c_started")!.content).toBe("done");
    expect(results.find((m) => m.toolCallId === "c_never")!.content).toBe(INTERRUPTED_NOT_STARTED);
  });

  it("a log with NO started records (pre-protocol) makes no retry claim", () => {
    // Absence of a started record only means "never dispatched" when the log
    // actually uses the records. A log from before the protocol gets the
    // generic interrupted wording: no "safe to retry" claim on bare absence.
    const { agent, log } = recorder();
    replayEntriesIntoContext(agent, [
      entry({ source: LOG_SOURCE.LLM, content: "running", tool_calls: toolCalls }),
    ]);
    const synthesized = log.find((m) => m.role === "tool");
    expect(synthesized!.content).toBe(INTERRUPTED_TOOL_RESULT);
  });
});

describe("question_asked records and pending questions", () => {
  it("question events write a durable asked record keyed by call id", async () => {
    const sessionId = uniqueId("asked");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: {
          toolCallId: "call_q",
          questions: [{ key: "color", prompt: "Favorite color?" }],
        },
        agent: { sessionId },
      });
      // Events without a call id (legacy shape) or without questions are ignored.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: { questions: [{ key: "x", prompt: "?" }] },
        agent: { sessionId },
      });

      const entries = await readSessionEntries(sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.source).toBe(LOG_SOURCE.QUESTION_ASKED);
      expect(entries[0]!.tool_call_id).toBe("call_q");
      expect(entries[0]!.content).toEqual([{ key: "color", prompt: "Favorite color?" }]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("asked-without-result is held open and reported as pending", () => {
    const { agent, log } = recorder();
    const questions = [{ key: "mode", prompt: "Which mode?", options: ["a", "b"] }];
    const result = replayEntriesIntoContext(agent, [
      entry({
        source: LOG_SOURCE.LLM,
        content: "let me ask",
        tool_calls: [
          { id: "call_q", type: "function", function: { name: "question", arguments: "{}" } },
        ],
      }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "call_q", tool_name: "question" }),
      entry({ source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: "call_q", content: questions }),
    ]);

    // The call is NOT synthesized -- it stays pending for re-presentation.
    expect(result.replayed).toBe(1);
    expect(log).toHaveLength(1);
    expect(log[0]!.role).toBe("assistant");
    expect(result.pendingQuestions).toEqual([{ toolCallId: "call_q", questions }]);
  });

  it("answered questions replay normally with no pending", () => {
    const { agent, log } = recorder();
    const result = replayEntriesIntoContext(agent, [
      entry({
        source: LOG_SOURCE.LLM,
        content: "let me ask",
        tool_calls: [
          { id: "call_q", type: "function", function: { name: "question", arguments: "{}" } },
        ],
      }),
      entry({ source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: "call_q", content: [] }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, tool_call_id: "call_q", content: '{"mode":"a"}' }),
    ]);
    expect(result.pendingQuestions).toHaveLength(0);
    expect(log.some((m) => m.role === "tool" && m.content === '{"mode":"a"}')).toBe(true);
  });

  it("asked-after-a-result (answer landed pre-crash) stays answered", () => {
    // Ordering must not matter: answered is answered.
    const { agent } = recorder();
    const result = replayEntriesIntoContext(agent, [
      entry({
        source: LOG_SOURCE.LLM,
        content: "asked",
        tool_calls: [
          { id: "call_q", type: "function", function: { name: "question", arguments: "{}" } },
        ],
      }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, tool_call_id: "call_q", content: "answered" }),
      entry({ source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: "call_q", content: [] }),
    ]);
    expect(result.pendingQuestions).toHaveLength(0);
  });
});

describe.skipIf(!WAL_OK.recovery)(
  "kill -9 mid-side-effect (definition of done)" + (WAL_OK.recovery ? "" : SKIP_WHY_RECOVERY),
  () => {
  it("side effect lands exactly once and replays as outcome-unknown", async () => {
    const sessionId = uniqueId("crash");
    const counterPath = join(SESSIONS_DIR, `counter-${sessionId}`);
    try {
      const proc = Bun.spawn(
        ["bun", join(import.meta.dir, "../fixtures/crash-mid-tool.ts")],
        {
          env: {
            ...process.env,
            HOTDOG_SESSIONS_DIR: SESSIONS_DIR,
            CRASH_SESSION_ID: sessionId,
            COUNTER_PATH: counterPath,
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      await proc.exited;

      // Exactly one side effect; no fabricated success, torn tail tolerated.
      expect(readFileSync(counterPath, "utf-8")).toBe("1\n");

      // Both records survived kill -9: the started-record fsync also carried
      // the preceding (un-fsynced) assistant tool_calls entry across the kill.
      const entries = await readSessionEntries(sessionId);
      expect(entries.map((e) => e.source)).toEqual([
        LOG_SOURCE.LLM,
        LOG_SOURCE.TOOL_STARTED,
      ]);

      // Replay the recovered log as-is -- real bytes, no hand-built pairing:
      // the started call synthesizes outcome-unknown, never success.
      const { agent, log } = recorder();
      const result = replayEntriesIntoContext(agent, entries);
      expect(result.replayed).toBe(2); // assistant + synthesized tool result
      const synthesized = log.find((m) => m.role === "tool");
      expect(synthesized!.toolCallId).toBe("call_crash");
      expect(synthesized!.content).toBe(INTERRUPTED_OUTCOME_UNKNOWN);
    } finally {
      cleanup(sessionId);
      try { rmSync(counterPath); } catch {}
    }
  });
});

// ---------------------------------------------------------------------------
// Part 2: the disposable session index mirrors these same durability records.
// ---------------------------------------------------------------------------

function openCallIds(sessionId: string): string[] {
  return openSessionIndex()
    .query<{ tool_call_id: string }, [string]>(
      "SELECT tool_call_id FROM open_calls WHERE session_id = ? ORDER BY tool_call_id",
    )
    .all(sessionId)
    .map((r) => r.tool_call_id);
}

describe.skipIf(!WAL_REOPEN_OK)(
  "session index mirrors durability commit points" + (WAL_REOPEN_OK ? "" : SKIP_WHY_REOPEN),
  () => {
  it("started/question/result flow through the real hooks; interrupted comes only from reconcile", async () => {
    const sessionId = uniqueId("mirror");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const agent = { sessionId, profileName: "prof", model: "mod" };

      // The log attests the session's model/profile up front: with the
      // confirm-before-mirror gate, tool_started no longer stamps the live
      // agent onto the row, so a birth must find the attestation in the log.
      await ext.hooks[HOOKS.SESSION_CREATE]!({
        sessionId,
        config: { model: "mod", profileName: "prof" },
      });

      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { sessionId, role: "user", content: "go", getTextContent: () => "go" },
        agent,
      });
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "c1",
        toolName: "bash",
        input: "echo 1",
        agent,
      });

      // Live session mid tool call, row built by the missing-row sync: the
      // state reflects the log's facts (an unanswered started IS what the
      // ledger shows) and self-corrects when the result lands. The writer
      // never DECLARES a state here -- TOOL_BEFORE_EXECUTE only mirrors the
      // open call and the position.
      let row = getSessionRow(sessionId);
      expect(row?.state).toBe(SESSION_STATE.INTERRUPTED);
      expect(row?.model).toBe("mod");
      expect(row?.profile).toBe("prof");
      expect(openCallIds(sessionId)).toEqual(["c1"]);

      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: { toolCallId: "c2", questions: [{ prompt: "which?" }] },
        agent,
      });
      row = getSessionRow(sessionId);
      expect(row?.state).toBe(SESSION_STATE.AWAITING_QUESTION);

      // A plain tool result must not clear an open question...
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { sessionId, role: "tool", toolCallId: "c1", content: "1" },
        agent,
      });
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.AWAITING_QUESTION);

      // ...but answering the question does.
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { sessionId, role: "tool", toolCallId: "c2", content: "this one" },
        agent,
      });
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.IDLE);
      expect(openCallIds(sessionId)).toEqual([]);

      // Crash simulation: a started record fsynced without an index txn (the
      // writer died in between). The row is now stale; the next boot
      // reconcile re-reads the log and is the only one who may call this
      // session interrupted.
      appendFileSync(
        join(SESSIONS_DIR, `${sessionId}.jsonl`),
        JSON.stringify(
          entry({
            session_id: sessionId,
            source: LOG_SOURCE.TOOL_STARTED,
            tool_call_id: "c3",
            tool_name: "bash",
            content: "echo never",
          }),
        ) + "\n",
      );
      const stats = await reconcileSessionIndex();
      expect(stats.reindexed).toBeGreaterThanOrEqual(1);
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.INTERRUPTED);
      expect(openCallIds(sessionId)).toEqual(["c3"]);
    } finally {
      cleanup(sessionId);
    }
  });
});

describe.skipIf(!WAL_REOPEN_OK)(
  "resume_attempt record (livelock cap counter)" + (WAL_REOPEN_OK ? "" : SKIP_WHY_REOPEN),
  () => {
  it("restoreSessionIntoAgent fsyncs the record, mirrors the count, replays it silently", async () => {
    const sessionId = uniqueId("resume");
    const logPath = join(SESSIONS_DIR, `${sessionId}.jsonl`);
    try {
      writeFileSync(
        logPath,
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "u" })) + "\n",
      );

      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const log: Message[] = [];
      const agent = {
        sessionId,
        isRestoring: false,
        addMessage: (m: Message) => void log.push(m),
        hooks: {
          notifyHooks: async (name: string, payload: unknown) => {
            if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
              await ext.hooks[HOOKS.SESSION_RESUME_ATTEMPT]!(payload);
            }
          },
        },
      };

      await restoreSessionIntoAgent(agent, sessionId);
      await restoreSessionIntoAgent(agent, sessionId);

      // Two attempts recorded IN THE LOG (the system of record)...
      const entries = await readSessionEntries(sessionId);
      expect(entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT)).toHaveLength(2);

      // ...mirrored in the index (survivable: deleting the index re-derives it)...
      expect(getSessionRow(sessionId)?.resume_count).toBe(2);

      // ...and never replayed as a conversation message.
      expect(log.filter((m) => m.content === "u")).toHaveLength(2); // one per restore
      expect(log.filter((m) => (m.content ?? "") === "")).toHaveLength(0);
    } finally {
      cleanup(sessionId);
    }
  });

  it("restoreSessionIntoAgent returns the last profile from SESSION_START and PROFILE_SWITCH entries", async () => {
    const sessionId = uniqueId("resume-profile");
    const logPath = join(SESSIONS_DIR, `${sessionId}.jsonl`);
    try {
      writeFileSync(
        logPath,
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", profile: "default", model: "m1" })) + "\n" +
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "u1" })) + "\n" +
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.PROFILE_SWITCH, content: "", from_profile: "default", profile: "auditor" })) + "\n" +
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.LLM, content: "response" })) + "\n",
      );

      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const agent = {
        sessionId,
        isRestoring: false,
        addMessage: (_m: Message) => {},
        hooks: {
          notifyHooks: async (name: string, payload: unknown) => {
            if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
              await ext.hooks[HOOKS.SESSION_RESUME_ATTEMPT]!(payload);
            }
          },
        },
      };

      const result = await restoreSessionIntoAgent(agent, sessionId);
      expect(result.profile).toBe("auditor");
    } finally {
      cleanup(sessionId);
    }
  });

  it("restoreSessionIntoAgent returns null profile when log has no profile entries", async () => {
    const sessionId = uniqueId("resume-no-profile");
    const logPath = join(SESSIONS_DIR, `${sessionId}.jsonl`);
    try {
      writeFileSync(
        logPath,
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "u1" })) + "\n",
      );

      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const agent = {
        sessionId,
        isRestoring: false,
        addMessage: (_m: Message) => {},
        hooks: {
          notifyHooks: async (name: string, payload: unknown) => {
            if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
              await ext.hooks[HOOKS.SESSION_RESUME_ATTEMPT]!(payload);
            }
          },
        },
      };

      const result = await restoreSessionIntoAgent(agent, sessionId);
      expect(result.profile).toBeNull();
    } finally {
      cleanup(sessionId);
    }
  });
});

// ---------------------------------------------------------------------------
// Part 3: the livelock cap on consecutive auto-resumes.
// ---------------------------------------------------------------------------

function autoResumeEntry(): LogEntry {
  return entry({ source: LOG_SOURCE.RESUME_ATTEMPT, content: { origin: "auto" } });
}
function manualResumeEntry(): LogEntry {
  return entry({ source: LOG_SOURCE.RESUME_ATTEMPT, content: { origin: "manual" } });
}
/** Pre-cap record: no origin field (counts as manual). */
function legacyResumeEntry(): LogEntry {
  return entry({ source: LOG_SOURCE.RESUME_ATTEMPT, content: "" });
}
function progressEntry(): LogEntry {
  return entry({ source: LOG_SOURCE.LLM, content: "ok" });
}

describe("consecutive auto-resume counter", () => {
  it("counts auto resumes since the last progress entry", () => {
    expect(collectDurabilityFacts([progressEntry(), autoResumeEntry(), autoResumeEntry()]).consecutiveAutoResumes).toBe(2);
    // Manual resumes never count, and do not reset the chain.
    expect(collectDurabilityFacts([autoResumeEntry(), manualResumeEntry(), autoResumeEntry()]).consecutiveAutoResumes).toBe(2);
    // Pre-cap records (no origin) count as manual.
    expect(collectDurabilityFacts([legacyResumeEntry(), autoResumeEntry()]).consecutiveAutoResumes).toBe(1);
    // Progress resets.
    expect(collectDurabilityFacts([autoResumeEntry(), autoResumeEntry(), progressEntry(), autoResumeEntry()]).consecutiveAutoResumes).toBe(1);
    // A held question is not progress (waiting on a human is not churn).
    const q = entry({ source: LOG_SOURCE.QUESTION_ASKED, tool_call_id: "q", content: [] });
    expect(collectDurabilityFacts([autoResumeEntry(), q, autoResumeEntry()]).consecutiveAutoResumes).toBe(2);
    // resume_attempt itself is not progress.
    expect(collectDurabilityFacts([autoResumeEntry(), manualResumeEntry()]).resumeAttempts).toBe(2);
  });

  it("harness-origin input is not progress (machine nudges must not reset the cap)", () => {
    // The session-log extension logs every harness message (empty-turn
    // nudge, truncated-stop notice) under source INPUT. A crash loop that
    // nudges once per cycle must not recharge the cap forever: only real
    // user/LLM/tool activity is progress.
    const nudge = entry({ source: LOG_SOURCE.INPUT, origin: "harness", content: "nudge" });
    expect(collectDurabilityFacts([autoResumeEntry(), nudge, autoResumeEntry()]).consecutiveAutoResumes).toBe(2);
    // Real user input still resets.
    const user = entry({ source: LOG_SOURCE.INPUT, origin: "user", content: "hi" });
    expect(collectDurabilityFacts([autoResumeEntry(), user, autoResumeEntry()]).consecutiveAutoResumes).toBe(1);
    // Model responses are origin-agnostic progress (their origin is "model").
    expect(collectDurabilityFacts([autoResumeEntry(), progressEntry(), autoResumeEntry()]).consecutiveAutoResumes).toBe(1);
    // v1 entries carry no origin at all: treated as progress (pre-cap logs
    // have no auto-resume records anyway, so this cannot park a legacy log).
    const legacy = entry({ source: LOG_SOURCE.INPUT, content: "hi" });
    expect(collectDurabilityFacts([autoResumeEntry(), legacy, autoResumeEntry()]).consecutiveAutoResumes).toBe(1);
  });

  it("deriveSessionState prioritizes parked", () => {
    const base = { started: new Set<string>(), answered: new Set<string>(), asked: [] as Array<{ toolCallId: string }> };
    expect(deriveSessionState({ ...base, consecutiveAutoResumes: 5 })).toBe(SESSION_STATE.PARKED);
    expect(deriveSessionState({ ...base, consecutiveAutoResumes: 4 })).toBe(SESSION_STATE.IDLE);
    // parked outranks an open question too: it gates the next auto-resume.
    expect(deriveSessionState({ ...base, asked: [{ toolCallId: "q" }], consecutiveAutoResumes: 5 })).toBe(SESSION_STATE.PARKED);
  });
});

describe.skipIf(!WAL_REOPEN_OK)(
  "livelock cap on auto-resume (restoreSessionIntoAgent)" + (WAL_REOPEN_OK ? "" : SKIP_WHY_REOPEN),
  () => {
  /** Write a log: one input, then n auto resume attempts. */
  function writeLivelockLog(sessionId: string, autos: number): void {
    const lines = [JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "work" }))];
    for (let i = 0; i < autos; i++) {
      lines.push(JSON.stringify(autoResumeEntry()));
    }
    writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  }

  type ResumeExt = { hooks: Record<string, (p: unknown) => Promise<unknown>> };

  function resumeAgent(sessionId: string, ext: ResumeExt) {
    const log: Message[] = [];
    return {
      sessionId,
      isRestoring: false,
      addMessage: (m: Message) => void log.push(m),
      hooks: {
        notifyHooks: async (name: string, payload: unknown) => {
          if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
            await ext.hooks[HOOKS.SESSION_RESUME_ATTEMPT]!(payload);
          }
        },
      },
    };
  }

  it("refuses an auto-resume at the cap and writes no attempt record", async () => {
    const sessionId = uniqueId("cap-refused");
    try {
      writeLivelockLog(sessionId, 5);
      const ext = (await create(createMockCore() as never)) as never as ResumeExt;
      const agent = resumeAgent(sessionId, ext);

      await expect(restoreSessionIntoAgent(agent, sessionId, { auto: true })).rejects.toThrow("parked");
      // A refusal is not an attempt: the counter must not climb on refusal.
      const entries = await readSessionEntries(sessionId);
      expect(entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT)).toHaveLength(5);
    } finally {
      cleanup(sessionId);
    }
  });

  it("manual resume bypasses the cap (the escape hatch)", async () => {
    const sessionId = uniqueId("cap-manual");
    try {
      writeLivelockLog(sessionId, 5);
      const ext = (await create(createMockCore() as never)) as never as ResumeExt;
      const agent = resumeAgent(sessionId, ext);

      const result = await restoreSessionIntoAgent(agent, sessionId); // manual
      expect(result.replayed).toBeGreaterThan(0);
      const entries = await readSessionEntries(sessionId);
      const attempts = entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT);
      expect(attempts).toHaveLength(6);
      expect((attempts[5] as { content: unknown }).content).toEqual({ origin: "manual" });
    } finally {
      cleanup(sessionId);
    }
  });

  it("records origin auto and parks the row when the cap is reached", async () => {
    const sessionId = uniqueId("cap-reached");
    try {
      writeLivelockLog(sessionId, 4);
      const ext = (await create(createMockCore() as never)) as never as ResumeExt;
      const agent = resumeAgent(sessionId, ext);

      // The 5th auto-resume is still allowed (cap = refuse at 5); this one
      // pushes the consecutive count to the cap and must park the row.
      await restoreSessionIntoAgent(agent, sessionId, { auto: true });
      const entries = await readSessionEntries(sessionId);
      const attempts = entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT);
      expect(attempts).toHaveLength(5);
      expect((attempts[4] as { content: unknown }).content).toEqual({ origin: "auto" });
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.PARKED);
      // The index is disposable: reconcile re-derives parked from the log.
      await reconcileSessionIndex();
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.PARKED);
    } finally {
      cleanup(sessionId);
    }
  });

  it("a RESET between auto-resumes does not recharge the cap (lifetime-scoped counter)", async () => {
    const sessionId = uniqueId("cap-reset");
    try {
      // input (progress), 2 autos, a rewind checkpoint (RESET), 3 more
      // autos: 5 consecutive since the last progress in the FULL log, but
      // only 3 in the post-RESET epoch -- an epoch-scoped counter would
      // wrongly allow this resume.
      const lines = [
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "work" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.RESET, content: "" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
      ];
      writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join("\n") + "\n");
      const ext = (await create(createMockCore() as never)) as never as ResumeExt;
      const agent = resumeAgent(sessionId, ext);

      await expect(restoreSessionIntoAgent(agent, sessionId, { auto: true })).rejects.toThrow("parked");
      // The refusal writes no record across the reset either.
      const entries = await readSessionEntries(sessionId, { full: true });
      expect(entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT)).toHaveLength(5);
    } finally {
      cleanup(sessionId);
    }
  });

  it("under-cap churn across a RESET still resumes (the cap counts, the epoch replays)", async () => {
    const sessionId = uniqueId("cap-reset-under");
    try {
      // input, 2 autos, RESET, 2 autos: 4 consecutive < cap in the full log.
      const lines = [
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "work" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.RESET, content: "" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
      ];
      writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join("\n") + "\n");
      const ext = (await create(createMockCore() as never)) as never as ResumeExt;
      const agent = resumeAgent(sessionId, ext);

      const result = await restoreSessionIntoAgent(agent, sessionId, { auto: true });
      expect(result.openTurn).toBe(false);
      const entries = await readSessionEntries(sessionId, { full: true });
      expect(entries.filter((e) => e.source === LOG_SOURCE.RESUME_ATTEMPT)).toHaveLength(5);
    } finally {
      cleanup(sessionId);
    }
  });

  it("reconcile re-derives parked across a RESET (full-log lifetime facts)", async () => {
    const sessionId = uniqueId("cap-reset-reconcile");
    try {
      // 5 consecutive autos in the full log, split by a RESET: the epoch
      // alone only holds 4, so a boot resync must still land on parked.
      const lines = [
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "work" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(entry({ session_id: sessionId, source: LOG_SOURCE.RESET, content: "" })),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
        JSON.stringify(autoResumeEntry()),
      ];
      writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join("\n") + "\n");

      await reconcileSessionIndex();
      expect(getSessionRow(sessionId)?.state).toBe(SESSION_STATE.PARKED);
      // The mirror count is lifetime-scoped too: all 5 attempts, not the
      // epoch's 4.
      expect(getSessionRow(sessionId)?.resume_count).toBe(5);
    } finally {
      cleanup(sessionId);
    }
  });
});

// ---------------------------------------------------------------------------
// Part 3.5: turn lifecycle records (protocol v2) and auto-resume.
// ---------------------------------------------------------------------------

describe("turn lifecycle records (protocol v2)", () => {
  function turnStarted(kind = "input"): LogEntry {
    return entry({ source: LOG_SOURCE.TURN_STARTED, v: 2, content: { kind } });
  }
  function turnEnd(status = "completed"): LogEntry {
    return entry({ source: LOG_SOURCE.TURN_END, v: 2, content: { status } });
  }

  it("openTurn tracks the v2 turn_started/turn_end pair", () => {
    // Open: a turn_started with no turn_end after it.
    expect(collectDurabilityFacts([turnStarted()]).openTurn).toBe(true);
    // Closed: the turn_end lands.
    expect(collectDurabilityFacts([turnStarted(), turnEnd()]).openTurn).toBe(false);
    // A later turn re-opens.
    expect(collectDurabilityFacts([turnStarted(), turnEnd(), turnStarted()]).openTurn).toBe(true);
    // v1 logs carry no turn records: never open, never auto-resumed.
    expect(collectDurabilityFacts([entry({ source: LOG_SOURCE.INPUT, content: "hi" })]).openTurn).toBe(false);
  });

  it("deriveSessionState reports an open v2 turn as interrupted", () => {
    const base = { started: new Set<string>(), answered: new Set<string>(), asked: [] as Array<{ toolCallId: string }> };
    // Crash mid-generation: no dangling calls, but the turn is open.
    expect(deriveSessionState({ ...base, openTurn: true })).toBe(SESSION_STATE.INTERRUPTED);
    // A held question outranks: the session waits on a human, not a resume.
    expect(deriveSessionState({ ...base, openTurn: true, asked: [{ toolCallId: "q" }] })).toBe(
      SESSION_STATE.AWAITING_QUESTION,
    );
    // Parked still outranks everything.
    expect(deriveSessionState({ ...base, openTurn: true, consecutiveAutoResumes: 5 })).toBe(SESSION_STATE.PARKED);
  });

  describe("turn records written by the session-log extension", () => {
    type TurnExt = {
      hooks: Record<string, (p: unknown) => Promise<unknown>>;
    };
    let ext: TurnExt;

    beforeEach(async () => {
      ext = (await create(createMockCore() as never)) as never as TurnExt;
    });

    it("writes turn_started on the first iteration only, with kind and v2", async () => {
      const sessionId = uniqueId("turn-start");
      try {
        await ext.hooks[HOOKS.TURN_START]!({ turnIndex: 2, agent: { sessionId } });
        await ext.hooks[HOOKS.TURN_START]!({ turnIndex: 1, agent: { sessionId }, kind: "continuation" });
        const entries = (await readSessionEntries(sessionId)).filter(
          (e) => e.source === LOG_SOURCE.TURN_STARTED,
        );
        expect(entries).toHaveLength(1);
        expect(entries[0]!.content).toEqual({ kind: "continuation" });
        expect(entries[0]!.v).toBe(2);
      } finally {
        cleanup(sessionId);
      }
    });

    it("writes turn_end only when the turn stops, with the mapped status", async () => {
      const sessionId = uniqueId("turn-end");
      // [stopped, reason, cancelled?]
      const fired: Array<[boolean, string, boolean?]> = [
        [false, "continue"], // in-turn advance: no record
        [true, "completion"],
        [true, "tool_return"],
        [true, "max_iterations"],
        [true, "cancelled"],
        // Cancel that lands after the final response assembled: reason is
        // still "completion", the flag must carry the cancellation.
        [true, "completion", true],
        [true, "error"],
        [true, "empty_response"],
      ];
      try {
        for (const [stopped, reason, cancelled] of fired) {
          await ext.hooks[HOOKS.TURN_END]!({ stopped, reason, cancelled, agent: { sessionId } });
        }
        const ends = (await readSessionEntries(sessionId)).filter((e) => e.source === LOG_SOURCE.TURN_END);
        expect(ends.map((e) => (e.content as { status: string }).status)).toEqual([
          "completed",
          "completed",
          "completed",
          "cancelled",
          "cancelled",
          "error",
          "error",
        ]);
        expect(ends.every((e) => e.v === 2)).toBe(true);
      } finally {
        cleanup(sessionId);
      }
    });

    it("stamps v2 on conversation entries", async () => {
      const sessionId = uniqueId("v-stamp");
      try {
        await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
          message: { role: "user", content: "hi" },
          agent: { sessionId },
        });
        const entries = await readSessionEntries(sessionId);
        expect(entries.every((e) => e.v === 2)).toBe(true);
      } finally {
        cleanup(sessionId);
      }
    });

    it("re-emits the open-turn marker after a rewind checkpoint", async () => {
      // The rewind path (/undo, /rewind, /clear, handoff): the checkpoint
      // resets the epoch view, and the open-turn marker must be re-emitted
      // below it. Compaction is NOT this path -- see the CONTEXT_REPLACED
      // contract test below.
      const sessionId = uniqueId("rewind-reemit");
      try {
        await ext.hooks[HOOKS.TURN_START]!({ turnIndex: 1, agent: { sessionId }, kind: "input" });
        await ext.hooks[HOOKS.CONTEXT_REWOUND]!({
          agent: { sessionId },
          newContext: [{ role: "harness", content: "summary" }],
        });
        const entries = await readSessionEntries(sessionId); // epoch after the reset
        const starts = entries.filter((e) => e.source === LOG_SOURCE.TURN_STARTED);
        expect(starts).toHaveLength(1);
        expect(starts[0]!.content).toEqual({ kind: "input" });
        expect(collectDurabilityFacts(entries).openTurn).toBe(true);
      } finally {
        cleanup(sessionId);
      }
    });

    it("compaction (CONTEXT_REPLACED) never checkpoints: no RESET, epoch keeps the pre-compaction history", async () => {
      // Production contract (agent.replaceContext fires only CONTEXT_REPLACED):
      // the writer deliberately registers no handler for it. Compaction is
      // in-memory-only -- no RESET is written, the epoch keeps the
      // pre-compaction entries, and resume rebuilds the full history (the
      // summary exists only in the live agent). The old test hand-fired
      // CONTEXT_REWOUND to fake a compaction checkpoint; this pins the truth.
      expect(ext.hooks[HOOKS.CONTEXT_REPLACED]).toBeUndefined();

      const sessionId = uniqueId("compact-noreset");
      try {
        await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
          message: { role: "user", content: "pre-compaction work" },
          agent: { sessionId },
        });
        await ext.hooks[HOOKS.TURN_START]!({ turnIndex: 1, agent: { sessionId }, kind: "input" });
        // A production compaction would fire CONTEXT_REPLACED here; the
        // writer sees nothing, so the epoch below is exactly what a resume
        // would replay.
        const entries = await readSessionEntries(sessionId);
        expect(entries.some((e) => e.source === LOG_SOURCE.RESET)).toBe(false);
        expect(entries.some((e) => e.source === LOG_SOURCE.INPUT)).toBe(true);
        expect(collectDurabilityFacts(entries).openTurn).toBe(true);
      } finally {
        cleanup(sessionId);
      }
    });
  });

  describe("auto-resume continuation (restoreSessionIntoAgent)", () => {
    function resumeAgent(sessionId: string, ext: never) {
      const log: Message[] = [];
      return {
        sessionId,
        isRestoring: false,
        addMessage: (m: Message) => void log.push(m),
        hooks: {
          notifyHooks: async (name: string, payload: unknown) => {
            if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
              await (ext as { hooks: Record<string, (p: unknown) => Promise<unknown>> }).hooks[
                HOOKS.SESSION_RESUME_ATTEMPT
              ]!(payload);
            }
          },
        },
      };
    }

    it("reports openTurn from a v2 open log, closed from a finished log, absent from v1", async () => {
      const ext = (await create(createMockCore() as never)) as never;
      const v2open = uniqueId("open");
      const v2closed = uniqueId("closed");
      const v1 = uniqueId("v1");
      const line = (sessionId: string, e: LogEntry) => JSON.stringify({ ...e, session_id: sessionId });
      try {
        // v2, open: input, turn started, died mid-tool (started, no result).
        writeFileSync(
          join(SESSIONS_DIR, `${v2open}.jsonl`),
          [
            line(v2open, entry({ source: LOG_SOURCE.INPUT, v: 2, content: "work" })),
            line(v2open, entry({ source: LOG_SOURCE.TURN_STARTED, v: 2, content: { kind: "input" } })),
            line(v2open, entry({ source: LOG_SOURCE.TOOL_STARTED, v: 2, content: "{}", tool_call_id: "c1" })),
          ].join("\n") + "\n",
        );
        // v2, closed: the turn ended (final response).
        writeFileSync(
          join(SESSIONS_DIR, `${v2closed}.jsonl`),
          [
            line(v2closed, entry({ source: LOG_SOURCE.INPUT, v: 2, content: "work" })),
            line(v2closed, entry({ source: LOG_SOURCE.TURN_STARTED, v: 2, content: { kind: "input" } })),
            line(v2closed, entry({ source: LOG_SOURCE.LLM, v: 2, content: "done" })),
            line(v2closed, entry({ source: LOG_SOURCE.TURN_END, v: 2, content: { status: "completed" } })),
          ].join("\n") + "\n",
        );
        // v1: the same shape without turn records (pre-protocol log).
        writeFileSync(
          join(SESSIONS_DIR, `${v1}.jsonl`),
          [
            line(v1, entry({ source: LOG_SOURCE.INPUT, content: "work" })),
            line(v1, entry({ source: LOG_SOURCE.TOOL_STARTED, content: "{}", tool_call_id: "c1" })),
          ].join("\n") + "\n",
        );

        const open = await restoreSessionIntoAgent(resumeAgent(v2open, ext), v2open, { auto: true });
        expect(open.openTurn).toBe(true);
        const closed = await restoreSessionIntoAgent(resumeAgent(v2closed, ext), v2closed, { auto: true });
        expect(closed.openTurn).toBe(false);
        const old = await restoreSessionIntoAgent(resumeAgent(v1, ext), v1, { auto: true });
        expect(old.openTurn).toBe(false);
      } finally {
        cleanup(v2open);
        cleanup(v2closed);
        cleanup(v1);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Rewind checkpoint durability (SS-06): the block's tail record must ride the
// fsync class. CONTEXT.md promises "Rewinds are persisted" -- the RESET is
// meaning-carrying, so power loss must not drop it while the kept-history
// lines land (an undone history would resurrect on resume).
// Seam: queuedFsyncAppend is the only caller of FileHandle#sync in these
// flows; named fs imports are read-only bindings and mock.module is banned,
// so spy the prototype taken off a live handle. The sink records the raw log
// length at sync time: a tail-fsync sees the whole block appended, a
// head/mid-block fsync would not.
// ---------------------------------------------------------------------------

async function spyOnHandleSync(sink: () => void) {
  const probe = await openHandle(join(SESSIONS_DIR, `sync-probe-${Date.now()}`), "a");
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
  await probe.close();
  return spyOn(proto, "sync").mockImplementation(async () => {
    sink();
  });
}

function rawLog(sessionId: string): { source: string; content: unknown }[] {
  return readFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe("rewind checkpoint durability (SS-06)", () => {
  it("between-turn rewind: one fsync, fired only after the whole block is appended", async () => {
    const sessionId = uniqueId("rewind-fsync");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u1" }, agent: { sessionId },
      });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "assistant", content: "a1" }, agent: { sessionId },
      });

      const snapshots: number[] = [];
      const spy = await spyOnHandleSync(() => snapshots.push(rawLog(sessionId).length));
      try {
        await ext.hooks[HOOKS.CONTEXT_REWOUND]!({
          agent: { sessionId },
          newContext: [
            { role: "system", content: "sys prompt" },
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
          ],
        });
      } finally {
        spy.mockRestore();
      }

      // Exactly one fsync for the checkpoint (the tail kept-message record),
      // fired when all 5 lines (2 pre-existing + reset + 2 kept) are on disk;
      // a reset-entry (head) fsync would have snapshotted 3.
      expect(snapshots).toEqual([5]);
      // Block content and order unchanged: RESET, kept messages minus system.
      expect(rawLog(sessionId).slice(2).map((e) => e.source)).toEqual([
        LOG_SOURCE.RESET,
        LOG_SOURCE.INPUT,
        LOG_SOURCE.LLM,
      ]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("mid-turn rewind: the re-emitted turn_started marker is the fsynced tail", async () => {
    const sessionId = uniqueId("rewind-fsync-turn");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.TURN_START]!({
        turnIndex: 1, kind: "input", agent: { sessionId },
      });

      const snapshots: number[] = [];
      const spy = await spyOnHandleSync(() => snapshots.push(rawLog(sessionId).length));
      try {
        await ext.hooks[HOOKS.CONTEXT_REWOUND]!({
          agent: { sessionId },
          newContext: [{ role: "user", content: "u1" }],
        });
      } finally {
        spy.mockRestore();
      }

      // The sync fires with the marker (block tail) already appended: 4
      // lines = turn_started + reset + kept u1 + re-emitted marker.
      expect(snapshots).toEqual([4]);
      expect(rawLog(sessionId).map((e) => e.source)).toEqual([
        LOG_SOURCE.TURN_STARTED,
        LOG_SOURCE.RESET,
        LOG_SOURCE.INPUT,
        LOG_SOURCE.TURN_STARTED,
      ]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("bare-reset rewind (/clear): the reset entry itself is fsynced", async () => {
    const sessionId = uniqueId("rewind-fsync-clear");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u1" }, agent: { sessionId },
      });

      const snapshots: number[] = [];
      const spy = await spyOnHandleSync(() => snapshots.push(rawLog(sessionId).length));
      try {
        await ext.hooks[HOOKS.CONTEXT_REWOUND]!({ agent: { sessionId }, newContext: [] });
      } finally {
        spy.mockRestore();
      }

      expect(snapshots).toEqual([2]); // sync fired after the reset line landed
      expect(rawLog(sessionId).map((e) => e.source)).toEqual([
        LOG_SOURCE.INPUT,
        LOG_SOURCE.RESET,
      ]);
    } finally {
      cleanup(sessionId);
    }
  });
});

describe("token_usage restore suppression", () => {
  it("restore replay re-emits usage through OUTPUT_EVENT without re-appending it", async () => {
    const sessionId = uniqueId("usage-restore");
    const logPath = join(SESSIONS_DIR, `${sessionId}.jsonl`);
    try {
      const usage = (n: number) =>
        entry({
          session_id: sessionId,
          source: LOG_SOURCE.TOKEN_USAGE,
          sessionPromptTokens: n,
          sessionCachedTokens: 0,
          sessionCompletionTokens: 10,
          sessionTotalTokens: n + 10,
          turns: 1,
          promptTokens: n,
          cachedTokens: 0,
          completionTokens: 10,
          totalTokens: n + 10,
          contextWindow: 200000,
        });
      writeFileSync(
        logPath,
        [
          entry({ session_id: sessionId, source: LOG_SOURCE.INPUT, content: "u" }),
          entry({ session_id: sessionId, source: LOG_SOURCE.LLM, content: "a" }),
          usage(100),
          usage(200),
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      // Mirrors the real agent's restore surface: emitOutput fires
      // OUTPUT_EVENT, the isRestoring setter fires SESSION_RESTORE_ACTIVE.
      const writes: Promise<unknown>[] = [];
      const agent: any = {
        sessionId,
        isRestoring: false,
        addMessage: () => {},
        emitOutput: (type: string, data: Record<string, unknown>) => {
          writes.push(Promise.resolve(ext.hooks[HOOKS.OUTPUT_EVENT]!({ type, data, agent })));
        },
        hooks: {
          notifyHooks: async (name: string, payload: unknown) => {
            if (name === HOOKS.SESSION_RESTORE_ACTIVE) {
              return ext.hooks[HOOKS.SESSION_RESTORE_ACTIVE]!(payload);
            }
            if (name === HOOKS.SESSION_RESUME_ATTEMPT) {
              return ext.hooks[HOOKS.SESSION_RESUME_ATTEMPT]!(payload);
            }
          },
        },
      };
      let restoring = false;
      Object.defineProperty(agent, "isRestoring", {
        configurable: true,
        get: () => restoring,
        set: (v: boolean) => {
          restoring = v;
          void agent.hooks.notifyHooks(HOOKS.SESSION_RESTORE_ACTIVE, { agent, isRestoring: v });
        },
      });

      await restoreSessionIntoAgent(agent, sessionId);
      await Promise.all(writes);
      // The replay wrote no usage row back: still exactly the two originals.
      expect(rawLog(sessionId).filter((e) => e.source === LOG_SOURCE.TOKEN_USAGE)).toHaveLength(2);

      // And again: a second resume must not grow the cluster either.
      writes.length = 0;
      await restoreSessionIntoAgent(agent, sessionId);
      await Promise.all(writes);
      expect(rawLog(sessionId).filter((e) => e.source === LOG_SOURCE.TOKEN_USAGE)).toHaveLength(2);
    } finally {
      cleanup(sessionId);
    }
  });
});

describe("image sidecar vs the durability facts", () => {
  // The writer's images field must be invisible to durability semantics: the
  // facts (and the index mirror that derives from them) read source,
  // tool_call_id and content, never the sidecar. Covers both gated sources:
  // the TOOL_RESULT display sidecar and the context-visible INPUT sidecar.
  it("collectDurabilityFacts is identical with and without images on the entries", () => {
    const base: LogEntry[] = [
      entry({ source: LOG_SOURCE.INPUT, content: "look at this", origin: "user" }),
      entry({
        source: LOG_SOURCE.LLM,
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, content: "{}", tool_call_id: "c1" }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, content: "Image: photo.png", tool_call_id: "c1", origin: "tool" }),
    ];
    const withImages = base.map((e) =>
      e.source === LOG_SOURCE.TOOL_RESULT || e.source === LOG_SOURCE.INPUT
        ? { ...e, images: [{ type: "image_url", mimeType: "image/png", data: "aGVsbG8=" }] }
        : e,
    );
    expect(collectDurabilityFacts(withImages)).toEqual(collectDurabilityFacts(base));
  });
});

describe("nested_tool_result records and parented question events", () => {
  it("the dispatcher's answer lands as a nested_tool_result line, never a bare tool_result", async () => {
    const sessionId = uniqueId("nested-line");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const part = {
        type: "tool-result",
        tool: "inner",
        status: "success",
        meta: [],
        error: null,
        hint: null,
        output: "inner-finalized",
      };
      // A parented answer: written, keyed by the INNER id, with attribution.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "tool_result",
        data: {
          toolName: "inner",
          toolCallId: "cm-1/1",
          parentToolCallId: "cm-1",
          content: [part],
        },
        agent: { sessionId },
      });
      // A model-issued result (no parent): NOT this writer's business --
      // CONTEXT_MESSAGE logs those when the message enters context.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "tool_result",
        data: { toolName: "bash", toolCallId: "cm-9", content: "x" },
        agent: { sessionId },
      });

      const entries = await readSessionEntries(sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.source).toBe(LOG_SOURCE.NESTED_TOOL_RESULT);
      expect(entries[0]!.tool_call_id).toBe("cm-1/1");
      expect(entries[0]!.parent_tool_call_id).toBe("cm-1");
      expect(entries[0]!.tool_name).toBe("inner");
      expect(entries[0]!.content).toEqual([part]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("nested_tool_result never replays as a message and yields no pending question", () => {
    const { agent, log } = recorder();
    const result = replayEntriesIntoContext(agent, [
      entry({
        source: LOG_SOURCE.LLM,
        content: "running a script",
        tool_calls: [
          { id: "cm-1", type: "function", function: { name: "codemode_host", arguments: "{}" } },
        ],
      }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-1", tool_name: "codemode_host" }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-1/1", tool_name: "inner" }),
      entry({
        source: LOG_SOURCE.NESTED_TOOL_RESULT,
        tool_call_id: "cm-1/1",
        parent_tool_call_id: "cm-1",
        content: "inner answer",
      }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, tool_call_id: "cm-1", content: "script done" }),
    ]);
    // Exactly the conversation: the assistant call and its own result. The
    // inner id never surfaces -- repair stays inert to nested ids because
    // repairToolCalls classifies only ids present in messages, and no
    // message carries an inner tool_call (the started/answered pairing in
    // collectDurabilityFacts serves state derivation, not replay repair).
    expect(log).toHaveLength(2);
    expect(log[0]!.role).toBe("assistant");
    expect(log[1]!.role).toBe("tool");
    expect(log[1]!.toolCallId).toBe("cm-1");
    expect(result.replayed).toBe(2);
    expect(result.pendingQuestions).toHaveLength(0);
  });

  it("an unanswered PARENT still synthesizes outcome-unknown; the inner started row changes nothing", () => {
    const parentCall = entry({
      source: LOG_SOURCE.LLM,
      content: "running",
      tool_calls: [
        { id: "cm-2", type: "function", function: { name: "codemode_host", arguments: "{}" } },
      ],
    });
    const withInner = replayEntriesIntoContext(recorder().agent, [
      parentCall,
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-2", tool_name: "codemode_host" }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-2/1", tool_name: "inner" }),
      entry({
        source: LOG_SOURCE.NESTED_TOOL_RESULT,
        tool_call_id: "cm-2/1",
        parent_tool_call_id: "cm-2",
        content: "answered inner",
      }),
    ]);
    const bare = replayEntriesIntoContext(recorder().agent, [
      parentCall,
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-2", tool_name: "codemode_host" }),
    ]);
    // The parent classifies exactly as without the nested rows (dispatched,
    // outcome-unknown synthesized once): nothing is repaired for cm-2/1,
    // because repair only ever consults ids present in messages.
    expect(withInner.replayed).toBe(bare.replayed);
    expect(withInner.replayed).toBe(2);
  });

  it("parented question events write NO question_asked record (separator or parentToolCallId)", async () => {
    const sessionId = uniqueId("asked-parented");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      // The nested-entry attribution id (parent separator): skipped.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: {
          toolCallId: "cm-1/1",
          questions: [{ key: "go", prompt: "Proceed?" }],
        },
        agent: { sessionId },
      });
      // Attribution riding the event instead of the id: skipped.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: {
          toolCallId: "elicit-9",
          parentToolCallId: "cm-1",
          questions: [{ key: "elicit", prompt: "MCP elicits" }],
        },
        agent: { sessionId },
      });
      expect(existsSync(join(SESSIONS_DIR, `${sessionId}.jsonl`))).toBe(false);

      // The unparented control still records (the skip is not a mute).
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: { toolCallId: "plain-1", questions: [{ key: "k", prompt: "?" }] },
        agent: { sessionId },
      });
      const entries = await readSessionEntries(sessionId);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.tool_call_id).toBe("plain-1");
    } finally {
      cleanup(sessionId);
    }
  });

  it("nested_tool_result answers its own call: a finished dispatched run rebuilds IDLE", () => {
    // Inner tool_started rows are real barriers, so the state derivation must
    // see the inner pair closed. A log that answered the inner call via
    // nested_tool_result leaves NOTHING in started \ answered -- otherwise
    // every script session rebuilds as interrupted.
    const entries = [
      entry({
        source: LOG_SOURCE.LLM,
        content: "running",
        tool_calls: [
          { id: "cm-9", type: "function", function: { name: "codemode_host", arguments: "{}" } },
        ],
      }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-9", tool_name: "codemode_host" }),
      entry({ source: LOG_SOURCE.TOOL_STARTED, tool_call_id: "cm-9/1", tool_name: "inner" }),
      entry({
        source: LOG_SOURCE.NESTED_TOOL_RESULT,
        tool_call_id: "cm-9/1",
        parent_tool_call_id: "cm-9",
        content: "inner answer",
      }),
      entry({ source: LOG_SOURCE.TOOL_RESULT, tool_call_id: "cm-9", content: "script done" }),
      entry({ source: LOG_SOURCE.TURN_END, content: { status: "completed" } }),
    ];
    const facts = collectDurabilityFacts(entries);
    expect(facts.answered.has("cm-9/1")).toBe(true);
    const unresolved = [...facts.started].filter((id) => !facts.answered.has(id));
    expect(unresolved).toEqual([]);
    expect(deriveSessionState(facts)).toBe(SESSION_STATE.IDLE);

    // A genuine mid-script crash (inner dispatched, never answered, parent
    // gone with it) still derives interrupted: closing nested pairs must not
    // hide a real crash.
    const crashed = entries.filter(
      (e) =>
        !(e.source === LOG_SOURCE.NESTED_TOOL_RESULT && e.tool_call_id === "cm-9/1") &&
        e.source !== LOG_SOURCE.TURN_END &&
        !(e.source === LOG_SOURCE.TOOL_RESULT && e.tool_call_id === "cm-9"),
    );
    expect(deriveSessionState(collectDurabilityFacts(crashed))).toBe(SESSION_STATE.INTERRUPTED);
  });

  // The rebuild forces an index reopen -- the same poisoned -shm leg the
  // WAL_REOPEN_OK-gated describes ride (bun:sqlite stale -shm remap,
  // oven-sh/bun#45171 family; hit this ungated test on the 2026-11-24 run).
  it.skipIf(!WAL_REOPEN_OK)(
    "syncSessionFromLog rebuild: closed inner pair, no phantom open call" +
      (WAL_REOPEN_OK ? "" : SKIP_WHY_REOPEN),
    async () => {
    // The row-rebuild leg (boot reconcile / index loss / rewind all route
    // through here): the same log must rebuild idle with an empty
    // open_calls mirror, while a control log without the inner rows
    // agrees. A phantom open call nobody can answer is what the webui row
    // badge and resume would inherit.
    const sessionId = uniqueId("nested-rebuild");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      const agent = { sessionId };
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: {
          role: "assistant",
          content: "running a script",
          toolCalls: [{ id: "cm-r", type: "function", function: { name: "codemode_host", arguments: "{}" } }],
        },
        agent,
      });
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "cm-r",
        toolName: "codemode_host",
        input: "{}",
        agent,
      });
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "cm-r/1",
        toolName: "inner",
        input: "{}",
        agent,
      });
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "tool_result",
        data: {
          toolName: "inner",
          toolCallId: "cm-r/1",
          parentToolCallId: "cm-r",
          content: "inner answer",
        },
        agent,
      });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "tool", content: "script done", toolCallId: "cm-r" },
        agent,
      });
      await ext.hooks[HOOKS.TURN_END]!({ stopped: true, reason: "completion", agent });

      // Full rebuild from the log bytes, as an index loss would force.
      const row = await syncSessionFromLog(sessionId);
      expect(row?.state).toBe(SESSION_STATE.IDLE);
      expect(openCallIds(sessionId)).toEqual([]);
    } finally {
      cleanup(sessionId);
    }
  });

  it("replay probe: an inner held-question log (no asked record) surfaces no phantom pendingQuestion", async () => {
    // Pinned end-to-end at the log layer: an inner call that put a question
    // to the human and was never answered leaves its parent answered and NO
    // asked record behind -- replay must show nothing live.
    const sessionId = uniqueId("asked-replay");
    try {
      const ext = (await create(createMockCore() as never)) as never as {
        hooks: Record<string, (p: unknown) => Promise<void>>;
      };
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: {
          role: "assistant",
          content: "dispatching",
          toolCalls: [{ id: "cm-3", type: "function", function: { name: "codemode_host", arguments: "{}" } }],
        },
        agent: { sessionId },
      });
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "cm-3",
        toolName: "codemode_host",
        input: "{}",
        agent: { sessionId },
      });
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "question",
        data: { toolCallId: "cm-3/1", questions: [{ key: "go", prompt: "Proceed?" }] },
        agent: { sessionId },
      });
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "cm-3/1",
        toolName: "question",
        input: "{}",
        agent: { sessionId },
      });
      // The abort released the prompt; the inner call was denied.
      await ext.hooks[HOOKS.OUTPUT_EVENT]!({
        type: "tool_result",
        data: {
          toolName: "question",
          toolCallId: "cm-3/1",
          parentToolCallId: "cm-3",
          content: "Question cancelled: the run was interrupted",
        },
        agent: { sessionId },
      });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "tool", content: "script caught the denial", toolCallId: "cm-3" },
        agent: { sessionId },
      });

      const entries = await readSessionEntries(sessionId);
      expect(entries.some((e) => e.source === LOG_SOURCE.QUESTION_ASKED)).toBe(false);
      const { agent, log } = recorder();
      const result = replayEntriesIntoContext(agent, entries);
      expect(result.pendingQuestions).toHaveLength(0);
      expect(log.some((m) => m.toolCallId === "cm-3/1")).toBe(false);
    } finally {
      cleanup(sessionId);
    }
  });
});

// ── Write-order canary (d7 belt) ─────────────────────────────────────────
//
// The lint (tests/lints/hook-append-order) is the static pin; this is the
// runtime one: the queue compares each append's hook-dispatch stamp against
// the newest stamp already enqueued for the path. An inversion means a
// logging handler delayed its enqueue past an await -- file order no longer
// matches dispatch order -- and the queue says so instead of corrupting
// silently.

import {
  noteEnqueueSeq,
  dropWrites,
  queuedAppend,
  queuedFsyncAppend,
} from "@extensions/session-log/record-count.ts";
import { logger } from "@utils/logger.ts";

describe("write-order canary (noteEnqueueSeq)", () => {
  it("in-order stamps pass silently; the newest stamp is the baseline", () => {
    const p = "/tmp/hotdog-canary-inorder.jsonl";
    expect(noteEnqueueSeq(p, 10)).toBeNull();
    expect(noteEnqueueSeq(p, 11)).toBeNull();
    expect(noteEnqueueSeq(p, 11)).toBeNull(); // same dispatch, second record
    dropWrites(p);
  });

  it("an earlier dispatch enqueued after a later one warns, naming both stamps", () => {
    const p = "/tmp/hotdog-canary-inv.jsonl";
    expect(noteEnqueueSeq(p, 50)).toBeNull();
    const msg = noteEnqueueSeq(p, 42);
    expect(msg).toContain("write-order canary");
    expect(msg).toContain("#42");
    expect(msg).toContain("#50");
    expect(msg).toContain(p);
    dropWrites(p);
  });

  it("unstamped appends are skipped on both sides (non-hook writers)", () => {
    const p = "/tmp/hotdog-canary-unstamped.jsonl";
    expect(noteEnqueueSeq(p)).toBeNull();
    expect(noteEnqueueSeq(p, 7)).toBeNull();
    expect(noteEnqueueSeq(p)).toBeNull();
    // The unstamped append did not lower the baseline: a stamped 6 still
    // inverts against 7, not against "nothing".
    expect(noteEnqueueSeq(p, 6)).toContain("canary");
    dropWrites(p);
  });

  it("dropWrites clears the baseline: a re-registered path never inverts against its past", () => {
    const p = "/tmp/hotdog-canary-drop.jsonl";
    expect(noteEnqueueSeq(p, 9_999_999)).toBeNull();
    dropWrites(p);
    expect(noteEnqueueSeq(p, 1)).toBeNull();
    dropWrites(p);
  });

  it("queued appends carry stamps through to the canary (end-to-end, real file)", async () => {
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(join(TMP_PARENT, "hotdog-canary-e2e-"));
    const p = join(dir, "log.jsonl");
    try {
      await queuedAppend("s1", p, "a\n", "input", 100);
      await queuedFsyncAppend("s1", p, "b\n", "tool_started", 99); // late earlier-dispatch
      const warns = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warns.some((w) => w.includes("write-order canary") && w.includes("#99") && w.includes("#100"))).toBe(true);
      const content = readFileSync(p, "utf8");
      expect(content).toBe("a\nb\n"); // warn, never drop: both records land
    } finally {
      warnSpy.mockRestore();
      dropWrites(p);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
