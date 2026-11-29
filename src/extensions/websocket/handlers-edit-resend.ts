// Edit-and-resend: rewind a session to the cut-point of one of its OWN
// webui-sent prompts and run the edited text. The id is the address: an
// unmatched row gets no cut and no send -- never a positional guess.

import type { Message } from "@core/context/message.ts";
import type { AgentLike } from "@core/session/index.ts";
import { resolveMessageCut, MessageCutError } from "@core/context/rewind.ts";
import { visibleIndexSequence } from "@core/context/message-index.ts";
import { errorText, S2C } from "./protocol.ts";
import { SessionRegistry } from "./session-registry.ts";
import { dismissResumedQuestions } from "./resume.ts";
import type { RouteContext } from "./route-types.ts";

/** rewindContext lives on Agent, not the AgentLike seam (a fake without it
 *  answers honestly rather than throwing). */
type RewindableAgent = AgentLike & { rewindContext?: (kept: Message[]) => Promise<void> };

// One accepted edit per session at a time: frames interleave at every await,
// so without this claim two handlers can both pass the idle gate and cut one
// context twice. Check-and-set with no await between; released in the
// finally, so the ok and every refusal free it.
const landingEdits = new Set<string>();

function newClientMessageId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `cid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function handleEditResend(ctx: RouteContext): Promise<void> {
  const { ws, msg, registry, bridge } = ctx;
  const sessionManager = registry.getSessionManager();
  const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const clientMessageId = typeof msg.clientMessageId === "string" ? msg.clientMessageId : "";
  const content = typeof msg.content === "string" ? msg.content : "";
  const requestId = msg.requestId ?? null;
  if (!sid || !clientMessageId) return;

  const reply = (ok: boolean, extra?: Record<string, unknown>): void => {
    SessionRegistry.sendSafe(ws, {
      type: S2C.EDIT_RESEND_RESULT,
      sessionId: sid,
      requestId,
      ok,
      ...extra,
    });
  };

  if (landingEdits.has(sid)) {
    reply(false, {
      errorText: "Another edit is landing on this session; nothing was sent.",
    });
    return;
  }
  landingEdits.add(sid);
  try {
    if (content.trim() === "") {
      reply(false, { errorText: "Nothing to resend: the edit is empty." });
      return;
    }

    // A worker row is not a turn-taking session: there is no turn to rewind.
    if (registry.getRow(sid)?.kind === "worker") {
      reply(false, {
        errorText:
          "Subagent sessions cannot be edited and re-run: they are steered with a follow-up, not a rewind.",
      });
      return;
    }

    const agent = sessionManager.getAgentBySessionId(sid) as RewindableAgent | undefined;
    if (!agent || typeof agent.rewindContext !== "function") {
      reply(false, { errorText: "No live session to edit here: this transcript does not run on this server." });
      return;
    }

    // id -> the visible #N of THAT message: the cut keeps through the
    // PREVIOUS visible message (the addressed prompt itself drops); for the
    // first visible target, "back by the whole visible count" is the
    // cut-before-the-first form. A repeated id resolves the LAST occurrence:
    // the clicked row is the row on screen.
    const messages = agent.getMessages();
    const seq = visibleIndexSequence(messages);
    const pos = seq.findLastIndex(
      (e) => e.message.role === "user" && e.message.clientMessageId === clientMessageId,
    );
    if (pos === -1) {
      reply(false, {
        errorText:
          "That prompt is not addressable in this session's current context: edits reach only prompts this browser sent and this session still holds.",
      });
      return;
    }
    const cut =
      pos === 0
        ? ({ kind: "back", messages: seq.length } as const)
        : ({ kind: "index", index: seq[pos - 1]!.index } as const);

    let kept: Message[];
    try {
      kept = resolveMessageCut(messages, cut).kept;
    } catch (err) {
      // The resolver's honest text rides verbatim; a refused cut sends nothing.
      reply(false, { errorText: err instanceof MessageCutError ? err.message : errorText(err) });
      return;
    }

    // The idle gate is the FINAL check, one synchronous block with the cut
    // and the enqueue below: every refusal above cuts nothing, and past this
    // point the edit always sends. Queue-aware: a queued-but-unstarted prompt
    // is not idle; cutting now would drop the history it is about to run on.
    // Ceiling: a no-id send admitted AFTER this check is plain bus ordering
    // (it queues beside the edited prompt).
    if (sessionManager.isSessionRunning(sid)) {
      reply(false, {
        errorText:
          "An edit is not available while the session is running -- wait for it to finish or interrupt first.",
      });
      return;
    }
    const queued = sessionManager.getBus(sid)?.queue ?? [];
    if (queued.length > 0) {
      const preview = queued[0]!.slice(0, 80);
      reply(false, {
        errorText:
          `An edit cannot rewind past the queued prompt that has not started yet` +
          ` ("${preview}${queued[0]!.length > 80 ? "..." : ""}") -- interrupt to clear the queue, or wait for it to run. Nothing was sent.`,
      });
      return;
    }

    const freshId = newClientMessageId();
    registry.touch(sid);
    dismissResumedQuestions(bridge, registry, sid);
    // Atomic cut -> enqueue -> reply (zero awaits): rewindContext swaps the
    // context on the spot and its checkpoint enters the session log's append
    // queue synchronously, so the edited prompt can never race past the
    // checkpoint in log order.
    const checkpoint = agent.rewindContext(kept);
    sessionManager.enqueue(sid, content, { clientMessageId: freshId });
    reply(true, { clientMessageId: freshId });
    // The claim holds across the checkpoint: the next edit serializes behind
    // this one's log write settling, not just its queue slot.
    await checkpoint;
  } finally {
    landingEdits.delete(sid);
  }
}
