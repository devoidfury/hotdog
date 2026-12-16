// Unit tests for message-routing.ts -- the per-type handlers are driven
// through routeMessage directly (a stub registry, a mock socket) instead of
// the full server, targeting the async error closures the server tests never
// reach: create/fork/listLogs/viewLog/loadLog failures, the AUTH fallback
// paths, plus the profiles handlers. Filesystem faults are real: a chmod-000
// session log rejects readFile (EACCES) exactly as a broken disk would.
//
// Known-uncachable: the deleteSessionLog .catch (session-log swallows every
// unlink error into `false`, so that closure is dead code by construction).

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { TMP_PARENT } from "../mocks/io.ts";
import { join } from "node:path";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import { syncSessionFromLog, closeSessionIndex } from "@core/session/session-index.ts";
import type { AuthMiddleware } from "@extensions/websocket/auth.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs, makeWsMockAgent } from "../mocks/websocket.ts";

function stubRegistry(overrides: Record<string, unknown> = {}): any {
  return {
    get: () => undefined,
    // B3 addition for the kind-aware refusal predicates (a legacy stub predates
    // the row book): no rows to find, so no refusal fires.
    getRow: () => undefined,
    list: () => [],
    size: 0,
    create: async () => ({ sessionId: "new-1", agent: makeWsMockAgent() }),
    newSession: async () => ({ sessionId: "new-1", agent: makeWsMockAgent() }),
    createChannel: () => ({}),
    removeChannel: () => {},
    registerConnection: () => {},
    removePendingAuth: () => {},
    // Direct-send seam: handlers drain the target socket's stream batches
    // before raw ERROR sends; the stub has no batches.
    flushSocket: () => {},
    sendTaskSnapshot: () => {},
    broadcast: () => {},
    broadcastExcept: () => {},
    listProfiles: () => [{ name: "default" }],
    switchProfile: async () => ({ success: true }),
    touch: () => {},
    rename: () => {},
    delete: () => {},
    getSessionManager: () => ({
      isSessionRunning: () => false,
      getBus: () => undefined,
      enqueue: () => {},
      interrupt: () => {},
    }),
    getTaskManager: () => null,
    sttEnabled: false,
    // Per-session accessor (the producers pass the attached session id).
    toolExecLabel: () => "inline",
    sttTarget: null,
    ...overrides,
  } as unknown as any;
}

const authStub = { validateToken: (token: string) => token === "good" } as unknown as AuthMiddleware;
const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;
const coreStub = { completion: undefined } as unknown as CoreContext;

/** Let fire-and-forget .then/.catch chains settle. */
async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

async function send(
  msg: Record<string, unknown>,
  registry: any = stubRegistry(),
  auth: AuthMiddleware | undefined = undefined,
  ws = createWsMockWs(),
): Promise<{ ws: typeof ws; messages: Array<Record<string, unknown>> }> {
  await routeMessage(ws, msg as any, registry, auth, bridgeStub, coreStub);
  await flush();
  return { ws, messages: ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>) };
}

// ── Sessions/logs fixture dir (real files, real faults) ─────────────────────

const TMP = mkdtempSync(join(TMP_PARENT, "hotdog-ws-routing-"));
const VIEW_LOG_ID = "view-img-log";
const VIEW_TOOL_IMG_LOG_ID = "view-tool-img-log";
const VIEW_INPUT_IMG_LOG_ID = "view-input-img-log";
const BROKEN_LOG_ID = "unreadable-log";

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = TMP;
  writeFileSync(
    join(TMP, `${VIEW_LOG_ID}.jsonl`),
    [
      JSON.stringify({
        ts: "2026-10-20T00:00:00Z",
        session_id: VIEW_LOG_ID,
        source: "input",
        content: "with an image",
        images: [{ mimeType: "image/png", data: "aGVsbG8=" }],
      }),
      JSON.stringify({
        ts: "2026-10-20T00:00:01Z",
        session_id: VIEW_LOG_ID,
        source: "llm",
        content: "reply, no image",
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(join(TMP, `${BROKEN_LOG_ID}.jsonl`), '{"unreachable": true}\n');
  writeFileSync(
    join(TMP, `${VIEW_TOOL_IMG_LOG_ID}.jsonl`),
    [
      // Exactly what the session-log writer lands for an image-returning tool.
      JSON.stringify({
        ts: "2026-10-20T00:00:00Z",
        session_id: VIEW_TOOL_IMG_LOG_ID,
        role: "tool",
        source: "tool_result",
        v: 2,
        content: [{ type: "tool-result", tool: "read", status: "success", meta: [], error: null, hint: null, output: "Image: photo.png" }],
        images: [{ type: "image_url", mimeType: "image/png", data: "aGVsbG8=" }],
        tool_call_id: "c1",
        tool_name: "read",
        origin: "tool",
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(TMP, `${VIEW_INPUT_IMG_LOG_ID}.jsonl`),
    [
      // Exactly what the session-log writer lands for an input turn with images.
      JSON.stringify({
        ts: "2026-10-20T00:00:00Z",
        session_id: VIEW_INPUT_IMG_LOG_ID,
        role: "harness",
        source: "input",
        v: 2,
        content: [{ type: "untrusted", text: "what is in this photo?" }],
        images: [{ type: "image_url", mimeType: "image/png", data: "aGVsbG8=" }],
        origin: "harness",
      }),
    ].join("\n") + "\n",
  );
  chmodSync(join(TMP, `${BROKEN_LOG_ID}.jsonl`), 0o000);
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try { chmodSync(join(TMP, `${BROKEN_LOG_ID}.jsonl`), 0o644); } catch {}
  rmSync(TMP, { recursive: true, force: true });
});

describe("routeMessage: profiles handlers", () => {
  it("LIST_PROFILES answers with the registry's profiles", async () => {
    const { messages } = await send({ type: C2S.LIST_PROFILES });
    expect(messages).toEqual([{ type: S2C.PROFILES, profiles: [{ name: "default" }] }]);
  });

  it("SWITCH_PROFILE reports success", async () => {
    const { messages } = await send({ type: C2S.SWITCH_PROFILE, sessionId: "s1", profileName: "coder" });
    expect(messages).toEqual([
      { type: S2C.PROFILE_SWITCHED, sessionId: "s1", profile: "coder", success: true },
    ]);
  });

  it("SWITCH_PROFILE failure carries the reason, or the generic one", async () => {
    const withReason = await send(
      { type: C2S.SWITCH_PROFILE, sessionId: "s1", profileName: "ghost" },
      stubRegistry({ switchProfile: async () => ({ success: false, error: "no such profile" }) }),
    );
    expect(withReason.messages).toEqual([{ type: S2C.ERROR, message: "no such profile" }]);

    const withoutReason = await send(
      { type: C2S.SWITCH_PROFILE, sessionId: "s1", profileName: "ghost" },
      stubRegistry({ switchProfile: async () => ({ success: false }) }),
    );
    expect(withoutReason.messages).toEqual([{ type: S2C.ERROR, message: "Profile switch failed" }]);
  });
});

describe("routeMessage: async error closures", () => {
  it("CREATE_SESSION surfaces an agent-factory failure as ERROR", async () => {
    const { messages } = await send(
      { type: C2S.CREATE_SESSION },
      stubRegistry({ create: async () => { throw new Error("agent factory exploded"); } }),
    );
    expect(messages).toEqual([{ type: S2C.ERROR, message: "agent factory exploded" }]);
  });

  it("/fork failure surfaces as ERROR instead of stranding the socket", async () => {
    const { messages } = await send(
      { type: C2S.COMMAND, sessionId: "s1", command: "/fork 2 continue please" },
      stubRegistry({ fork: async () => { throw new Error("fork source session gone"); } }),
    );
    expect(messages).toEqual([{ type: S2C.ERROR, message: "fork source session gone" }]);
  });

  it("/new failure surfaces as ERROR instead of stranding the socket", async () => {
    const { messages } = await send(
      { type: C2S.COMMAND, sessionId: "s1", command: "/new" },
      stubRegistry({ newSession: async () => { throw new Error("new session failed"); } }),
    );
    expect(messages).toEqual([{ type: S2C.ERROR, message: "new session failed" }]);
  });

  it("LIST_LOGS surfaces a directory read failure as ERROR", async () => {
    // Point the sessions dir at a regular file: readdir rejects (ENOTDIR).
    const fileAsDir = join(TMP, "not-a-dir");
    writeFileSync(fileAsDir, "x\n");
    const prev = process.env.HOTDOG_SESSIONS_DIR;
    process.env.HOTDOG_SESSIONS_DIR = fileAsDir;
    try {
      const { messages } = await send({ type: C2S.LIST_LOGS });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.type).toBe(S2C.ERROR);
    } finally {
      process.env.HOTDOG_SESSIONS_DIR = prev;
    }
  });

  it("VIEW_LOG returns entries, stubbing images and passing image-free entries through", async () => {
    // The cold page ships BYTE-HONEST STUBS, not payloads (the full
    // stub/fetch grammar lives in websocket-log-image-stubs.test.ts).
    const { messages } = await send({ type: C2S.VIEW_LOG, logId: VIEW_LOG_ID });
    expect(messages).toHaveLength(1);
    const viewed = messages[0]!;
    expect(viewed.type).toBe(S2C.LOG_VIEWED);
    expect(viewed.logId).toBe(VIEW_LOG_ID);
    const entries = viewed.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.images).toEqual([
      { mimeType: "image/png", omitted: true, bytes: "aGVsbG8=".length, entryIndex: 0, imageIndex: 0 },
    ]);
    expect(entries[1]!.images).toBeUndefined();
    expect(entries[1]!.content).toBe("reply, no image");
  });

  it("VIEW_LOG retains a TOOL_RESULT entry's images sidecar", async () => {
    // The cold browsed-log path (handlers-logs) reads entry.images the same way
    // replay does: a persisted tool-result image survives to the wire.
    const { messages } = await send({ type: C2S.VIEW_LOG, logId: VIEW_TOOL_IMG_LOG_ID });
    const entries = messages[0]!.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.source).toBe("tool_result");
    // The persisted image survives as a fetch-addressable stub.
    expect(entries[0]!.images).toEqual([
      { mimeType: "image/png", omitted: true, bytes: "aGVsbG8=".length, entryIndex: 0, imageIndex: 0 },
    ]);
    expect(entries[0]!.content).toEqual([
      { type: "tool-result", tool: "read", status: "success", meta: [], error: null, hint: null, output: "Image: photo.png" },
    ]);
  });

  it("VIEW_LOG retains an INPUT entry's images sidecar", async () => {
    // The owner ruling extends persistence to user turns: a browsed log's
    // INPUT entry keeps its images through the same wireImages cap.
    const { messages } = await send({ type: C2S.VIEW_LOG, logId: VIEW_INPUT_IMG_LOG_ID });
    const entries = messages[0]!.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.source).toBe("input");
    // The persisted INPUT image survives as a fetch-addressable stub.
    expect(entries[0]!.images).toEqual([
      { mimeType: "image/png", omitted: true, bytes: "aGVsbG8=".length, entryIndex: 0, imageIndex: 0 },
    ]);
    expect(entries[0]!.content).toEqual([{ type: "untrusted", text: "what is in this photo?" }]);
  });

  it("VIEW_LOG surfaces an unreadable log as ERROR", async () => {
    const { messages } = await send({ type: C2S.VIEW_LOG, logId: BROKEN_LOG_ID });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.type).toBe(S2C.ERROR);
  });

  it("LOAD_LOG surfaces a failed cold-resume attach as ERROR", async () => {
    // The log exists (sessionPath resolves) but is unreadable: the live
    // attach's log read rejects, and the handler's catch answers in-band.
    const { messages } = await send(
      { type: C2S.LOAD_LOG, logId: BROKEN_LOG_ID },
      stubRegistry({ get: () => ({ agent: makeWsMockAgent() }) }),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.type).toBe(S2C.ERROR);
  });

  it("DELETE_LOG reports missing logs instead of failing silently", async () => {
    const { messages } = await send({ type: C2S.DELETE_LOG, logId: "log-never-written" });
    expect(messages).toEqual([{ type: S2C.ERROR, message: "Log log-never-written not found" }]);
  });

  it("DELETE_LOG confirms deletion and broadcasts it", async () => {
    const gone = join(TMP, "delete-me.jsonl");
    writeFileSync(gone, "{}\n");
    const reg = stubRegistry();
    const broadcasted: unknown[] = [];
    reg.broadcast = (m: unknown) => { broadcasted.push(m); };
    const { messages } = await send({ type: C2S.DELETE_LOG, logId: "delete-me" }, reg);
    // Additive membership watermark (list-gen): the delete is a cold-list
    // transition, so the notice stamps gen -- and BOTH sends carry the
    // identical stamp (one bump, one truth).
    expect(messages.length).toBe(1);
    const del = messages[0] as Record<string, unknown>;
    expect(del.type).toBe(S2C.LOG_DELETED);
    expect(del.logId).toBe("delete-me");
    expect(del.gen).toMatch(/^[\da-z]+-\d+$/);
    expect(broadcasted).toEqual([del]);
  });
});

describe("routeMessage: AUTH attach fallbacks", () => {
  function authMsg() {
    return { type: C2S.AUTH, token: "good" };
  }

  it("resume attach failure falls back to a fresh session with the reason", async () => {
    // Live session whose log read rejects: attachResumedSession rejects, the
    // AUTH catch logs it and fallbackAttaches; with no other sessions that
    // means a fresh create, then the honest error after the attach burst.
    const reg = stubRegistry({ get: () => ({ agent: makeWsMockAgent() }) });
    const ws = createWsMockWs();
    ws.resumeSessionId = BROKEN_LOG_ID;
    const { messages } = await send(authMsg(), reg, authStub, ws);

    expect(messages.map((m) => m.type)).toEqual([
      S2C.AUTH_OK,
      S2C.SESSION_CREATED,
      S2C.SESSION_STATE,
      S2C.ERROR,
    ]);
    expect(messages[3]!.message).toBe("Session resume failed.");
  });

  it("most-recent attach failure is logged and leaves the socket silent", async () => {
    // size > 0 routes the post-AUTH attach to the most-recent session, but
    // list() throws: the .catch closure must consume the rejection (an
    // unhandled one fails the test run) without pretending to attach.
    let listCalls = 0;
    const reg = stubRegistry();
    reg.list = () => {
      listCalls++;
      throw new Error("index exploded");
    };
    Object.defineProperty(reg, "size", { get: () => (listCalls === 0 ? 1 : 0) });
    const { ws, messages } = await send(authMsg(), reg, authStub);

    expect(listCalls).toBe(1);
    expect(ws.attachStarted).toBe(true);
    expect(messages.map((m) => m.type)).toEqual([S2C.AUTH_OK]);
  });

  it("AUTH registers the socket and clears pending-auth on a valid token", async () => {
    let registered = false;
    let pendingCleared = false;
    const reg = stubRegistry();
    reg.registerConnection = () => { registered = true; };
    reg.removePendingAuth = () => { pendingCleared = true; };
    const { messages } = await send(authMsg(), reg, authStub);
    expect(registered).toBe(true);
    expect(pendingCleared).toBe(true);
    expect(messages.map((m) => m.type)).toEqual([S2C.AUTH_OK, S2C.SESSION_CREATED, S2C.SESSION_STATE]);
  });

  it("records the toolCallDeltas capability on the validated AUTH (absent = false)", async () => {
    const reg = stubRegistry();
    const attested = createWsMockWs();
    await send({ type: C2S.AUTH, token: "good", toolCallDeltas: true }, reg, authStub, attested);
    expect(attested.toolCallDeltas).toBe(true);
    // An old bundle sends no field: the socket keeps the cumulative posture.
    const legacy = createWsMockWs();
    await send(authMsg(), reg, authStub, legacy);
    expect(legacy.toolCallDeltas).toBe(false);
    // An invalid token never records anything (the answer is AUTH_ERROR).
    const rejected = createWsMockWs();
    const { messages } = await send(
      { type: C2S.AUTH, token: "bad", toolCallDeltas: true },
      reg,
      authStub,
      rejected,
    );
    expect(messages.map((m) => m.type)).toEqual([S2C.AUTH_ERROR]);
    expect(rejected.toolCallDeltas).toBeUndefined();
  });
});

// ── LIST_LOGS sidebar row fields (index-attested model/profile/ctx) ─────────

describe("routeMessage: LIST_LOGS sidebar fields", () => {
  const CTX_LOG_ID = "sidebar-ctx-log";
  const LEGACY_LOG_ID = "sidebar-legacy-log";
  const NOROW_LOG_ID = "sidebar-norow-log";

  const logLine = (over: Record<string, unknown>): string =>
    JSON.stringify({
      ts: "2026-10-20T00:00:00.000Z",
      session_id: "s",
      source: "input",
      content: "hi",
      ...over,
    }) + "\n";

  beforeAll(async () => {
    writeFileSync(
      join(TMP, `${CTX_LOG_ID}.jsonl`),
      [
        logLine({ source: "session_start", content: "", model: "ai365/qwen3.8", profile: "manager" }),
        logLine({}),
        logLine({ source: "token_usage", content: "", totalTokens: 69000, contextWindow: 262144 }),
      ].join(""),
    );
    writeFileSync(join(TMP, `${LEGACY_LOG_ID}.jsonl`), logLine({ content: "ancient" }));
    writeFileSync(join(TMP, `${NOROW_LOG_ID}.jsonl`), logLine({ content: "unreconciled" }));
    // Reconcile only the first two: the third stays a row-less log on purpose.
    await syncSessionFromLog(CTX_LOG_ID);
    await syncSessionFromLog(LEGACY_LOG_ID);
  });

  afterAll(() => {
    // Release the index handle before the file-level afterAll sweeps TMP.
    closeSessionIndex();
  });

  it("adds model/profile/ctxUsed/ctxTotal from the index row (presence)", async () => {
    const { messages } = await send({ type: C2S.LIST_LOGS });
    const listed = messages.find((m) => m.type === S2C.LOGS_LISTED)!;
    const logs = listed.logs as Array<Record<string, unknown>>;
    const row = logs.find((l) => l.id === CTX_LOG_ID)!;
    expect(row.state).toBe("idle");
    expect(row.model).toBe("ai365/qwen3.8");
    expect(row.profile).toBe("manager");
    expect(row.ctxUsed).toBe(69000);
    expect(row.ctxTotal).toBe(262144);
    expect(row.messageCount).toBeGreaterThan(0);
    expect(typeof row.createdAt).toBe("number");
  });

  it("legacy logs attest no model/profile/ctx: the keys are omitted, not null", async () => {
    const { messages } = await send({ type: C2S.LIST_LOGS });
    const listed = messages.find((m) => m.type === S2C.LOGS_LISTED)!;
    const logs = listed.logs as Array<Record<string, unknown>>;
    const legacy = logs.find((l) => l.id === LEGACY_LOG_ID)!;
    expect(legacy.state).toBe("idle");
    expect("model" in legacy).toBe(false);
    expect("profile" in legacy).toBe(false);
    expect("ctxUsed" in legacy).toBe(false);
    expect("ctxTotal" in legacy).toBe(false);
  });

  it("a log without an index row keeps the pre-existing payload untouched", async () => {
    const { messages } = await send({ type: C2S.LIST_LOGS });
    const listed = messages.find((m) => m.type === S2C.LOGS_LISTED)!;
    const logs = listed.logs as Array<Record<string, unknown>>;
    const norow = logs.find((l) => l.id === NOROW_LOG_ID)!;
    expect("state" in norow).toBe(false);
    expect("model" in norow).toBe(false);
    expect("ctxUsed" in norow).toBe(false);
    // The dir-scan fields stay put.
    expect(norow.messageCount).toBe(1);
  });
});

// ── SEARCH_LOGS (full-text scan across all session logs) ────────────────────

describe("routeMessage: searchLogs", () => {
  const SEARCH_ID = "search-target-log";
  const OTHER_ID = "search-other-log";
  const UNIQUE = "zxyquantumneedle"; // never appears in any other fixture

  const logLine = (over: Record<string, unknown>): string =>
    JSON.stringify({
      ts: "2026-10-20T00:00:00.000Z",
      session_id: "s",
      source: "input",
      content: "hi",
      ...over,
    }) + "\n";

  beforeAll(() => {
    writeFileSync(
      join(TMP, `${SEARCH_ID}.jsonl`),
      [
        // Two searchable matches: a user message and the assistant reply.
        logLine({ source: "input", content: `the ${UNIQUE} appears here` }),
        logLine({ source: "llm", content: `the reply repeats the ${UNIQUE} once` }),
        // NOT searchable: tool_result content, tool-call args, and reasoning.
        logLine({ source: "tool_result", content: `tool echo ${UNIQUE} must not match` }),
        logLine({
          source: "llm",
          content: "clean reply",
          reasoning_content: `reasoning ${UNIQUE} must not match`,
          tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: `{"path":"/tmp/${UNIQUE}-arg"}` } }],
        }),
      ].join(""),
    );
    writeFileSync(join(TMP, `${OTHER_ID}.jsonl`), logLine({ content: "nothing relevant" }));
  });

  it("empty / whitespace query answers an empty result set without scanning", async () => {
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: "   ", requestId: 7 });
    const reply = messages.find((m) => m.type === S2C.SEARCH_RESULTS)!;
    expect(reply.query).toBe("");
    expect(reply.results).toEqual([]);
    expect(reply.requestId).toBe(7);
  });

  it("matches user + assistant text only, counting every occurrence", async () => {
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: UNIQUE, requestId: 1 });
    const reply = messages.find((m) => m.type === S2C.SEARCH_RESULTS)!;
    const hits = reply.results as Array<Record<string, unknown>>;
    const hit = hits.find((h) => h.logId === SEARCH_ID)!;
    // Exactly the two conversation matches; tool result, tool args and
    // reasoning are excluded from the corpus.
    expect(hit.matchCount).toBe(2);
    expect((hit.snippets as string[]).length).toBe(2);
    expect(hit.live).toBe(false);
    for (const s of hit.snippets as string[]) {
      expect(s.toLowerCase()).toContain(UNIQUE);
    }
    // The excluded surfaces never leak into a snippet.
    const joined = (hit.snippets as string[]).join("\n");
    expect(joined).not.toContain("tool echo");
    expect(joined).not.toContain("-arg");
  });

  it("matching is case-insensitive", async () => {
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: UNIQUE.toUpperCase() });
    const hits = (messages.find((m) => m.type === S2C.SEARCH_RESULTS)!.results) as Array<Record<string, unknown>>;
    expect(hits.some((h) => h.logId === SEARCH_ID)).toBe(true);
  });

  it("a log with no match is absent from the result set", async () => {
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: UNIQUE });
    const hits = (messages.find((m) => m.type === S2C.SEARCH_RESULTS)!.results) as Array<Record<string, unknown>>;
    expect(hits.some((h) => h.logId === OTHER_ID)).toBe(false);
  });

  it("flags a hit whose id is a live session", async () => {
    const registry = stubRegistry({ list: () => [{ id: SEARCH_ID }] });
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: UNIQUE }, registry);
    const hits = (messages.find((m) => m.type === S2C.SEARCH_RESULTS)!.results) as Array<Record<string, unknown>>;
    expect(hits.find((h) => h.logId === SEARCH_ID)!.live).toBe(true);
  });

  it("does NOT match tool-call args or reasoning", async () => {
    const ARGS_ID = "search-exclude-log";
    writeFileSync(
      join(TMP, `${ARGS_ID}.jsonl`),
      logLine({
        source: "llm",
        content: "no needle in the visible text",
        reasoning_content: `hidden ${UNIQUE} in reasoning`,
        tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: `{"path":"/tmp/${UNIQUE}-file"}` } }],
      }),
    );
    const { messages } = await send({ type: C2S.SEARCH_LOGS, query: UNIQUE });
    const hits = (messages.find((m) => m.type === S2C.SEARCH_RESULTS)!.results) as Array<Record<string, unknown>>;
    expect(hits.some((h) => h.logId === ARGS_ID)).toBe(false);
  });
});
