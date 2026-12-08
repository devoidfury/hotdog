// Prompt delivery (text + webui uploads) and turn cancellation.

import { modelAcceptsImages } from "@core/config/providers.ts";
import { uploadLimits } from "@core/config/upload-limits.ts";
import { parseUploadedFiles } from "./uploads.ts";
import { S2C } from "./protocol.ts";
import { SessionRegistry } from "./session-registry.ts";
import { dismissResumedQuestions } from "./resume.ts";
import { s2cUserMessage } from "./wire-messages.ts";
import { admitClientMessageId } from "./send-dedupe.ts";
import type { RouteContext } from "./route-types.ts";

export async function handleSend(ctx: RouteContext): Promise<void> {
  const { ws, msg, registry, bridge, core } = ctx;
  const sessionManager = registry.getSessionManager();
  const sid = msg.sessionId as string | undefined;
  const text = typeof msg.content === "string" ? msg.content : "";
  const files = msg.files;
  if (!sid) return;

  // Refusal table (attribute-not-fork): a worker row is
  // not a turn-taking session. Today this silently vanished (the private
  // SessionManager has no entry, so enqueue hit nothing); now it answers.
  // An ADOPTED worker row gets the honest variant: there is no task for a
  // follow-up to steer.
  const row = registry.getRow(sid);
  if (row?.kind === "worker") {
    SessionRegistry.sendSafe(ws, {
      type: S2C.ERROR,
      message:
        row.adoptedWorker === true
          ? "This adopted subagent takes no new prompts: its run was interrupted; the session keeps only its adopted continuation."
          : "Subagents are steered with a follow-up, not a turn.",
    });
    return;
  }

  // Idempotent admission (webui outbox): a seen id no-ops the enqueue and
  // answers this socket with the id's echo -- a truthful success the client's
  // pending row settles on. Absent id: the legacy path, untouched.
  const clientMessageId =
    typeof msg.clientMessageId === "string" && msg.clientMessageId !== ""
      ? msg.clientMessageId
      : undefined;
  if (clientMessageId !== undefined && !(await admitClientMessageId(sid, clientMessageId))) {
    SessionRegistry.sendSafe(
      ws,
      s2cUserMessage(sid, { content: text, clientMessageId }),
    );
    return;
  }

  // A new prompt supersedes any resumed question still on hold.
  dismissResumedQuestions(bridge, registry, sid);

  if (Array.isArray(files) && files.length > 0) {
    // Webui upload: base64 files on the send message.
    // Validation is all-or-nothing so nothing is ever silently dropped.
    // Provenance: the parse happened server-side, so this enqueue is harness-authoritative --
    // the only way file-include parts survive the bus queue boundary (sanitizeQueuedContent).
    const agent = sessionManager.getAgentBySessionId(sid);
    const limits = uploadLimits(core);
    const parsed = parseUploadedFiles(files, {
      ...limits,
      vision: modelAcceptsImages(agent?.model, (agent as { modelRegistry?: Record<string, never> } | undefined)?.modelRegistry),
    });
    if (parsed.errors.length > 0) {
      SessionRegistry.sendSafe(ws, {
        type: S2C.ERROR,
        message: `Upload rejected: ${parsed.errors.join("; ")}`,
      });
      return;
    }
    const content: Array<Record<string, unknown>> = [];
    if (text) content.push({ type: "untrusted", text });
    content.push(...parsed.parts);
    if (content.length === 0 && parsed.images.length === 0) return;
    registry.touch(sid);
    // No message-count bump here: the sidebar count is the session-log
    // writer's committed-record tally (record-count.ts), which counts this
    // send exactly once when its input record lands.
    sessionManager.enqueue(sid, content, {
      source: "harness",
      ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    });
    return;
  }

  if (text) {
    registry.touch(sid);
    sessionManager.enqueue(
      sid,
      text,
      clientMessageId !== undefined
        ? { ...(msg.steering === true ? { steering: true } : {}), clientMessageId }
        : msg.steering === true
          ? { steering: true }
          : undefined,
    );
  }
}

export function handleCancel(ctx: RouteContext): void {
  const { ws, msg, registry, bridge } = ctx;
  if (!msg.sessionId) return;
  const managerSid = msg.sessionId as string;
  // Refusal table: cancel on a worker sid is refused. This closes the
  // gap: the plain bridge.cancel below resolved a
  // held worker question UNMARKED (defaults-as-answer, a D10 breach). The
  // refusal leaves the pending HELD for the manager; the kill control is
  // task-side (interrupt_task), and the manager's own cancel route above
  // stays exactly as it is. An ADOPTED worker row gets the honest
  // variant: its task died with the old process -- naming a task control
  // it cannot reach would misstate what can stop it.
  const row = registry.getRow(managerSid);
  if (row?.kind === "worker") {
    SessionRegistry.sendSafe(ws, {
      type: S2C.ERROR,
      message:
        row.adoptedWorker === true
          ? "This adopted subagent has no task left to interrupt: it runs on its adopted continuation, which settles on its own."
          : "Subagent runs are stopped with the task control (interrupt_task), not cancel.",
    });
    return;
  }
  // interrupt() keeps the bus alive for follow-ups; cancel() would abort it.
  registry.getSessionManager().interrupt(managerSid);
  // Unblock a pending question-tool call so it can't hang.
  bridge.cancel(managerSid);
  // D1's bound on the park (manager-gone closure): this manager's run is
  // over, so any of its workers held on a question will never get an
  // answer -- release those held questions IMMEDIATELY, unanswered ("answerer
  // gone, proceed"). Event-driven, no timer involved; the worker tasks
  // themselves are NOT interrupted (a kill is interrupt_task/manager/user
  // territory). The manager's own pending above is untouched by this.
  registry.getTaskManager()?.releaseQuestionsForManager(
    managerSid,
    "the delegating manager's run was cancelled",
  );
}
// Queue cancel/edit (the webui queue box's two affordances). The capability
// is core (MessageBus.cancelQueued/editQueued); this is only the wire face:
// validate the frame, call the bus, answer correlated by requestId. The
// pushed queueUpdate frames re-attest the view on every change either way,
// so the reply's only job is the honest refusal text.
const QUEUE_ITEM_GONE =
  "That message is no longer queued -- it may have already started. Stop/interrupt covers in-flight turns.";

/** A worker row's queue is the task's steer queue, not a bus queue: nothing
 *  "started" in the turn sense, and the task controls are the task's. */
const WORKER_QUEUE_ITEM_GONE =
  "That subagent steer is no longer queued -- the model may have already seen it, or its task has ended.";

/**
 * One session's queue addressee. A worker row owns no bus (its task agent is
 * steered straight onto the agent), so its rows resolve to the TaskManager's
 * worker steer queue; an interactive row keeps the bus. The addressee carries
 * its own refusal text: the two queues fail for different reasons.
 */
function queueOps(
  registry: SessionRegistry,
  sid: string,
): {
  cancel: (id: string) => boolean;
  edit: (id: string, content: string) => boolean;
  gone: string;
} {
  if (registry.getRow(sid)?.kind === "worker") {
    const taskManager = registry.getTaskManager();
    if (taskManager) {
      return {
        cancel: (id) => taskManager.cancelWorkerQueued(sid, id),
        edit: (id, content) => taskManager.editWorkerQueued(sid, id, content),
        gone: WORKER_QUEUE_ITEM_GONE,
      };
    }
  }
  const bus = registry.getSessionManager().getBus(sid);
  return {
    cancel: (id) => bus?.cancelQueued(id) ?? false,
    edit: (id, content) => bus?.editQueued(id, content) ?? false,
    gone: QUEUE_ITEM_GONE,
  };
}

export function handleQueueCancel(ctx: RouteContext): void {
  const { ws, msg, registry } = ctx;
  const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const id = typeof msg.id === "string" ? msg.id : "";
  const requestId = msg.requestId ?? null;
  if (!sid || !id) return;
  const ops = queueOps(registry, sid);
  const ok = ops.cancel(id);
  SessionRegistry.sendSafe(ws, {
    type: S2C.QUEUE_OP_RESULT,
    sessionId: sid,
    requestId,
    ok,
    ...(ok ? {} : { error: ops.gone }),
  });
}

export function handleQueueEdit(ctx: RouteContext): void {
  const { ws, msg, registry } = ctx;
  const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
  const id = typeof msg.id === "string" ? msg.id : "";
  const content = typeof msg.content === "string" ? msg.content : "";
  const requestId = msg.requestId ?? null;
  if (!sid || !id) return;
  if (content.trim() === "") {
    SessionRegistry.sendSafe(ws, {
      type: S2C.QUEUE_OP_RESULT,
      sessionId: sid,
      requestId,
      ok: false,
      error: "Nothing to edit: the replacement is empty.",
    });
    return;
  }
  const ops = queueOps(registry, sid);
  const ok = ops.edit(id, content);
  SessionRegistry.sendSafe(ws, {
    type: S2C.QUEUE_OP_RESULT,
    sessionId: sid,
    requestId,
    ok,
    ...(ok ? {} : { error: ops.gone }),
  });
}
