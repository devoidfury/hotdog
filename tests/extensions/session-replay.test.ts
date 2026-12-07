// Tests for session restoration and replay — replayEntriesIntoContext, readSessionEntries, sessionExists.
// Merged from session-replay.test.ts + session-restoration.test.ts to reduce duplication.

import { test, expect, beforeAll, afterAll } from "bun:test";
import {
  conversationContent,
  replayEntriesIntoContext,
  readSessionEntries,
  sessionExists,
  LOG_SOURCE,
} from "@core/session/session-log.ts";
import type { LogEntry } from "@core/session/session-log.ts";
import { TestSessionLog, TMP_PARENT } from "../mocks/io.ts";
import { Message } from "@core/context/message.ts";
import { MessageLog } from "@core/context/message-log.ts";
import { INTERRUPTED_TOOL_RESULT } from "@core/context/repair.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// Use an isolated temp directory (via HOTDOG_SESSIONS_DIR) so tests never
// write into the user's real ~/.cache/hotdog/sessions.
const TEST_SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-sessions-replay-"));

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = TEST_SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try { rmSync(TEST_SESSIONS_DIR, { recursive: true, force: true }); } catch {}
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function uniqueSessionId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function setupSessionDir() {
  mkdirSync(TEST_SESSIONS_DIR, { recursive: true });
}

function cleanupSession(sessionId: string) {
  const testFile = join(TEST_SESSIONS_DIR, `${sessionId}.jsonl`);
  try { rmSync(testFile); } catch { /* ignore */ }
}

function createMockAgent(sessionId?: string) {
  const log = new MessageLog();
  let _isRestoring = false;
  const agent = {
    _log: log,
    _sessionId: sessionId || crypto.randomUUID(),
    _systemPrompt: null,
    _iterationCount: 0,
    get log() { return log; },
    get sessionId() { return this._sessionId; },
    get isRestoring() { return _isRestoring; },
    set isRestoring(v: boolean) { _isRestoring = v; },
    ensureSystemPrompt: () => {},
    addMessage(msg: any) { log.push(msg); },
  };
  return agent;
}

// ── replayEntriesIntoContext behavior ───────────────────────────────────────

test("replayEntriesIntoContext replays user and assistant messages", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Hello" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Hi there" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "How are you?" },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.LLM, content: "I'm fine" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(4);
  expect(agent.log.length).toBe(4);
  expect(agent.log.at(0)!.content).toBe("Hello");
  expect(agent.log.at(1)!.content).toBe("Hi there");
  expect(agent.log.at(2)!.content).toBe("How are you?");
  expect(agent.log.at(3)!.content).toBe("I'm fine");
});

test("replayEntriesIntoContext skips system prompt entries", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SYSTEM_PROMPT, content: "You are a helpful assistant" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Hello" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Hi" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(2);
  expect(agent.log.length).toBe(2);
  expect(agent.log.at(0)!.content).toBe("Hello");
  expect(agent.log.at(1)!.content).toBe("Hi");
});

test("replayEntriesIntoContext skips reset entries", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Before reset" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.RESET, content: "" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.LLM, content: "After reset" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(2);
  expect(agent.log.length).toBe(2);
  expect(agent.log.at(0)!.content).toBe("Before reset");
  expect(agent.log.at(1)!.content).toBe("After reset");
});

test("replayEntriesIntoContext handles tool calls in assistant messages", () => {
  const agent = createMockAgent();
  const toolCalls = [{ id: "tc_1", type: "function", function: { name: "bash", arguments: "ls" } }];
  const entries: LogEntry[] = [{
    ts: "2024-01-01T00:00:00Z",
    session_id: "test",
    source: LOG_SOURCE.LLM,
    content: "Let me check",
    tool_calls: toolCalls,
    reasoning_content: "I should list files",
  }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  // The assistant is replayed, and repair synthesizes a result for the
  // dangling call (a crash left no tool_result entry behind it).
  expect(replayed).toBe(2);
  expect(agent.log.at(0)!.role).toBe("assistant");
  expect(agent.log.at(0)!.reasoningContent).toBe("I should list files");
  expect(agent.log.at(0)!.toolCalls).toEqual(toolCalls);
  expect(agent.log.at(1)!.role).toBe("tool");
  expect(agent.log.at(1)!.toolCallId).toBe("tc_1");
  expect(agent.log.at(1)!.content).toBe(INTERRUPTED_TOOL_RESULT);
});

test("replayEntriesIntoContext handles tool result entries", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    {
      ts: "2024-01-01T00:00:00Z",
      session_id: "test",
      source: LOG_SOURCE.LLM,
      content: "Let me check",
      tool_calls: [{ id: "tc_1", type: "function", function: { name: "bash", arguments: "ls" } }],
    },
    {
      ts: "2024-01-01T00:00:01Z",
      session_id: "test",
      source: LOG_SOURCE.TOOL_RESULT,
      content: "<output>done</output>",
      tool_call_id: "tc_1",
      tool_name: "bash",
    },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  // Both replay; the matching result satisfies the call so nothing is synthesized.
  expect(replayed).toBe(2);
  expect(agent.log.at(0)!.role).toBe("assistant");
  expect(agent.log.at(1)!.role).toBe("tool");
  expect(agent.log.at(1)!.content).toBe("<output>done</output>");
  expect(agent.log.at(1)!.toolCallId).toBe("tc_1");
});

test("replayEntriesIntoContext replays a TOOL_RESULT images sidecar into no provider context", () => {
  // The display sidecar must not leak into rebuilt model context on resume:
  // the TOOL_RESULT replay case (and compaction around it) stays as-is.
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    {
      ts: "2024-01-01T00:00:00Z",
      session_id: "test",
      source: LOG_SOURCE.LLM,
      content: "reading",
      tool_calls: [{ id: "tc_1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    {
      ts: "2024-01-01T00:00:01Z",
      session_id: "test",
      source: LOG_SOURCE.TOOL_RESULT,
      content: "Image: photo.png",
      tool_call_id: "tc_1",
      tool_name: "read",
      origin: "tool",
      images: [{ type: "image_url", mimeType: "image/png", data: "aGVsbG8=" }],
    },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(2);
  const msg = agent.log.at(1)!;
  expect(msg.role).toBe("tool");
  expect(msg.content).toBe("Image: photo.png");
  expect(msg.images).toBeUndefined();
});

test("replayEntriesIntoContext handles compaction entries as harness messages", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [{
    ts: "2024-01-01T00:00:00Z",
    session_id: "test",
    source: LOG_SOURCE.COMPACTION,
    content: "<system-notice>[Compacted 5 messages]\n\nUser asked about JS, assistant explained closures.</system-notice>",
  }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.role).toBe("harness");
  expect(agent.log.at(0)!.source).toBe("harness");
  expect(agent.log.at(0)!.content).toContain("[Compacted 5 messages]");
});

test("replayEntriesIntoContext restores harness provenance from origin", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Task result", origin: "harness" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Reply to task result", origin: "harness" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Normal user input" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(3);
  // Harness origin survives the round-trip: role "harness" plus the mangle
  // exemption the wire serializer applies to it.
  expect(agent.log.at(0)!.role).toBe("harness");
  expect(agent.log.at(0)!.source).toBe("harness");
  expect(agent.log.at(1)!.role).toBe("harness");
  expect(agent.log.at(1)!.source).toBe("harness");
  // Entries without origin stay untagged (and keep their channel role).
  expect(agent.log.at(2)!.role).toBe("user");
  expect(agent.log.at(2)!.source).toBeUndefined();
});

test("replayEntriesIntoContext restores model provenance on LLM entries", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Model reply", origin: "model" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Untagged legacy reply" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Bad origin", origin: "admin" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(3);
  expect(agent.log.at(0)!.source).toBe("model");
  // Legacy entries without origin stay untagged.
  expect(agent.log.at(1)!.source).toBeUndefined();
  // Unknown origins are dropped (never trusted).
  expect(agent.log.at(2)!.source).toBeUndefined();
});

test("replayEntriesIntoContext replays compaction entries with harness provenance", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [{
    ts: "2024-01-01T00:00:00Z",
    session_id: "test",
    source: LOG_SOURCE.COMPACTION,
    content: "[Compacted 5 messages]\nSummary here.",
  }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.role).toBe("harness");
  expect(agent.log.at(0)!.source).toBe("harness");
});

test("replayEntriesIntoContext restores untrusted parts raw (mangling is a wire concern)", () => {
  const agent = createMockAgent();
  const summaryTag = "previous-context-summary";
  const entries: LogEntry[] = [
    {
      ts: "2024-01-01T00:00:00Z",
      session_id: "test",
      source: LOG_SOURCE.COMPACTION,
      content: [
        { type: "text", text: `<${summaryTag}>` },
        { type: "untrusted", text: `raw summary with <${summaryTag}> inside` },
        { type: "text", text: `</${summaryTag}>` },
      ],
      origin: "harness",
    },
    {
      ts: "2024-01-01T00:00:01Z",
      session_id: "test",
      source: LOG_SOURCE.INPUT,
      content: [
        { type: "text", text: "[Task t1 completed]\n" },
        { type: "untrusted", text: "raw task result" },
      ],
      origin: "harness",
    },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(2);

  // The parts structure survives the round-trip untouched: no escaping on
  // disk or in the restored context. The wire serializer mangles the
  // `untrusted` parts (with the current session's mangler) at request time.
  const [compaction, taskResult] = [agent.log.at(0)!, agent.log.at(1)!];
  expect(compaction.role).toBe("harness");
  expect(compaction.source).toBe("harness");
  expect(compaction.content).toEqual(conversationContent(entries[0]!));

  expect(taskResult.role).toBe("harness");
  expect(taskResult.source).toBe("harness");
  expect(taskResult.content).toEqual(conversationContent(entries[1]!));
  // Display form flattens the raw parts.
  expect(taskResult.getTextContent()).toContain("raw task result");
});

test("replayEntriesIntoContext handles PROMPT source as user messages", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [{ ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.PROMPT, content: "Prompt template rendered content" }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.role).toBe("user");
  expect(agent.log.at(0)!.content).toBe("Prompt template rendered content");
});

// ── Images ──────────────────────────────────────────────────────────────────

test("replayEntriesIntoContext preserves images in user messages", () => {
  // The resume-semantics ruling (owner decision): persisted INPUT images are
  // CONTEXT-VISIBLE -- the rebuilt message hands them back to the model,
  // exactly like the live session did.
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "What is this?", images: [{ type: "image_url", mimeType: "image/png", data: "abc" }] },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.images).toEqual([
    { type: "image_url", mimeType: "image/png", data: "abc" },
  ]);
});

test("replayEntriesIntoContext leaves images undefined for an imageless INPUT entry", () => {
  // Byte-identity holds in the other direction too: imageless replay rebuilds
  // the exact pre-sidecar Message (no empty array, no null).
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "plain text" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.images).toBeUndefined();
});

test("replayEntriesIntoContext handles multiple images", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    {
      ts: "2024-01-01T00:00:00Z",
      session_id: "test",
      source: LOG_SOURCE.INPUT,
      content: "Compare these",
      images: [
        { type: "image_url", mimeType: "image/png", data: "img1" },
        { type: "image_url", mimeType: "image/jpeg", data: "img2" },
      ],
    },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.images!.length).toBe(2);
  expect(agent.log.at(0)!.images![0]!.mimeType).toBe("image/png");
  expect(agent.log.at(0)!.images![1]!.mimeType).toBe("image/jpeg");
});

test("replayEntriesIntoContext handles PROMPT source with images", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.PROMPT, content: "Template with image", images: [{ type: "image_url", mimeType: "image/webp", data: "webpimg" }] },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.role).toBe("user");
  expect(agent.log.at(0)!.images).toEqual([
    { type: "image_url", mimeType: "image/webp", data: "webpimg" },
  ]);
});

test("replayed message getTextContent returns text without images", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "What is this?", images: [{ type: "image_url", mimeType: "image/png", data: "abc" }] },
  ];

  replayEntriesIntoContext(agent, entries);
  expect(agent.log.at(0)!.getTextContent()).toBe("What is this?");
});

test("replayEntriesIntoContext handles mixed entry types", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Hello" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Hi there" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.TOOL_RESULT, content: "result", tool_call_id: "tc_1" },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Next" },
    {
      ts: "2024-01-01T00:00:04Z",
      session_id: "test",
      source: LOG_SOURCE.LLM,
      content: "Done",
      tool_calls: [{ id: "tc_2", type: "function", function: { name: "read", arguments: "file.txt" } }],
    },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  // The orphan tc_1 result (no matching call) is dropped; the dangling tc_2
  // call gets a synthesized result. Net: still 5 messages, reordered shape.
  expect(replayed).toBe(5);
  expect(agent.log.length).toBe(5);
  expect(agent.log.at(0)!.role).toBe("user");
  expect(agent.log.at(1)!.role).toBe("assistant");
  expect(agent.log.at(2)!.role).toBe("user");
  expect(agent.log.at(3)!.role).toBe("assistant");
  expect(agent.log.at(3)!.toolCalls).toEqual([
    { id: "tc_2", type: "function", function: { name: "read", arguments: "file.txt" } },
  ]);
  expect(agent.log.at(4)!.role).toBe("tool");
  expect(agent.log.at(4)!.toolCallId).toBe("tc_2");
  expect(agent.log.at(4)!.content).toBe(INTERRUPTED_TOOL_RESULT);
});

test("replayEntriesIntoContext returns 0 for empty entries", () => {
  const agent = createMockAgent();
  expect(replayEntriesIntoContext(agent, [])).toEqual({ replayed: 0, pendingQuestions: [], profile: null, openTurn: false });
  expect(agent.log.length).toBe(0);
});

test("replayEntriesIntoContext handles null/undefined entries", () => {
  const agent = createMockAgent();
  expect(replayEntriesIntoContext(agent, null as any)).toEqual({ replayed: 0, pendingQuestions: [], profile: null, openTurn: false });
  expect(replayEntriesIntoContext(agent, undefined as any)).toEqual({ replayed: 0, pendingQuestions: [], profile: null, openTurn: false });
});

test("replayEntriesIntoContext handles assistant without reasoning or tool_calls", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [{ ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Simple response" }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.at(0)!.content).toBe("Simple response");
  expect(agent.log.at(0)!.reasoningContent).toBe(null);
  expect(agent.log.at(0)!.toolCalls).toBe(null);
});

test("replayEntriesIntoContext drops an orphan tool result (no matching call)", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [{ ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.TOOL_RESULT, content: "no id" }];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  // A tool result with no matching call is a guaranteed 400 on strict
  // backends, so repair drops it at replay time.
  expect(replayed).toBe(0);
  expect(agent.log.length).toBe(0);
});

test("bridge: compacted-then-replayed session repairs with zero changes", () => {
  // Compaction backs its boundary up so the kept window never starts with an
  // orphan tool message (compaction/utils.ts). That context is wire-valid, so
  // replay repair must be a strict no-op: nothing synthesized, nothing dropped.
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.COMPACTION, content: "[Compacted 12 messages]\n\nEarlier work..." },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Now check the file" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Reading it.", tool_calls: [{ id: "tc_1", type: "function", function: { name: "read", arguments: "file.txt" } }] },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.TOOL_RESULT, content: "<output>contents</output>", tool_call_id: "tc_1", tool_name: "read" },
    { ts: "2024-01-01T00:00:04Z", session_id: "test", source: LOG_SOURCE.LLM, content: "The file says done." },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(5);
  expect(agent.log.length).toBe(5);
  // No synthesized results anywhere.
  for (const m of agent.log.getAll()) {
    expect(m.content).not.toBe(INTERRUPTED_TOOL_RESULT);
  }
  // Order and roles preserved exactly.
  expect(agent.log.getAll().map((m) => m.role)).toEqual(["harness", "user", "assistant", "tool", "assistant"]);
});

test("replayEntriesIntoContext skips unknown source types", () => {
  const agent = createMockAgent();
  const entries = [
    { source: LOG_SOURCE.INPUT, content: "Hello" },
    { source: "unknown_source", content: "skip me" },
    { source: LOG_SOURCE.LLM, content: "World" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries as any);
  expect(replayed).toBe(2);
  expect(agent.log.length).toBe(2);
});

// ── Full session restoration round-trips ───────────────────────────────────

test("Session restoration: full round-trip with INPUT, LLM, and TOOL_RESULT entries", async () => {
  const sessionId = uniqueSessionId("restore-full");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("What is 2+2?");
    await log.writeAssistant(
      "Let me calculate that.",
      [{ id: "tc_1", type: "function", function: { name: "bash", arguments: "echo 4" } }],
      "I should use bash to calculate",
    );
    await log.writeToolResult("<output>4</output>", "tc_1", "bash");
    await log.writeAssistant("The answer is 4.");

    expect(await sessionExists(sessionId)).toBe(true);

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(4);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(4);
    expect(agent.log.length).toBe(4);

    expect(agent.log.at(0)!.content).toBe("What is 2+2?");
    expect(agent.log.at(1)!.content).toBe("Let me calculate that.");
    expect(agent.log.at(1)!.toolCalls).toEqual([
      { id: "tc_1", type: "function", function: { name: "bash", arguments: "echo 4" } },
    ]);
    expect(agent.log.at(1)!.reasoningContent).toBe("I should use bash to calculate");
    expect(agent.log.at(2)!.content).toBe("<output>4</output>");
    expect(agent.log.at(2)!.toolCallId).toBe("tc_1");
    expect(agent.log.at(3)!.content).toBe("The answer is 4.");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: successive one-shot prompts resume correctly", async () => {
  const sessionId = uniqueSessionId("restore-successive");
  setupSessionDir();

  try {
    const log1 = new TestSessionLog(sessionId);
    await log1.writeInput("Hello, world!");
    await log1.writeAssistant("Hello! How can I help you today?");

    const log2 = new TestSessionLog(sessionId);
    await log2.writeInput("What's the weather?");
    await log2.writeAssistant("I don't have access to weather data.");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(4);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(4);

    expect(agent.log.at(0)!.content).toBe("Hello, world!");
    expect(agent.log.at(1)!.content).toBe("Hello! How can I help you today?");
    expect(agent.log.at(2)!.content).toBe("What's the weather?");
    expect(agent.log.at(3)!.content).toBe("I don't have access to weather data.");

    // Simulate third prompt being added
    agent.addMessage(new Message({ content: "Tell me a joke." }));
    agent.addMessage(new Message({
      role: "assistant",
      content: "Why did the chicken cross the road? To get to the other side!",
    }));
    expect(agent.log.length).toBe(6);
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: _isRestoring flag prevents duplicate log writes", async () => {
  const sessionId = uniqueSessionId("restore-flag");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("First message");
    await log.writeAssistant("First response");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(2);

    const agent = createMockAgent(sessionId);
    agent.isRestoring = true;
    const { replayed } = replayEntriesIntoContext(agent, entries);
    agent.isRestoring = false;

    expect(replayed).toBe(2);
    expect(agent.log.length).toBe(2);
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: handles session with reset marker", async () => {
  const sessionId = uniqueSessionId("restore-reset");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("Before reset");
    await log.writeReset();
    await log.writeInput("After reset");
    await log.writeAssistant("Response after reset");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(2);
    expect(entries[0]!.source).toBe(LOG_SOURCE.INPUT);
    expect(entries[0]!.content).toBe("After reset");

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(2);
    expect(agent.log.at(0)!.content).toBe("After reset");
    expect(agent.log.at(1)!.content).toBe("Response after reset");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: handles session with compaction entries", async () => {
  const sessionId = uniqueSessionId("restore-compaction");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("Question 1");
    await log.writeAssistant("Answer 1");
    await log.writeCompaction(5, "Summary of conversation about JavaScript");
    await log.writeInput("Question 2");
    await log.writeAssistant("Answer 2");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(5);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(5);
    expect(agent.log.at(0)!.content).toBe("Question 1");
    expect(agent.log.at(1)!.content).toBe("Answer 1");
    expect(agent.log.at(2)!.role).toBe("harness");
    expect(agent.log.at(2)!.content).toContain("Summary of conversation");
    expect(agent.log.at(3)!.content).toBe("Question 2");
    expect(agent.log.at(4)!.content).toBe("Answer 2");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: handles empty/non-existent session gracefully", async () => {
  const sessionId = uniqueSessionId("restore-empty");
  setupSessionDir();

  try {
    expect(await sessionExists(sessionId)).toBe(false);

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(0);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(0);
    expect(agent.log.length).toBe(0);
  } finally {
    cleanupSession(sessionId);
  }
});

test("replayEntriesIntoContext emits token_usage events when the agent has emitOutput", () => {
  const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];
  const agent = {
    addMessage: () => {},
    emitOutput: (type: string, data: Record<string, unknown>) => emitted.push({ type, data }),
  };
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Hello" },
    {
      ts: "2024-01-01T00:00:01Z",
      session_id: "test",
      source: LOG_SOURCE.TOKEN_USAGE,
      content: "",
      sessionPromptTokens: 100,
      sessionCachedTokens: 50,
      sessionCompletionTokens: 200,
      sessionTotalTokens: 350,
      turns: 3,
      promptTokens: 100,
      cachedTokens: 50,
      completionTokens: 200,
      totalTokens: 350,
      contextWindow: 128000,
    },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.LLM, content: "Hi" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(2); // input + llm; token_usage is emitted, not counted as a message
  expect(emitted).toHaveLength(1);
  expect(emitted[0]!.type).toBe("token_usage");
  expect(emitted[0]!.data.promptTokens).toBe(100);
  expect(emitted[0]!.data.cachedTokens).toBe(50);
  expect(emitted[0]!.data.completionTokens).toBe(200);
  expect(emitted[0]!.data.totalTokens).toBe(350);
  expect(emitted[0]!.data.contextWindow).toBe(128000);
});

test("replayEntriesIntoContext silently ignores token_usage when agent has no emitOutput", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.TOKEN_USAGE, content: "" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "Hello" },
  ];

  const { replayed } = replayEntriesIntoContext(agent, entries);
  expect(replayed).toBe(1);
  expect(agent.log.length).toBe(1);
  expect(agent.log.at(0)!.content).toBe("Hello");
});

test("Session restoration: preserves reasoning content in assistant messages", async () => {
  const sessionId = uniqueSessionId("restore-reasoning");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeAssistant(
      "I think the answer is 42.",
      null,
      "First I need to understand the question. Then I'll reason through it step by step. The answer should be 42.",
    );

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(1);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(1);
    expect(agent.log.at(0)!.reasoningContent).toBe(
      "First I need to understand the question. Then I'll reason through it step by step. The answer should be 42.",
    );
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: preserves tool calls in assistant messages", async () => {
  const sessionId = uniqueSessionId("restore-tool-calls");
  setupSessionDir();

  try {
    const toolCalls = [
      { id: "tc_1", type: "function", function: { name: "read", arguments: "file.txt" } },
      { id: "tc_2", type: "function", function: { name: "grep", arguments: "pattern file.txt" } },
    ];

    const log = new TestSessionLog(sessionId);
    await log.writeAssistant("Let me check the files.", toolCalls);
    await log.writeToolResult("<output>file contents</output>", "tc_1", "read");
    await log.writeToolResult("<output>matches</output>", "tc_2", "grep");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(3);
    expect(entries[0]!.tool_calls).toEqual(toolCalls);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    // Both results satisfy the calls, so nothing is synthesized or dropped.
    expect(replayed).toBe(3);
    expect(agent.log.at(0)!.toolCalls).toEqual(toolCalls);
    expect(agent.log.at(1)!.toolCallId).toBe("tc_1");
    expect(agent.log.at(2)!.toolCallId).toBe("tc_2");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: tool result entries preserve tool_call_id", async () => {
  const sessionId = uniqueSessionId("restore-tool-result");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeAssistant("Let me read the file.", [
      { id: "tc_1", type: "function", function: { name: "read", arguments: "file.txt" } },
    ]);
    await log.writeToolResult("<output>file contents</output>", "tc_1", "read");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(2);
    expect(entries[1]!.tool_call_id).toBe("tc_1");
    expect((entries[1]! as any).tool_name).toBe("read");

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(2);
    expect(agent.log.at(1)!.toolCallId).toBe("tc_1");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: handles mixed entry types in correct order", async () => {
  const sessionId = uniqueSessionId("restore-mixed");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("Hello");
    await log.writeAssistant("Hi there!");
    await log.writeInput("Can you read file.txt?");
    await log.writeAssistant("Sure, let me read it.", [
      { id: "tc_1", type: "function", function: { name: "read", arguments: "file.txt" } },
    ]);
    await log.writeToolResult("<output>File contents here</output>", "tc_1", "read");
    await log.writeAssistant("Here's what I found in file.txt: File contents here");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(6);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(6);

    expect(agent.log.at(0)!.role).toBe("user");
    expect(agent.log.at(1)!.role).toBe("assistant");
    expect(agent.log.at(2)!.role).toBe("user");
    expect(agent.log.at(3)!.role).toBe("assistant");
    expect(agent.log.at(4)!.role).toBe("tool");
    expect(agent.log.at(5)!.role).toBe("assistant");
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: skip system prompt entries, regenerate dynamically", async () => {
  const sessionId = uniqueSessionId("restore-system-skip");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("Hello");
    await log.writeAssistant("Hi!");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(2);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(2);
    expect(agent.log.length).toBe(2);
  } finally {
    cleanupSession(sessionId);
  }
});

test("Session restoration: multiple successive runs maintain consistent context", async () => {
  const sessionId = uniqueSessionId("restore-multiple");
  setupSessionDir();

  try {
    const log1 = new TestSessionLog(sessionId);
    await log1.writeInput("Run 1: Hello");
    await log1.writeAssistant("Run 1: Hi there!");

    const log2 = new TestSessionLog(sessionId);
    await log2.writeInput("Run 2: How are you?");
    await log2.writeAssistant("Run 2: I'm doing well!");

    const log3 = new TestSessionLog(sessionId);
    await log3.writeInput("Run 3: Goodbye");
    await log3.writeAssistant("Run 3: See you later!");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(6);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(6);

    expect(agent.log.at(0)!.content).toBe("Run 1: Hello");
    expect(agent.log.at(1)!.content).toBe("Run 1: Hi there!");
    expect(agent.log.at(2)!.content).toBe("Run 2: How are you?");
    expect(agent.log.at(3)!.content).toBe("Run 2: I'm doing well!");
    expect(agent.log.at(4)!.content).toBe("Run 3: Goodbye");
    expect(agent.log.at(5)!.content).toBe("Run 3: See you later!");
  } finally {
    cleanupSession(sessionId);
  }
});

test("replayEntriesIntoContext round-trip with readSessionEntries", async () => {
  const sessionId = uniqueSessionId("restore-roundtrip");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("Hello");
    await log.writeAssistant("Hi there");
    await log.writeToolResult("<output>done</output>", "tc_1", "bash");
    await log.writeInput("Next question");
    await log.writeAssistant("Answer", [
      { id: "tc_2", type: "function", function: { name: "read", arguments: "file.txt" } },
    ], "Reasoning");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(5);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    // The orphan tc_1 result is dropped; the dangling tc_2 call is synthesized.
    // 5 in, 5 out (one removed, one added).
    expect(replayed).toBe(5);

    expect(agent.log.at(0)!.content).toBe("Hello");
    expect(agent.log.at(1)!.content).toBe("Hi there");
    expect(agent.log.at(2)!.role).toBe("user");
    expect(agent.log.at(2)!.content).toBe("Next question");
    expect(agent.log.at(3)!.content).toBe("Answer");
    expect(agent.log.at(3)!.reasoningContent).toBe("Reasoning");
    expect(agent.log.at(3)!.toolCalls).toEqual([
      { id: "tc_2", type: "function", function: { name: "read", arguments: "file.txt" } },
    ]);
    expect(agent.log.at(4)!.role).toBe("tool");
    expect(agent.log.at(4)!.toolCallId).toBe("tc_2");
    expect(agent.log.at(4)!.content).toBe(INTERRUPTED_TOOL_RESULT);
  } finally {
    cleanupSession(sessionId);
  }
});

test("replayEntriesIntoContext round-trip with reset", async () => {
  const sessionId = uniqueSessionId("restore-reset-roundtrip");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("before reset");
    await log.writeReset();
    await log.writeInput("after reset");
    await log.writeAssistant("response");

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(2);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(2);
    expect(agent.log.at(0)!.content).toBe("after reset");
    expect(agent.log.at(1)!.content).toBe("response");
  } finally {
    cleanupSession(sessionId);
  }
});

test("replayEntriesIntoContext with only reset entries returns 0", async () => {
  const sessionId = uniqueSessionId("restore-only-reset");
  setupSessionDir();

  try {
    const log = new TestSessionLog(sessionId);
    await log.writeInput("before");
    await log.writeReset();

    const entries = await readSessionEntries(sessionId);
    expect(entries.length).toBe(0);

    const agent = createMockAgent(sessionId);
    const { replayed } = replayEntriesIntoContext(agent, entries);
    expect(replayed).toBe(0);
    expect(agent.log.length).toBe(0);
  } finally {
    cleanupSession(sessionId);
  }
});

test("replayEntriesIntoContext returns null profile when no profile entries exist", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "hi" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBeNull();
});

test("replayEntriesIntoContext returns SESSION_START profile", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SESSION_START, content: "", profile: "coder" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "hi" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBe("coder");
});

test("replayEntriesIntoContext returns last PROFILE_SWITCH profile over SESSION_START", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SESSION_START, content: "", profile: "default" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "hi" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.PROFILE_SWITCH, content: "", from_profile: "default", profile: "auditor" },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.LLM, content: "hello" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBe("auditor");
});

test("replayEntriesIntoContext refuses a trailing PROFILE_SWITCH with no conversation after it (stranded switch)", () => {
  // The stranded shape (webui dropdown-then-new-session): no counted entry after
  // the switch, so the session never honored it. The deriver attests the header
  // here; replay must agree or a cold resume lands on a profile the session
  // never ran under. The record still rides the log as audit.
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SESSION_START, content: "", profile: "default" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.PROFILE_SWITCH, content: "", from_profile: "default", profile: "coder" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBe("default");
});

test("replayEntriesIntoContext refuses a stranded PROFILE_SWITCH even above a tool_result (not conversation)", () => {
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SESSION_START, content: "", profile: "default" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "hi" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.PROFILE_SWITCH, content: "", from_profile: "default", profile: "coder" },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.TOOL_RESULT, content: "r", tool_call_id: "c1" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBe("default");
});

test("replayEntriesIntoContext lands a conversation-confirmed PROFILE_SWITCH", () => {
  // The honored shape: a counted entry follows, so the resume restores it.
  const agent = createMockAgent();
  const entries: LogEntry[] = [
    { ts: "2024-01-01T00:00:00Z", session_id: "test", source: LOG_SOURCE.SESSION_START, content: "", profile: "default" },
    { ts: "2024-01-01T00:00:01Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "hi" },
    { ts: "2024-01-01T00:00:02Z", session_id: "test", source: LOG_SOURCE.PROFILE_SWITCH, content: "", from_profile: "default", profile: "coder" },
    { ts: "2024-01-01T00:00:03Z", session_id: "test", source: LOG_SOURCE.INPUT, content: "now on coder" },
  ];
  const { profile } = replayEntriesIntoContext(agent, entries);
  expect(profile).toBe("coder");
});
