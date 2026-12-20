import type { ImageAttachment, MessageSource } from "./message.ts";
import type { QuestionDef, HoldKind } from "./input.ts";
import type { ToolResultContent } from "./wrappers.ts";
import type { UsageTotals } from "../token-tracker.ts";

export const OUTPUT_EVENT = {
  USER_MESSAGE: 1,
  ASSISTANT_MESSAGE: 2,
  THINKING: 3,
  TOOL_CALL: 4,
  TOOL_RESULT: 5,
  COMPACTING: 6,
  COMMAND_RESULT: 7,
  QUESTION: 8,
  STREAMING_CHUNK: 9,
  STREAMING_REASONING_CHUNK: 10,
  TASK_PROGRESS: 11,
  TOKEN_USAGE: 12,
  COMPACTION_RESULT: 13,
  SESSION_STATE: 14,
  SYSTEM_MESSAGE: 15,
  QUEUE_UPDATE: 16,
  TOOL_CALL_DELTA: 17,
  STREAM_RESET: 18,
  APPROVAL: 19,
  ASSISTANT_TEXT_REPLACED: 20,
} as const;

export type OutputEventType = (typeof OUTPUT_EVENT)[keyof typeof OUTPUT_EVENT];

export const EVENT_NAME_MAP: Record<string, OutputEventType> = {
  user_message: OUTPUT_EVENT.USER_MESSAGE,
  assistant_message: OUTPUT_EVENT.ASSISTANT_MESSAGE,
  thinking: OUTPUT_EVENT.THINKING,
  tool_call: OUTPUT_EVENT.TOOL_CALL,
  tool_result: OUTPUT_EVENT.TOOL_RESULT,
  compacting: OUTPUT_EVENT.COMPACTING,
  command_result: OUTPUT_EVENT.COMMAND_RESULT,
  question: OUTPUT_EVENT.QUESTION,
  streaming_chunk: OUTPUT_EVENT.STREAMING_CHUNK,
  streaming_reasoning_chunk: OUTPUT_EVENT.STREAMING_REASONING_CHUNK,
  task_progress: OUTPUT_EVENT.TASK_PROGRESS,
  token_usage: OUTPUT_EVENT.TOKEN_USAGE,
  compaction_result: OUTPUT_EVENT.COMPACTION_RESULT,
  session_state: OUTPUT_EVENT.SESSION_STATE,
  queue_update: OUTPUT_EVENT.QUEUE_UPDATE,
  tool_call_delta: OUTPUT_EVENT.TOOL_CALL_DELTA,
  stream_reset: OUTPUT_EVENT.STREAM_RESET,
  approval: OUTPUT_EVENT.APPROVAL,
  assistant_text_replaced: OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED,
};

export type EventName = keyof typeof EVENT_NAME_MAP;

// ── Discriminated Union: Typed Output Events ────────────────────────────────

export interface UserMessageEvent {
  type: typeof OUTPUT_EVENT.USER_MESSAGE;
  content: string;
  /** Image attachments riding the user message (e.g. file-attachment). */
  images?: ImageAttachment[];
  /**
   * file-include parts of the message. Sinks decide presentation:
   * webui: collapsible box per file inline.
   * CLI: ignores them (user typed the file refs).
   * Content excludes these files so raw JSON never reaches a chat surface.
   */
  files?: FileAttachmentView[];
  /** Echo of the webui sender's idempotency id; unknown to other sinks. */
  clientMessageId?: string;
  /**
   * Non-human provenance of this prompt (cron fires ride "model", harness
   * notices "harness"): sinks render attribution from it. Absent = human.
   */
  origin?: MessageSource;
}

/** A file attached to a user message (a file-include part), for display sinks. */
export interface FileAttachmentView {
  path: string;
  content: string;
}

export interface AssistantMessageEvent {
  type: typeof OUTPUT_EVENT.ASSISTANT_MESSAGE;
  content: string;
}

export interface ThinkingEvent {
  type: typeof OUTPUT_EVENT.THINKING;
  content: string;
}

export interface ToolCallEvent {
  type: typeof OUTPUT_EVENT.TOOL_CALL;
  toolName: string;
  input: string;
  toolCallId: string;
}

export interface ToolResultEvent {
  type: typeof OUTPUT_EVENT.TOOL_RESULT;
  toolName: string;
  input: string;
  /**
   * The tool's answer as stored: harness text or a tool-result part. Passed through unchanged --
   * output surfaces decide their own presentation (see ToolResultContent in context/wrappers.ts).
   */
  content: ToolResultContent;
  toolCallId: string;
  error?: string;
  /** Images returned by the tool (read-tool output); sinks decide display. */
  images?: ImageAttachment[];
}

export interface CompactingEvent {
  type: typeof OUTPUT_EVENT.COMPACTING;
  message?: string;
}

export interface CommandResultEvent {
  type: typeof OUTPUT_EVENT.COMMAND_RESULT;
  content: string;
  /** Additive run-failure marker (the bus's turn-catch), not command output
   *  that reads like an error: absent for ordinary results, so the wire
   *  bytes of existing frames are unchanged. */
  isRunError?: boolean;
}

export interface QuestionEvent {
  type: typeof OUTPUT_EVENT.QUESTION;
  questions: QuestionDef[];
  /** Explicit hold classification for approval gates and MCP elicitations.
   *  Ordinary question-tool asks omit it. */
  holdKind?: HoldKind;
}

export interface StreamingChunkEvent {
  type: typeof OUTPUT_EVENT.STREAMING_CHUNK;
  content: string;
}

export interface StreamingReasoningChunkEvent {
  type: typeof OUTPUT_EVENT.STREAMING_REASONING_CHUNK;
  content: string;
}

export interface TaskProgressEvent {
  type: typeof OUTPUT_EVENT.TASK_PROGRESS;
  taskId: string;
  status: string;
  message?: string;
}

export interface TokenUsageEvent extends UsageTotals {
  type: typeof OUTPUT_EVENT.TOKEN_USAGE;
  /** The model's context window size, shown as total/contextWindow. */
  contextWindow: number;
  /**
   * Image-aware local (chars/4 + capped image payloads) estimate of the
   * outgoing request context. Ctx displays bill max(reported, estimated):
   * providers may exclude image tokens from reported usage while still
   * enforcing them (2026-11-18 incident). Absent on re-emissions of
   * pre-record estimates and callers that measure nothing.
   */
  estimatedContextTokens?: number;
  /**
   * Wall-clock ms of the LLM call this usage came from (see agent.ts: call start through stream completion, retries included).
   * Absent on re-emissions of pre-durationMs records and on callers that measure nothing.
   */
  durationMs?: number;
}

export interface CompactionResultEvent {
  type: typeof OUTPUT_EVENT.COMPACTION_RESULT;
  messagesCompacted: number;
  tokensBefore: number;
  tokensAfter: number;
  strategy: string;
  summary?: string;
}

export interface SessionStateEvent {
  type: typeof OUTPUT_EVENT.SESSION_STATE;
  key: string;
  value: unknown;
  sessionId?: string;
}

export interface SystemMessageEvent {
  type: typeof OUTPUT_EVENT.SYSTEM_MESSAGE;
  content: string;
}

/**
 * Queue-view change: emitted by the bus whenever the visible queue (queued
 * turns + pending steers) gains, loses, or replaces an item.
 * `pending`/`preview` keep the steer-chip meaning (split renderer's queue
 * chip); `items` is the full addressable view the webui's queue box renders.
 * Base sink ignores it (no switch case); the websocket rides it as the
 * `queueUpdate` frame (live-only: never persisted, never replayed).
 */
export interface QueueUpdateEvent {
  type: typeof OUTPUT_EVENT.QUEUE_UPDATE;
  pending: number;
  /** The first pending steer's text (structured content flattened). */
  preview: string;
  /** Every queued item, addressable by id for cancel/edit (continuations excluded). */
  items: QueuedItemView[];
}

/** One addressable queued item in the bus's queue view. */
export interface QueuedItemView {
  id: string;
  /** "steer": waiting to be injected into the running turn; "turn": waiting for a run-loop slot. */
  mode: "steer" | "turn";
  text: string;
}

/**
 * A tool call growing mid-stream: the accumulated partial, emitted per wire delta.
 * Frame content for the split renderer's in-flight row -- NOT printable output:
 * the base sink ignores it (no switch case). WebSocket rides it as the live-only
 * `streamingToolCall` preview frame (see s2cStreamingToolCall in the websocket
 * extension); QUEUE_UPDATE rides as the live-only `queueUpdate` frame too.
 * `args` carries raw text that is usually NOT valid JSON yet;
 * sinks present it as-is (the summarizer's unparseable passthrough is the fallback).
 * Live-only: never persisted, never replayed.
 */
export interface ToolCallDeltaEvent {
  type: typeof OUTPUT_EVENT.TOOL_CALL_DELTA;
  /** The wire's tool-call slot index (parallel calls interleave deltas). */
  index: number;
  /** Tool name once known ("" until the first toolName delta lands). */
  name: string;
  /** Accumulated arguments so far, display-unescaped. */
  args: string;
  /**
   * The INCREMENT this delta added to `args` ("" on a name-only event).
   * Additive: sinks that read `args` stay byte-identical; the webui preview
   * ships only this (see s2cStreamingToolCall's delta posture). Hand-built
   * events may omit it -- treat absent as "" (no increment to show).
   */
  argsDelta?: string;
}

/**
 * The transport is re-issuing a request after a mid-stream failure: every streamed fragment
 * from the failed attempt (text, reasoning, in-flight tool calls) is DEAD --
 * the retry re-streams the response from scratch and the assembled result will contain none of it.
 * Sinks that accumulate streamed content for rendering must drop that state on this event;
 * the processor's assembly/replay buffers are already cleared when it is emitted.
 * Live-only: never persisted, never replayed.
 */
export interface StreamResetEvent {
  type: typeof OUTPUT_EVENT.STREAM_RESET;
}

/**
 * Live text correction: a PROVIDER_RESPONSE handler rewrote the response's
 * fullText AFTER the stream already emitted it (today: the notes-store
 * expansion lever expanding `[-unpack-[key]-unpack-]` markers --
 * src/experimental/notes-store/).
 * Live surfaces replace the OPEN streaming row's assistant body (and the
 * copy source) with this final text; nothing is appended, and a surface
 * with no row open (replay, non-streaming shape) ignores the event. The
 * persisted log carries the RAW marker by design (log retention: the
 * assistant text keeps the marker, not the value, so later rounds see the
 * marker), so replay shows the marker and needs nothing: the event is
 * LIVE-ONLY -- never persisted, never replayed. Not a stream reset: the
 * stream succeeded, its text just changed underneath the renderer.
 * Base sink ignores it (no switch case: printed text cannot be retracted);
 * the websocket rides it as the live-only `assistantTextReplaced` frame.
 * The interactive CLI's split bridge corrects the open frame row it holds
 * (the response's last line); committed scrollback and the legacy print
 * sink keep the printed bytes (the same unretractable ceiling STREAM_RESET
 * documents).
 */
export interface AssistantTextReplacedEvent {
  type: typeof OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED;
  /** The response's FINAL fullText -- the whole corrected body, not a delta. */
  content: string;
}

/**
 * One approval verdict from the user gate, emitted for every verdict the gate
 * renders (block, human allow, grant-suppressed allow; silent auto-allows
 * record nothing). Joins its ask (the `question` event) by `toolCallId` -- a
 * `question_asked` with no `approval` row means the process died mid-hold.
 * Frame-only: fsynced to the session log, never replayed as a message, not
 * on the websocket wire.
 */
export interface ApprovalEvent {
  type: typeof OUTPUT_EVENT.APPROVAL;
  /** The gated tool call's id; joins to the ask's `question_asked` row. */
  toolCallId: string;
  tool: string;
  /** Bounded "param: value" echoes (display truncation, like the prompt). */
  targets: string[];
  /** Who said so: the matched rule(s) with their layer, "posture default",
   *  or "session grant" for a memo-suppressed prompt. */
  provenance: string;
  verdict: "allow" | "deny";
  /** The human's answer scope; only present when a human (or a grant a prior
   *  human answer left) decided. */
  scope?: "once" | "session" | "persisted";
  reason: string;
}

export type OutputEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | ThinkingEvent
  | ToolCallEvent
  | ToolResultEvent
  | CompactingEvent
  | CommandResultEvent
  | QuestionEvent
  | StreamingChunkEvent
  | StreamingReasoningChunkEvent
  | TaskProgressEvent
  | TokenUsageEvent
  | CompactionResultEvent
  | SessionStateEvent
  | SystemMessageEvent
  | QueueUpdateEvent
  | ToolCallDeltaEvent
  | StreamResetEvent
  | AssistantTextReplacedEvent
  | ApprovalEvent;

/** Base sink; the Agent only depends on this interface, never on a specific UI. */
export class OutputSink {
  emit(event: OutputEvent): void {
    switch (event.type) {
      case OUTPUT_EVENT.USER_MESSAGE:
        this.emitUserMessage(event);
        break;
      case OUTPUT_EVENT.ASSISTANT_MESSAGE:
        this.emitAssistantMessage(event);
        break;
      case OUTPUT_EVENT.THINKING:
        this.emitThinking(event);
        break;
      case OUTPUT_EVENT.TOOL_CALL:
        this.emitToolCall(event);
        break;
      case OUTPUT_EVENT.TOOL_RESULT:
        this.emitToolResult(event);
        break;
      case OUTPUT_EVENT.COMPACTING:
        this.emitCompacting(event);
        break;
      case OUTPUT_EVENT.COMMAND_RESULT:
        this.emitCommandResult(event);
        break;
      case OUTPUT_EVENT.QUESTION:
        this.emitQuestion(event);
        break;
      case OUTPUT_EVENT.STREAMING_CHUNK:
        this.emitStreamingChunk(event);
        break;
      case OUTPUT_EVENT.STREAMING_REASONING_CHUNK:
        this.emitStreamingReasoningChunk(event);
        break;
      case OUTPUT_EVENT.TASK_PROGRESS:
        this.emitTaskProgress(event);
        break;
      case OUTPUT_EVENT.TOKEN_USAGE:
        this.emitTokenUsage(event);
        break;
      case OUTPUT_EVENT.COMPACTION_RESULT:
        this.emitCompactionResult(event);
        break;
      case OUTPUT_EVENT.SESSION_STATE:
        this.emitSessionState(event);
        break;
      case OUTPUT_EVENT.SYSTEM_MESSAGE:
        this.emitSystemMessage(event);
        break;
      case OUTPUT_EVENT.STREAM_RESET:
        this.emitStreamReset(event);
        break;
    }
  }

  emitUserMessage(_event: UserMessageEvent): void {}

  emitAssistantMessage(event: AssistantMessageEvent): void {
    process.stdout.write(event.content);
  }

  emitThinking(event: ThinkingEvent): void {
    process.stderr.write(event.content);
  }

  emitToolCall(_event: ToolCallEvent): void {}

  emitToolResult(_event: ToolResultEvent): void {}

  emitCompacting(_event: CompactingEvent): void {}

  emitCompactionResult(_event: CompactionResultEvent): void {}

  emitSessionState(_event: SessionStateEvent): void {}

  emitSystemMessage(event: SystemMessageEvent): void {
    process.stderr.write(event.content + "\n");
  }

  emitCommandResult(event: CommandResultEvent): void {
    process.stdout.write(event.content + "\n");
  }

  emitQuestion(_event: QuestionEvent): void {}

  emitStreamingChunk(event: StreamingChunkEvent): void {
    process.stdout.write(event.content);
  }

  emitStreamingReasoningChunk(event: StreamingReasoningChunkEvent): void {
    process.stderr.write(event.content);
  }

  emitTaskProgress(_event: TaskProgressEvent): void {}

  /**
   * Mid-stream failure being retried: drop whatever the failed attempt put into live render state.
   * The base sink streams through without buffering (written bytes are unretractable on a print stream),
   * so the default is a no-op; surfaces that hold an in-flight row/element override.
   */
  emitStreamReset(_event: StreamResetEvent): void {}

  emitTokenUsage(_event: TokenUsageEvent): void {}

  reset(): void {}
}

export class NoopSink {
  emit(_event: OutputEvent): void {}
}
