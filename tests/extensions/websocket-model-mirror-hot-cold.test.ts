// Confirm-before-mirror at the websocket boundary (owner decision): the
// durable session row takes a model switch only when a conversation entry
// proves it real. The in-memory live state keeps up IMMEDIATELY -- the agent
// genuinely IS on the new model the moment the dropdown moved -- so the
// owner-accepted boundary is: after a stray switch with no conversation, a
// HOT session (same process) reports the new model, while a COLD resume
// (which reads the row) reports the pre-switch model. This divergence is
// intended; nothing here reconciles the two.
//
// Pins:
//   1. the websocket MODEL_CHANGE tracker updates the in-memory metadata but
//      never the row (the second of the two writers that used to mirror);
//   2. the hot side of the boundary (list()/get() report the new model);
//   3. the cold side (the index row keeps the pre-switch model);
//   4. the divergence resolves the instant conversation lands: the
//      session-log extension's confirm mirror puts the live state in the
//      row, and hot and cold agree again.
//   5. the tool_started commit point (the third writer the batch-5 judge
//      found) writes ONLY durability facts -- the fsynced record, the
//      open_calls mirror, the position -- and never the model/profile
//      columns, on either the row-present or the row-missing (birth) path.
//
// House doctrine: no mock.module -- real index, real hook bus, injected seams.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSessions } from "@extensions/websocket/agent-sessions.ts";
import { create as createSessionLogExtension } from "@extensions/session-log/index.ts";
import {
  syncSessionFromLog,
  getSessionRow,
  closeSessionIndex,
  openSessionIndex,
  OPEN_CALL_KIND,
} from "@core/session/session-index.ts";
import { LOG_SOURCE } from "@core/session/session-log.ts";
import { HOOKS, HookSystem } from "@core/hooks.ts";
import { makeWsMockAgent } from "../mocks/websocket.ts";
import { createMockCore, TMP_PARENT } from "../helpers.ts";

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-model-mirror-hot-cold-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  closeSessionIndex();
  try {
    rmSync(SESSIONS_DIR, { recursive: true, force: true });
  } catch {}
});

describe("hot/cold boundary: stray switch, hot reports it, the row never does", () => {
  it("in-memory metadata follows immediately; the row waits for conversation", async () => {
    const sid = `mirror-sid-${Date.now()}`;
    // A real log with a real row: the cold resume reads THIS.
    writeFileSync(
      join(SESSIONS_DIR, `${sid}.jsonl`),
      [
        JSON.stringify({ ts: "2024-01-01T00:00:00Z", session_id: sid, source: LOG_SOURCE.SESSION_START, content: "", model: "m1" }),
        JSON.stringify({ ts: "2024-01-01T00:00:01Z", session_id: sid, source: LOG_SOURCE.INPUT, content: "hello" }),
      ].join("\n") + "\n",
    );
    await syncSessionFromLog(sid);
    expect(getSessionRow(sid)!.model).toBe("m1");

    // The live agent, captured for the switch. A real HookSystem so the
    // tracker's subscription is real; the mock's plain `model` field stands
    // in for what the Agent setter does (assign, then fire the hook).
    let agent!: ReturnType<typeof makeWsMockAgent>;
    const sessions = new AgentSessions({
      buildAgent: async () => {
        agent = makeWsMockAgent({ sessionId: sid, model: "m1", hooks: new HookSystem() });
        return agent;
      },
      closeChannels: () => {},
      broadcast: () => {},
      reapPendingAuth: () => {},
      channelOpen: () => false,
      hasConnections: () => false,
      sidebarTimer: (cb) => {
        const t = setTimeout(cb, 0);
        return () => clearTimeout(t);
      },
    });
    await sessions.create({ model: "m1", sessionId: sid });

    // The stray switch: dropdown moved, user never chats in this session.
    agent.model = "m2";
    await agent.hooks.notifyHooks(HOOKS.MODEL_CHANGE, { agent: agent as never, oldModel: "m1", newModel: "m2" });

    // HOT: the live report follows the switch at once -- metadata and the
    // sidebar row both say m2. The session IS running on it now.
    expect(sessions.get(sid)!.metadata.model).toBe("m2");
    expect(sessions.list().find((r) => r.id === sid)!.model).toBe("m2");
    // COLD: the durable row never received the stray switch. A resume after
    // restart lands on m1. This divergence is the intended boundary, not a
    // bug to smooth over.
    expect(getSessionRow(sid)!.model).toBe("m1");

    // The boundary resolves when conversation lands: the confirm mirror
    // puts the agent's live state in the row, and hot and cold agree.
    const ext = (await createSessionLogExtension(createMockCore() as never)) as unknown as {
      hooks: Record<string, (p: unknown) => Promise<void>>;
    };
    await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
      message: { role: "user", content: "now confirmed" },
      agent: { sessionId: sid, model: "m2" },
    });
    expect(getSessionRow(sid)!.model).toBe("m2");
    expect(sessions.list().find((r) => r.id === sid)!.model).toBe("m2");
  });
});

describe("the tool_started gate: durability lands, model/profile do not", () => {
  async function sessionLogExtension() {
    return (await createSessionLogExtension(createMockCore() as never)) as unknown as {
      hooks: Record<string, (p: unknown) => Promise<void>>;
    };
  }

  function writeLog(sid: string, entries: Record<string, unknown>[]): void {
    writeFileSync(
      join(SESSIONS_DIR, `${sid}.jsonl`),
      entries
        .map((e) => JSON.stringify({ ts: "2024-01-01T00:00:00Z", session_id: sid, ...e }))
        .join("\n") + "\n",
    );
  }

  function logSources(sid: string): string[] {
    return readFileSync(join(SESSIONS_DIR, `${sid}.jsonl`), "utf-8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { source: string }).source);
  }

  it("R2: mid-turn switch, then tool_started, then the turn ends -- the row keeps the confirmed value", async () => {
    const sid = `mirror-r2-${Date.now()}`;
    // One turn in flight: session_start attests m1/p1; the user input and
    // the assistant reply are the counted entries that landed BEFORE the
    // turn's tool ran (agent.ts ordering). The row derives m1/p1.
    writeLog(sid, [
      { source: LOG_SOURCE.SESSION_START, content: "", model: "m1", profile: "p1" },
      { source: LOG_SOURCE.INPUT, content: "do the thing" },
      { source: LOG_SOURCE.LLM, content: "running a tool" },
    ]);
    await syncSessionFromLog(sid);
    expect(getSessionRow(sid)!.model).toBe("m1");
    expect(getSessionRow(sid)!.profile).toBe("p1");
    const seqBeforeTool = getSessionRow(sid)!.last_seq;

    const ext = await sessionLogExtension();
    // The live agent, post-switch: the dropdown moved mid-turn (the model
    // setter already applied it). The switch records ride the log as audit
    // only -- they sit AFTER the last counted entry, so nothing attests them.
    const liveAgent = { sessionId: sid, model: "m2", profileName: "p2" };
    await ext.hooks[HOOKS.MODEL_CHANGE]!({ agent: { sessionId: sid }, newModel: "m2" });
    await ext.hooks[HOOKS.PROFILE_SWITCH]!({ agent: { sessionId: sid }, fromProfile: "p1", toProfile: "p2" });

    // The turn's tool dispatches after the switch -- the narrow R2 shape --
    // and then the turn ENDS (cancel/crash): no further assistant message,
    // so no confirm mirror ever runs for this turn.
    await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
      toolCallId: "rc-1",
      toolName: "bash",
      input: "echo hi",
      agent: liveAgent,
    });

    // The row keeps the CONFIRMED m1/p1: the unconfirmed switch never
    // reached it, not through tool_started and not through anything else.
    expect(getSessionRow(sid)!.model).toBe("m1");
    expect(getSessionRow(sid)!.profile).toBe("p1");

    // The durability facts are untouched by the gate: the tool_started
    // record rode the log, the open_calls mirror landed, the position moved.
    expect(logSources(sid)).toEqual([
      LOG_SOURCE.SESSION_START,
      LOG_SOURCE.INPUT,
      LOG_SOURCE.LLM,
      LOG_SOURCE.MODEL_CHANGE,
      LOG_SOURCE.PROFILE_SWITCH,
      LOG_SOURCE.TOOL_STARTED,
    ]);
    expect(
      openSessionIndex()
        .query<{ tool_call_id: string; kind: string }, [string]>(
          "SELECT tool_call_id, kind FROM open_calls WHERE session_id = ?",
        )
        .all(sid),
    ).toEqual([{ tool_call_id: "rc-1", kind: OPEN_CALL_KIND.STARTED }]);
    // Position fields moved with the commit point: the declared delta
    // advanced, and size is fresh over the file's current bytes.
    expect(getSessionRow(sid)!.last_seq).toBe(seqBeforeTool + 1);
    expect(getSessionRow(sid)!.size).toBe(statSync(join(SESSIONS_DIR, `${sid}.jsonl`)).size);

    // The loop closes on the next conversation: a later turn's counted
    // entry confirms the live state and the confirm mirror lands m2/p2.
    await ext.hooks[HOOKS.CONTEXT_MESSAGE]!({
      message: { role: "user", content: "next turn" },
      agent: liveAgent,
    });
    expect(getSessionRow(sid)!.model).toBe("m2");
    expect(getSessionRow(sid)!.profile).toBe("p2");
  });

  it("row-missing birth: tool_started derives from the log; the live switch does not stamp over it", async () => {
    const sid = `mirror-r2-birth-${Date.now()}`;
    // Index lost mid-session (the delete-the-index DoD) and a stray switch
    // since: the log's own attestation still says m1/p1, the live agent
    // says m2/p2. The FIRST row-creating commit point is the tool_started.
    writeLog(sid, [
      { source: LOG_SOURCE.SESSION_START, content: "", model: "m1", profile: "p1" },
      { source: LOG_SOURCE.INPUT, content: "hi" },
      { source: LOG_SOURCE.MODEL_CHANGE, content: "", model: "m2" },
    ]);
    expect(getSessionRow(sid)).toBeNull();

    const ext = await sessionLogExtension();
    await ext.hooks[HOOKS.TOOL_BEFORE_EXECUTE]!({
      toolCallId: "rc-2",
      toolName: "bash",
      input: "echo hi",
      agent: { sessionId: sid, model: "m2", profileName: "p2" },
    });

    // Birth derives m1/p1 from the log and nothing overwrites it: the
    // trailing model_change has no counted entry after it, so it does not
    // attest, and the tool_started path no longer writes the columns.
    expect(getSessionRow(sid)!.model).toBe("m1");
    expect(getSessionRow(sid)!.profile).toBe("p1");
    // Durability on the birth path is intact too.
    expect(
      openSessionIndex()
        .query<{ tool_call_id: string }, [string]>(
          "SELECT tool_call_id FROM open_calls WHERE session_id = ?",
        )
        .all(sid),
    ).toEqual([{ tool_call_id: "rc-2" }]);
  });
});