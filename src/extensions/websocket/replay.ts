// History replay, split out of server.ts: log-slice replay (the reconnect
// cursor's coordinate space), in-memory message replay for forks, and the
// pending-question re-send after attach.
//
// Both replay paths normalize their source (log entries / live Messages) and
// emit through the shared builders in wire-messages.ts -- the same ones the
// live websocket-channel uses -- so replayed frames cannot drift from live
// ones as the protocol evolves.

import type { AgentLike } from "@core/session/index.ts";
import { conversationContent, epochStartIndex, isSpawnMarkerEntry, LOG_SOURCE, type LogEntry } from "@core/session/session-log.ts";
import { spawnOriginKey, spawnOriginText } from "@utils/spawn-origin.ts";
import type { Agent } from "@core/agent.ts";
import type { ToolRegistry } from "@core/extensions/tool-registry.ts";
import type { WebSocketQuestionBridge } from "./question-input.ts";
import { S2C } from "./protocol.ts";
import {
  s2cAssistantMessage,
  s2cContent,
  s2cTokenUsage,
  s2cToolCall,
  s2cToolResult,
  s2cUserMessage,
  s2cSpawnOriginMessage,
  type TokenUsageWireSource,
} from "./wire-messages.ts";
import { splitFileIncludes, wrapperContentText } from "@utils/tool-content.ts";
import { ctxByIndex, deriveCallDurationsByIndex, parseEntryTs, turnFinalDurationsByIndex } from "@utils/session-turns.ts";
import { SessionRegistry } from "./session-registry.ts";
import type { HotdogServerSocket } from "./socket.ts";

type ToolCallWire = { id?: string; function?: { name?: string; arguments?: string } };

/** Per-tool arg-display hints resolved from the tool registry (replay's only
 * metadata source; live calls carry their own summary from the channel).
 * Exported for the cold LOG_VIEWED annotator (handlers-logs.ts), which folds
 * declared header keys against the LIVE registry exactly as replay does. */
export function registryArgDisplay(registry: ToolRegistry | undefined) {
  return (name: string) => registry?.getMetadata?.(name)?.argDisplay;
}

/** Per-tool title-bar keys, resolved the same way: a declaring tool's
 * replayed frame folds exactly like its live counterpart. */
export function registryHeaderKeys(registry: ToolRegistry | undefined) {
  return (name: string) => registry?.getMetadata?.(name)?.headerKeys;
}

/** Per-tool call-level display parts, resolved the same way: OLD logs get
 * hints from the CURRENT registry, so replayed frames match live ones.
 * Exported for the cold LOG_VIEWED path (handlers-logs.ts): a browsed log has
 * no registry of its own, so its tool calls resolve here too -- the same
 * resolution live frames and replays use, then mapped by wireToolDisplay. */
export function registryDisplay(registry: ToolRegistry | undefined) {
  return (name: string) => registry?.getMetadata?.(name)?.display;
}

/** The model one log entry attests (SESSION_START or MODEL_CHANGE), or null. */
function attestedModel(e: LogEntry): string | null {
  if (e.source !== LOG_SOURCE.SESSION_START && e.source !== LOG_SOURCE.MODEL_CHANGE) return null;
  return typeof e.model === "string" && e.model ? e.model : null;
}

/**
 * Replay a slice of a session's FULL log as S2C messages. `startIdx` is the
 * client's replay cursor: a position in the full log (append-only -- a RESET
 * never moves an earlier entry), so the slice is exactly the tail the
 * client does not hold. Full replays pass the epoch's start as `startIdx`.
 * Only conversation entries are sent, plus token_usage snapshots (usage
 * bubbles) and spawn-origin markers; other bookkeeping records never surface.
 * `includeLeadingMarkers` also emits the latest valid marker before a windowed
 * full replay's start index, without changing delta replay semantics.
 * Tool-result names resolve across the WHOLE log, so a result whose call
 * predates the slice (even across a RESET) carries the right name.
 * `pricing` is the live `modelPricing` bag: with it, replayed TOKEN_USAGE
 * frames carry the same additive costUsd the live channel emits (absent bag
 * or unmapped model = today's bytes).
 */
export function replayLogSlice(
  ws: HotdogServerSocket<unknown>,
  sessionId: string,
  entries: LogEntry[],
  startIdx: number,
  toolRegistry?: ToolRegistry,
  pricing?: unknown,
  includeLeadingMarkers = false,
): void {
  const argDisplay = registryArgDisplay(toolRegistry);
  const headerKeys = registryHeaderKeys(toolRegistry);
  const toolDisplay = registryDisplay(toolRegistry);
  const send = (msg: Record<string, unknown>): void => {
    ws.send(JSON.stringify(msg));
  };
  const sendSpawnMarker = (entry: LogEntry, entryIndex: number): void => {
    if (!isSpawnMarkerEntry(entry, sessionId)) return;
    send(s2cSpawnOriginMessage(
      sessionId,
      spawnOriginText(entry),
      spawnOriginKey(entry),
      entryIndex,
    ));
  };

  let leadingMarker = -1;
  if (includeLeadingMarkers) {
    const epochStart = epochStartIndex(entries);
    for (let i = epochStart; i < startIdx && i < entries.length; i++) {
      const entry = entries[i]!;
      if (isSpawnMarkerEntry(entry, sessionId)) leadingMarker = i;
    }
    if (leadingMarker >= 0) sendSpawnMarker(entries[leadingMarker]!, leadingMarker);
  }
  let replayMarker = leadingMarker;
  if (includeLeadingMarkers && replayMarker < 0) {
    for (let i = startIdx; i < entries.length; i++) {
      if (isSpawnMarkerEntry(entries[i]!, sessionId)) replayMarker = i;
    }
  }

  const callNames = new Map<string, string>();
  for (const e of entries) {
    if (e.source !== LOG_SOURCE.LLM || !Array.isArray(e.tool_calls)) continue;
    for (const tc of e.tool_calls as Array<{ id?: string; function?: { name?: string } }>) {
      if (tc?.id && tc.function?.name) callNames.set(tc.id, tc.function.name);
    }
  }

  // The model at slice start: attestations can predate startIdx, so seed
  // from the pre-slice records.
  let model: string | null = null;
  for (let i = 0; i < Math.min(startIdx, entries.length); i++) {
    model = attestedModel(entries[i]!) ?? model;
  }

  // Message-footer meta: each entry's own completion ts, the wall-clock turn
  // total ONLY on the entry that closed its bracket (one bracket spans a whole
  // multi-round turn, so mid-round rows ride none; undefined outside a closed
  // bracket -- an unknown duration rides no field, the client omits it),
  // and the ctx usage attested at the message's commit -- the token_usage
  // record written for that LLM response (undefined when the log has none:
  // the footer gauge segment is then omitted, never borrowed from a
  // neighbouring call). The call's own wall time (callMs) is the recorded
  // durationMs on that usage record first, else the strict-adjacency log-gap
  // derivation (deriveCallDurationsByIndex); callDerived says which it was,
  // so the footer tooltip never dresses a derived number as recorded.
  const turnFinalDurations = turnFinalDurationsByIndex(entries);
  const ctxs = ctxByIndex(entries);
  const derivedCalls = deriveCallDurationsByIndex(entries);

  for (let i = startIdx; i < entries.length; i++) {
    const e = entries[i]!;
    model = attestedModel(e) ?? model;
    // Conversation sources only hold text or content parts (see the helper).
    const content = conversationContent(e);
    switch (e.source) {
      case LOG_SOURCE.INPUT:
      case LOG_SOURCE.PROMPT: {
        const display = splitFileIncludes(content);
        send(
          s2cUserMessage(sessionId, {
            content: display.text,
            files: display.files,
            images: e.images,
            ...(typeof e.clientMessageId === "string" ? { clientMessageId: e.clientMessageId } : {}),
            // Provenance survives replay: the log entry's origin rides the
            // frame, so a replayed cron fire still renders as non-human.
            // s2cUserMessage drops "user" (the log's word for human input),
            // so a replayed human prompt matches its live frame exactly.
            ...(typeof e.origin === "string" ? { origin: e.origin } : {}),
          }),
        );
        break;
      }
      case LOG_SOURCE.LLM: {
        if (e.reasoning_content) {
          send(s2cContent(S2C.THINKING, sessionId, e.reasoning_content));
        }
        const toolCalls = Array.isArray(e.tool_calls) ? (e.tool_calls as ToolCallWire[]) : undefined;
        for (const tc of toolCalls ?? []) {
          // Replay has no live tool object; the wire carries name, args,
          // the registry-resolved argsSummary fold, and the registry-resolved
          // display parts.
          const name = tc.function?.name || "unknown";
          send(
            s2cToolCall(sessionId, {
              name,
              args: tc.function?.arguments || "{}",
              toolCallId: tc.id,
              argDisplay: argDisplay(name),
              headerKeys: headerKeys(name),
              display: toolDisplay(name),
            }),
          );
        }
        const text = wrapperContentText(content);
        // One footer per response: text-less llm entries (tool calls and/or
        // reasoning only) still send their frame with empty content, and the
        // client renders just the bar (no copy button -- nothing to copy).
        // Frames without a trustworthy ts render no bar (pinned omission).
        // Per-call duration: recorded (the usage record's own durationMs,
        // ctxByIndex posture) beats derived (strict-adjacency log gap);
        // neither present means the segment rides no field.
        const recordedCall = ctxs[i]?.callMs;
        const derivedCall = recordedCall === undefined ? derivedCalls[i] : undefined;
        send(
          s2cAssistantMessage(sessionId, text, {
            ts: parseEntryTs(e.ts),
            durationMs: turnFinalDurations[i],
            ctx: ctxs[i],
            callMs: recordedCall ?? derivedCall,
            ...(derivedCall !== undefined ? { callDerived: true } : {}),
          }),
        );
        break;
      }
      case LOG_SOURCE.TOOL_RESULT: {
        const callId = typeof e.tool_call_id === "string" ? e.tool_call_id : undefined;
        send(
          s2cToolResult(sessionId, {
            name: (callId ? callNames.get(callId) : undefined) || "unknown",
            content,
            toolCallId: callId,
            images: e.images,
          }),
        );
        break;
      }
      case LOG_SOURCE.TOKEN_USAGE: {
        // Not bookkeeping: the record still replays as a TOKEN_USAGE event
        // (other consumers read the frame, and the webui holds its ctx pair),
        // mapped by the same builder as the live websocket-channel event.
        // It renders no bubble of its own: the numbers ride the assistant
        // footer's ctx segment via the ctx meta on the s2cAssistantMessage
        // frame it belongs to (ctxByIndex above).
        send(s2cTokenUsage(sessionId, e as unknown as TokenUsageWireSource, { pricing, model }));
        break;
      }
      case LOG_SOURCE.SESSION_MARKER: {
        // The initial write also emits this notice live for sockets attached
        // before the first dispatch. The client dedupes the shared marker key.
        if (!includeLeadingMarkers || replayMarker === i) sendSpawnMarker(e, i);
        break;
      }
      default:
        break; // bookkeeping records never replay as conversation
    }
  }
}

// Re-emit a session's history as S2C messages so the frontend can reconstruct the chat.
export function replaySessionHistory(
  sessionId: string,
  agent: AgentLike,
  ws: HotdogServerSocket<unknown>,
): void {
  const messages = agent.getMessages();

  const argDisplay = registryArgDisplay((agent as Agent).toolRegistry);
  const headerKeys = registryHeaderKeys((agent as Agent).toolRegistry);
  const toolDisplay = registryDisplay((agent as Agent).toolRegistry);
  const send = (msg: Record<string, unknown>): void => {
    ws.send(JSON.stringify(msg));
  };

  try {
    let pendingToolCalls: ToolCallWire[] = [];

    for (const msg of messages) {
      switch (msg.role) {
        case "user": {
          // Attachments in `files`; the text excludes file-include parts.
          const display = splitFileIncludes(msg.content);
          send(
            s2cUserMessage(sessionId, {
              content: display.text,
              files: display.files,
              images: (msg as { images?: unknown }).images,
              clientMessageId: (msg as { clientMessageId?: string }).clientMessageId,
              // Same rule as the log-slice path: the Message's provenance
              // rides the frame, so a cron fire replays as non-human (and
              // source "user" rides no field, like the live frame).
              origin: (msg as { source?: string }).source,
            }),
          );
          break;
        }

        case "assistant": {
          if (msg.reasoningContent) {
            send(s2cContent(S2C.THINKING, sessionId, msg.reasoningContent));
          }

          const toolCalls = msg.toolCalls as ToolCallWire[] | undefined;
          if (toolCalls && toolCalls.length > 0) {
            pendingToolCalls = toolCalls;
            for (const tc of toolCalls) {
              const name = tc.function?.name || "unknown";
              send(
                s2cToolCall(sessionId, {
                  name,
                  args: tc.function?.arguments || "{}",
                  toolCallId: tc.id,
                  argDisplay: argDisplay(name),
                  headerKeys: headerKeys(name),
                  display: toolDisplay(name),
                }),
              );
            }
          }
          const textContent =
            typeof msg.getTextContent === "function" ? msg.getTextContent() : ((msg.content || "") as string);
          if (textContent) {
            send(s2cContent(S2C.ASSISTANT_MESSAGE, sessionId, textContent));
          }
          break;
        }

        case "tool": {
          const matchedCall = pendingToolCalls.find((tc) => tc.id === msg.toolCallId);
          send(
            s2cToolResult(sessionId, {
              name: matchedCall?.function?.name || "unknown",
              content: msg.content ?? "",
              toolCallId: msg.toolCallId,
              images: (msg as { images?: unknown }).images,
            }),
          );
          break;
        }

        default:
          break;
      }
    }

    // Flush in-flight chunks that haven't reached the message log yet.
    const agentImpl = agent as Agent;
    const partialReasoning = agentImpl.currentStreamingReasoning;
    const partialContent = agentImpl.currentStreamingContent;
    if (partialReasoning) {
      send(s2cContent(S2C.STREAMING_REASONING_CHUNK, sessionId, partialReasoning));
    }
    if (partialContent) {
      send(s2cContent(S2C.STREAMING_CHUNK, sessionId, partialContent));
    }
  } catch {
    // Connection dropped mid-replay -- nothing to do.
  }
}

/** A blocked question outlives the socket that was showing it (tab
 *  refresh, session switch). Re-send after attach so the client
 *  renders the card again. */
export function replayPendingQuestion(
  bridge: WebSocketQuestionBridge,
  sessionId: string,
  ws: HotdogServerSocket<unknown>,
): void {
  const questions = bridge.peek(sessionId);
  if (!questions) return;
  SessionRegistry.sendSafe(ws, {
    type: S2C.QUESTION,
    sessionId,
    questions,
  });
}
