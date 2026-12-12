// Correlated-reply domain: frames that settle one in-flight request by id
// (the transcribe doctrine: one requestId, one promise, honest rejection
// text in-band). Stale or unknown ids drop; a dead socket rejects everything
// still pending in chat.ts's onclose. The editResend reply is deliberately
// NOT here: its settleEdit call path is owner-pinned to chat.ts.

import type { ServerHandler } from "./context.ts";
import { ingestQueue } from "../../composer/queue-box.tsx";

export const correlationHandlers: {
  completions: ServerHandler<"completions">;
  transcript: ServerHandler<"transcript">;
  fetchImageResult: ServerHandler<"fetchImageResult">;
  queueUpdate: ServerHandler<"queueUpdate">;
  queueOpResult: ServerHandler<"queueOpResult">;
} = {
  completions(ctx, data) {
    if (data.requestId === ctx.completionReqId && ctx.completionCallback) {
      const cb = ctx.completionCallback;
      ctx.completionCallback = null;
      cb(data.options || [], typeof data.prefix === "string" ? data.prefix : "");
    }
    return;
  },
  transcript(ctx, data) {
    // Correlated by id only: the reply is not session-tagged.
    const pending = ctx.pendingTranscripts.get(data.id);
    if (!pending) return;
    ctx.pendingTranscripts.delete(data.id);
    if (data.ok) pending.resolve(data.text ?? "");
    else pending.reject(new Error(data.error || "transcription failed"));
    return;
  },
  fetchImageResult(ctx, data) {
    // Not session-scoped state: purely the waiting placeholder's promise.
    if (data.requestId === undefined) return;
    const pending = ctx.pendingImageFetches.get(data.requestId);
    if (!pending) return;
    ctx.pendingImageFetches.delete(data.requestId);
    if (data.image) pending.resolve(data.image);
    else pending.reject(new Error(data.error || "image fetch failed"));
    return;
  },
  queueUpdate(ctx, data) {
    // The composer queue box's live view. Session-scoped -- a leaked
    // orphan channel must not paint another session's queue -- except
    // before the atom is set (the attach's re-attestation must land;
    // channel scoping already limits frames to one session).
    const sid = (data as { sessionId?: string }).sessionId;
    const current = ctx.sessionIdAtom();
    if (current !== null && sid !== current) return;
    ingestQueue(data.items);
    return;
  },
  queueOpResult(ctx, data) {
    // Cancel/edit verdict: an ok needs no row (the next queueUpdate
    // re-attests the view); a refusal lands as the honest system line.
    if (data.ok) return;
    ctx.messageList?.handleSystemMessage({
      content: typeof data.error === "string" ? data.error : "The queue action was refused.",
    });
    return;
  },
};
