// Transcript domain: the live-event writes into the message-list sink, the
// sessionState key channel, and the error frame. These handlers run behind
// the dispatcher's gate (messageList built, active-session filter, replay
// dirty-marking, browse-mode sink selection -- all in chat.ts); `list` is
// the chosen sink: the browse-mode stand-in while a cold log is on screen,
// else the live manager.

import type { ServerHandlerContext, TranscriptHandler } from "./context.ts";
import { questionHeld, questionAnswered } from "../../notify.ts";

/** Real content landed for the session on screen: the busy tells retire.
 *  Content frames are active-session-only (the dispatcher's filter), so the
 *  per-session map only ever attests the session whose frames arrived. */
function noteTurnContent(ctx: ServerHandlerContext): void {
  const sid = ctx.sessionIdAtom();
  if (sid) ctx.sessionContentMap.set(sid, true);
  if (!ctx.turnContentAtom()) ctx.turnContentAtom(true);
}
import { toolCallStarted, toolStuck } from "../../run-state.ts";

export const transcriptHandlers: {
  userMessage: TranscriptHandler<"userMessage">;
  assistantMessage: TranscriptHandler<"assistantMessage">;
  thinking: TranscriptHandler<"thinking">;
  toolCall: TranscriptHandler<"toolCall">;
  toolResult: TranscriptHandler<"toolResult">;
  compacting: TranscriptHandler<"compacting">;
  commandResult: TranscriptHandler<"commandResult">;
  question: TranscriptHandler<"question">;
  questionAnswered: TranscriptHandler<"questionAnswered">;
  streamingChunk: TranscriptHandler<"streamingChunk">;
  streamingReasoningChunk: TranscriptHandler<"streamingReasoningChunk">;
  streamingToolCall: TranscriptHandler<"streamingToolCall">;
  streamReset: TranscriptHandler<"streamReset">;
  assistantTextReplaced: TranscriptHandler<"assistantTextReplaced">;
  taskProgress: TranscriptHandler<"taskProgress">;
  tokenUsage: TranscriptHandler<"tokenUsage">;
  compactionResult: TranscriptHandler<"compactionResult">;
  systemMessage: TranscriptHandler<"systemMessage">;
  sessionState: TranscriptHandler<"sessionState">;
  error: TranscriptHandler<"error">;
} = {
  userMessage(_ctx, list, data) {
    list.handleUserMessage(data);
  },
  assistantMessage(_ctx, list, data) {
    noteTurnContent(_ctx);
    list.handleAssistantMessage(data);
  },
  thinking(_ctx, list, data) {
    noteTurnContent(_ctx);
    list.handleThinking(data);
  },
  toolCall(_ctx, list, data) {
    noteTurnContent(_ctx);
    list.handleToolCall(data);
    // A new call out: demotes a stuck glyph back to working (run-state.ts).
    toolCallStarted();
  },
  toolResult(ctx, list, data) {
    list.handleToolResult(data);
    // The harness reporting a blocked/timed-out call: stuck, naming it.
    // Replays are silent like the question tier -- a cold log's error is
    // history, not a live stuck.
    if (data.error && !ctx.replayPending) toolStuck(data.name, data.toolCallId);
  },
  compacting(_ctx, list, data) {
    list.handleCompacting(data);
  },
  commandResult(_ctx, list, data) {
    list.handleCommandResult(data);
  },
  question(ctx, list, data) {
    list.handleQuestion(data);
    // Replays are silent: a burst re-delivers already-answered
    // questions whose answer frame lands right behind, so a mid-burst
    // notify would be a false edge.
    if (!ctx.replayPending) questionHeld();
  },
  questionAnswered(ctx, list, data) {
    if (!data.sessionId || data.sessionId === ctx.sessionIdAtom()) {
      list.handleQuestionAnswered(data);
      questionAnswered();
    }
  },
  streamingChunk(_ctx, list, data) {
    noteTurnContent(_ctx);
    list.handleStreamingChunk(data);
  },
  streamingReasoningChunk(_ctx, list, data) {
    noteTurnContent(_ctx);
    list.handleStreamingReasoningChunk(data);
  },
  streamingToolCall(_ctx, list, data) {
    noteTurnContent(_ctx);
    // Live in-flight tool preview: dropped by the browse-mode sink like
    // every other live-session transcript write.
    list.handleStreamingToolCall(data);
  },
  streamReset(_ctx, list, _data) {
    // Drop the dead attempt's in-flight text/thinking before the
    // retry's deltas stream in (see message-list.handleStreamReset).
    list.handleStreamReset();
  },
  assistantTextReplaced(_ctx, list, data) {
    // A PROVIDER_RESPONSE handler rewrote the streamed text: replace the
    // open streaming row's body + copy source. No open row (replay /
    // non-streaming shape) is a no-op -- never an append.
    list.handleAssistantTextReplaced(data);
  },
  taskProgress(_ctx, list, data) {
    list.handleTaskProgress(data);
  },
  tokenUsage(ctx, list, data) {
    // Absent costUsd (no pricing, an unpriced model, a legacy frame)
    // puts the strip dark.
    ctx.sessionCostAtom(typeof data.costUsd === "string" && data.costUsd !== "" ? data.costUsd : null);
    list.handleTokenUsage(data);
  },
  compactionResult(_ctx, list, data) {
    list.handleCompactionResult(data);
  },
  systemMessage(_ctx, list, data) {
    list.handleSystemMessage(data);
  },
  sessionState(ctx, list, data) {
    if (data.key === "cursor") {
      // End of the attach's replay burst: the transcript ends at this
      // full-log position, a valid delta cursor for the next reconnect.
      ctx.attachCursor = Number(data.value);
      ctx.replayPending = false;
    }
    if (data.key === "working") {
      const sid = (data as { sessionId?: string }).sessionId;
      if (sid) {
        ctx.sessionWorkingMap.set(sid, Boolean(data.value));
        // A working:true edge opens a fresh turn: nothing has streamed for
        // it yet, so the spinners ride the gap until the first content frame.
        if (data.value === true) ctx.sessionContentMap.set(sid, false);
        if (sid === ctx.sessionIdAtom()) {
          ctx.workingAtom(Boolean(data.value));
          if (data.value === true) ctx.turnContentAtom(false);
          // Turn boundary for the message footer: false commits the
          // in-flight row with its timestamp/duration footer (message-list
          // owns the turn clock; other sessions' flips never touch it).
          list.noteWorking(Boolean(data.value));
        }
      }
      ctx.onWorkingMapChange?.();
    }
    if (data.key === "model") {
      ctx.currentModelAtom(data.value as string);
    }
    if (data.key === "models") {
      ctx.modelsAtom(data.value as string[]);
    }
    if (data.key === "effectiveReasoningEffort") {
      // null (or a JSON-dropped value) = unset.
      ctx.reasoningEffortAtom(typeof data.value === "string" ? data.value : null);
    }
    if (data.key === "reasoningEffortSource") {
      ctx.reasoningSourceAtom(typeof data.value === "string" ? data.value : null);
    }
    if (data.key === "profile") {
      ctx.currentProfileAtom(data.value as string);
    }
    if (data.key === "title") {
      ctx.sessionTitleAtom(typeof data.value === "string" ? data.value : null);
    }
    if (data.key === "sttEnabled") {
      // The mic affordance follows the server's live STT target:
      // sessionCreated seeds it, a sttUrl/sttModel write pushes the flip
      // here. Server-wide, so every panel takes it (unlike toolExec, no
      // per-session variant to re-target).
      ctx.sttEnabledAtom(Boolean(data.value));
    }
    if (data.key === "toolExec") {
      // Per-session posture push after a webui fence flip. sessionState is
      // delivered cross-session, so rebind explicitly: only the client
      // attached to the pushed session repaints its header strip.
      const pushSid = (data as { sessionId?: string }).sessionId;
      if (pushSid && pushSid === ctx.sessionIdAtom()) {
        ctx.toolExecAtom(typeof data.value === "string" ? data.value : "");
      }
    }
    // hideThinking is deliberately NOT forwarded: reasoning visibility is
    // this browser's view preference, so a CLI /thinking toggle must not
    // repaint the webui transcript. The CLI's notice still arrives as a
    // commandResult row; message-list's hideThinking engine is intact --
    // the header chip drives it now, not the server.
    if (data.key !== "hideThinking") list.handleSessionState(data);
  },
  error(ctx, list, data) {
    if (ctx.pendingSubagentAttach !== null) {
      // The subagent-row attach failed (any error): an honest card in the
      // empty pane -- the worker's own durable log stays one click away.
      // Not a run error: no aria-live terminal edge, no working flip.
      const failedSid = ctx.pendingSubagentAttach;
      ctx.pendingSubagentAttach = null;
      ctx.messageList?.showAttachUnavailable({ onViewLog: () => ctx.viewLog(failedSid) });
      return;
    }
    // Terminal marker first, flip second: the working-effect that rides
    // the flip must see WHY the turn ended (aria-live, see app.tsx).
    ctx.onRunError?.();
    ctx.workingAtom(false);
    list.handleError(data);
  },
};
