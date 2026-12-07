// Reasoning-effort attestation: reasoning follows the model/profile pattern --
// a log record, a sessions column (column-add migration), a confirm-gated
// derive branch, and a row mirror written ONLY at conversation confirmation
// (confirm-before-mirror, the f403a772 rule).
//
// House doctrine: no mock.module -- real index, real hook bus, real extension.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import {
  closeSessionIndex,
  openSessionIndex,
  sessionIndexPath,
  syncSessionFromLog,
  getSessionRow,
  deriveReasoningEffortFromLog,
  indexSessionReasoning,
} from "@core/session/session-index.ts";
import { LOG_SOURCE, type LogEntry } from "@core/session/session-log.ts";
import { create as createSessionLogExtension } from "@extensions/session-log/index.ts";
import { HOOKS } from "@core/hooks.ts";
import { createMockCore, TMP_PARENT } from "../helpers.ts";

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-index-reasoning-"));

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

function line(over: Partial<LogEntry>): string {
  const entry: LogEntry = {
    ts: new Date(1700000000000).toISOString(),
    session_id: "s",
    source: LOG_SOURCE.INPUT,
    content: "hello",
    ...over,
  };
  return JSON.stringify(entry) + "\n";
}

function fixtureLog(sessionId: string, lines: string[]): string {
  writeFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), lines.join(""));
  return sessionId;
}

function dropLog(sessionId: string): void {
  try { rmSync(join(SESSIONS_DIR, `${sessionId}.jsonl`)); } catch {}
}

function resetIndex(): void {
  closeSessionIndex();
  rmSync(sessionIndexPath(), { force: true });
  rmSync(`${sessionIndexPath()}-wal`, { force: true });
  rmSync(`${sessionIndexPath()}-shm`, { force: true });
}

const sessionStart = (over: Partial<LogEntry> = {}): LogEntry =>
  ({ ts: "t", session_id: "s", source: LOG_SOURCE.SESSION_START, content: "", ...over }) as unknown as LogEntry;
const reasoningChange = (effort: unknown): LogEntry =>
  ({ ts: "t", session_id: "s", source: LOG_SOURCE.REASONING_CHANGE, content: "", effort }) as unknown as LogEntry;
const conversation = (source: string): LogEntry =>
  ({ ts: "t", session_id: "s", source, content: "x" }) as unknown as LogEntry;

describe("reasoning_effort column-add migration", () => {
  beforeEach(() => {
    resetIndex();
  });

  it("a pre-column row reads reasoning_effort NULL -- absent, never guessed", () => {
    const sid = "legacy-reasoning";
    const path = join(SESSIONS_DIR, `${sid}.jsonl`);
    writeFileSync(path, line({ session_id: sid, source: LOG_SOURCE.INPUT, content: "a" }));
    const st = statSync(path);

    // A pre-reasoning index: the table shape has no reasoning_effort column
    // (the legacy shape the list-columns test builds); opening runs the ALTER.
    closeSessionIndex();
    const legacy = new Database(sessionIndexPath());
    try {
      legacy.exec(`CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, path TEXT NOT NULL, updated_at INTEGER NOT NULL,
        state TEXT NOT NULL, last_seq INTEGER NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL,
        resume_count INTEGER NOT NULL DEFAULT 0, title TEXT, profile TEXT, model TEXT)`);
      legacy.run(
        "INSERT INTO sessions (session_id, path, updated_at, state, last_seq, size, mtime) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [sid, path, 1, "idle", 1, st.size, st.mtimeMs],
      );
    } finally {
      legacy.close();
    }

    const row = getSessionRow(sid); // triggers the migratory open
    expect(row).not.toBeNull();
    expect(row!.reasoning_effort).toBeNull();
  });

  it("a new log attests reasoning through the column; a stranded record leaves it NULL", async () => {
    const attested = uniqueId("reason-attested");
    fixtureLog(attested, [
      line({ session_id: attested, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: attested, content: "u1" }),
      line({ session_id: attested, source: LOG_SOURCE.REASONING_CHANGE, content: "", effort: "high" }),
      line({ session_id: attested, content: "u2" }),
    ]);
    await syncSessionFromLog(attested);
    expect(getSessionRow(attested)!.reasoning_effort).toBe("high");

    // The stranded shape on a fresh row: the trailing record attests nothing,
    // so the column stays NULL (resume must not guess an effort).
    const stranded = uniqueId("reason-stranded");
    fixtureLog(stranded, [
      line({ session_id: stranded, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: stranded, content: "u1" }),
      line({ session_id: stranded, source: LOG_SOURCE.REASONING_CHANGE, content: "", effort: "high" }),
    ]);
    await syncSessionFromLog(stranded);
    expect(getSessionRow(stranded)!.reasoning_effort).toBeNull();

    dropLog(attested);
    dropLog(stranded);
  });
});

describe("deriveReasoningEffortFromLog (confirm-gated, the deriver's rule)", () => {
  it("a trailing reasoning_change attests nothing (stranded)", () => {
    expect(
      deriveReasoningEffortFromLog([conversation(LOG_SOURCE.INPUT), reasoningChange("high")]),
    ).toBeNull();
  });

  it("a mid-log reasoning_change followed by a conversation entry wins", () => {
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        reasoningChange("high"),
        conversation(LOG_SOURCE.INPUT),
      ]),
    ).toBe("high");
  });

  it("tool_result does not rescue a trailing record (not conversation)", () => {
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        reasoningChange("high"),
        conversation(LOG_SOURCE.TOOL_RESULT),
      ]),
    ).toBeNull();
  });

  it("the last CONFIRMED record wins, including an attested unset (null)", () => {
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        reasoningChange("high"),
        conversation(LOG_SOURCE.INPUT),
        reasoningChange(null),
        conversation(LOG_SOURCE.INPUT),
      ]),
    ).toBeNull();
  });

  it("a stranded record after a confirmed mid-log one leaves the mid-log value", () => {
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        reasoningChange("high"),
        conversation(LOG_SOURCE.INPUT),
        reasoningChange("medium"),
      ]),
    ).toBe("high");
  });

  it("an effort field on a non-attesting source is ignored", () => {
    expect(
      deriveReasoningEffortFromLog([
        { ts: "t", session_id: "s", source: LOG_SOURCE.LLM, content: "hi", effort: "high" } as unknown as LogEntry,
      ]),
    ).toBeNull();
  });

  it("a record with no effort field reads as no attestation (null, never guessed)", () => {
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        sessionStart(),
        conversation(LOG_SOURCE.INPUT),
      ]),
    ).toBeNull();
    expect(
      deriveReasoningEffortFromLog([
        conversation(LOG_SOURCE.INPUT),
        { ts: "t", session_id: "s", source: LOG_SOURCE.REASONING_CHANGE, content: "" } as unknown as LogEntry,
        conversation(LOG_SOURCE.INPUT),
      ]),
    ).toBeNull();
  });
});

describe("rebuild COALESCE keeps the row's effort (the sticky-row direction)", () => {
  beforeEach(() => {
    resetIndex();
  });

  it("the owner's sticky-row sequence: a row already carrying the effort is NOT corrected by a rebuild", async () => {
    const sessionId = uniqueId("reason-sticky-row");
    // A confirmed mid-log record: the derive attests "high". The row carries a
    // different live-mirror value. The rebuild's COALESCE keeps the ROW, so a
    // future edit cannot flip it to derive-wins and overwrite the live mirror
    // with the (older) log attestation.
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "u1" }),
      line({ session_id: sessionId, source: LOG_SOURCE.REASONING_CHANGE, content: "", effort: "high" }),
      line({ session_id: sessionId, content: "u2" }),
    ]);
    try {
      await syncSessionFromLog(sessionId);
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("high");
      await indexSessionReasoning(sessionId, "medium");
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("medium");
      await syncSessionFromLog(sessionId);
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("medium");
    } finally {
      dropLog(sessionId);
    }
  });
});

describe("REASONING_CHANGE record (audit rides the log; the row waits)", () => {
  beforeEach(() => {
    resetIndex();
  });

  const startExt = async (): Promise<{
    hooks: Record<string, (p: unknown) => Promise<void>>;
    readEntries: () => Promise<LogEntry[]>;
  }> =>
    (await createSessionLogExtension(createMockCore() as never)) as unknown as {
      hooks: Record<string, (p: unknown) => Promise<void>>;
      readEntries: () => Promise<LogEntry[]>;
    };

  it("appends the record with the effort field; never mirrors the row", async () => {
    const sessionId = uniqueId("reason-record");
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "u1" }),
    ]);
    await syncSessionFromLog(sessionId);
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: null, newEffort: "high" });
      const entries = await ext.readEntries();
      const recs = entries.filter((e) => e.source === LOG_SOURCE.REASONING_CHANGE);
      expect(recs).toHaveLength(1);
      expect(recs[0]!.effort).toBe("high");
      // Audit only: the stray switch never reached the row (confirm-before-
      // mirror owns that column).
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
    } finally {
      dropLog(sessionId);
    }
  });

  it("an unset switch writes effort: null explicitly (attested unset != missing field)", async () => {
    const sessionId = uniqueId("reason-unset");
    fixtureLog(sessionId, [line({ session_id: sessionId, content: "u1" })]);
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: "high", newEffort: null });
      const raw = readFileSync(join(SESSIONS_DIR, `${sessionId}.jsonl`), "utf-8");
      const rec = JSON.parse(raw.trim().split("\n").at(-1)!) as Record<string, unknown>;
      expect(rec.source).toBe(LOG_SOURCE.REASONING_CHANGE);
      expect("effort" in rec).toBe(true);
      expect(rec.effort).toBeNull();
    } finally {
      dropLog(sessionId);
    }
  });
});

describe("confirm-before-mirror for reasoning (the f403a772 discipline)", () => {
  beforeEach(() => {
    resetIndex();
  });

  const startExt = async (): Promise<{
    hooks: Record<string, (p: unknown) => Promise<void>>;
  }> =>
    (await createSessionLogExtension(createMockCore() as never)) as unknown as {
      hooks: Record<string, (p: unknown) => Promise<void>>;
    };

  it("a stray switch never reaches the row; conversation confirms it", async () => {
    const sessionId = uniqueId("reason-confirm");
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "u1" }),
    ]);
    await syncSessionFromLog(sessionId);
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: null, newEffort: "high" });
      // Stray so far: the row has not seen the switch.
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
      // Conversation lands: the switch is real, the row takes the live state.
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u2" },
        agent: { sessionId, model: "m1", reasoningStatus: { effort: "high" } },
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("high");
    } finally {
      dropLog(sessionId);
    }
  });

  it("an attested unset clears the row at confirmation (null is a value)", async () => {
    const sessionId = uniqueId("reason-clear");
    fixtureLog(sessionId, [line({ session_id: sessionId, content: "u1" })]);
    await syncSessionFromLog(sessionId);
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u1" },
        agent: { sessionId, reasoningStatus: { effort: "high" } },
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("high");
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: "high", newEffort: null });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u2" },
        agent: { sessionId, reasoningStatus: { effort: undefined } },
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
    } finally {
      dropLog(sessionId);
    }
  });

  it("a tool_result does not confirm a switch (not conversation)", async () => {
    const sessionId = uniqueId("reason-toolresult");
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "u1" }),
    ]);
    await syncSessionFromLog(sessionId);
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: null, newEffort: "high" });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "tool", content: "result", toolCallId: "c1" },
        agent: { sessionId, reasoningStatus: { effort: "high" } },
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
    } finally {
      dropLog(sessionId);
    }
  });

  it("the mirror updates the row; it does not birth one (no row -> no mirror)", async () => {
    const sessionId = uniqueId("reason-norow");
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: null, newEffort: "high" });
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "u1" },
        agent: { sessionId, reasoningStatus: { effort: "high" } },
      });
      expect(getSessionRow(sessionId)).toBeNull();
    } finally {
      dropLog(sessionId);
    }
  });

  it("R2: a mid-turn switch, then tool_started -- the row keeps the confirmed value", async () => {
    const sessionId = uniqueId("reason-r2");
    // One turn in flight: the counted entries landed BEFORE the switch; the
    // row derives nothing (no reasoning_change above them).
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "do the thing" }),
    ]);
    await syncSessionFromLog(sessionId);
    expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
    try {
      const ext = await startExt();
      const liveAgent = { sessionId, reasoningStatus: { effort: "high" } };
      await ext.hooks[HOOKS.REASONING_CHANGE]!({ agent: { sessionId }, oldEffort: null, newEffort: "high" });
      // Tool dispatch, then the turn ends: no further conversation, so no
      // confirm mirror. tool_started writes durability facts, never effort.
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "rc-1",
        toolName: "bash",
        input: "echo hi",
        agent: liveAgent,
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
      // The loop closes on the next conversation: the confirm mirror lands.
      await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
        message: { role: "user", content: "next turn" },
        agent: liveAgent,
      });
      expect(getSessionRow(sessionId)!.reasoning_effort).toBe("high");
    } finally {
      dropLog(sessionId);
    }
  });

  it("row-missing birth: the commit point derives from the log; a stranded record does not stamp over it", async () => {
    const sessionId = uniqueId("reason-birth");
    // Index lost mid-session (the delete-the-index DoD) with a stray switch
    // since: the log's own attestation says nothing, the live agent says high.
    fixtureLog(sessionId, [
      line({ session_id: sessionId, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
      line({ session_id: sessionId, content: "hi" }),
      line({ session_id: sessionId, source: LOG_SOURCE.REASONING_CHANGE, content: "", effort: "high" }),
    ]);
    expect(getSessionRow(sessionId)).toBeNull();
    try {
      const ext = await startExt();
      await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
        toolCallId: "rc-2",
        toolName: "bash",
        input: "echo hi",
        agent: { sessionId, reasoningStatus: { effort: "high" } },
      });
      // Birth derives nothing from the stranded trailing record: the effort
      // column stays NULL (resume must not guess).
      expect(getSessionRow(sessionId)!.reasoning_effort).toBeNull();
      // Durability on the birth path is intact.
      expect(
        openSessionIndex()
          .query<{ tool_call_id: string }, [string]>(
            "SELECT tool_call_id FROM open_calls WHERE session_id = ?",
          )
          .all(sessionId),
      ).toEqual([{ tool_call_id: "rc-2" }]);
    } finally {
      dropLog(sessionId);
    }
  });
});