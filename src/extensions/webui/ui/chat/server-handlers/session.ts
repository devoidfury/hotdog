// Session/attach domain: the frames that land or move the attached session,
// plus the profile channel. These run before the messageList gate: a
// sessionCreated can precede the manager build.

import type { ServerHandler } from "./context.ts";
import { ATTACHED_VIEW } from "../chat-view-state.ts";
import type { SessionInfo } from "../../sidebar/sessions.tsx";

export const sessionHandlers: {
  sessionCreated: ServerHandler<"sessionCreated">;
  sessionDeleted: ServerHandler<"sessionDeleted">;
  sessions: ServerHandler<"sessions">;
  profiles: ServerHandler<"profiles">;
  profileSwitched: ServerHandler<"profileSwitched">;
} = {
  sessionCreated(ctx, data) {
    // A notify-flagged frame is the createSession fanout to the OTHER tabs:
    // a notice that a session exists, never an attach directive. Do not
    // touch the view (no atom writes, no replay seam) -- the tab keeps
    // whatever it was looking at.
    if (data.notify === true) return;
    // The attach landed: the failed-attach window is over; later error
    // frames are real turn errors again.
    ctx.pendingSubagentAttach = null;
    ctx.sessionIdAtom(data.sessionId);
    // The attach IS the look: a landed attach (switch, resume, or the
    // reconnect landing on the remembered session) clears the dot.
    ctx.clearCatchup(data.sessionId);
    ctx.noteCatchupLook(data.sessionId);
    ctx.sessionTitleAtom(data.title ?? null);
    ctx.currentModelAtom(data.currentModel || "");
    if (data.profile) {
      ctx.currentProfileAtom(data.profile);
    }
    if (data.models && data.models.length > 0) {
      ctx.modelsAtom(data.models);
    }
    ctx.reasoningEffortAtom(
      typeof data.effectiveReasoningEffort === "string" ? data.effectiveReasoningEffort : null,
    );
    ctx.reasoningSourceAtom(typeof data.reasoningEffortSource === "string" ? data.reasoningEffortSource : null);
    ctx.sttEnabledAtom(Boolean(data.sttEnabled));
    ctx.toolExecAtom(data.toolExec ?? "");
    // Reconnect identity: remember the session for the next reconnect.
    ctx.saveSessionId(data.sessionId);
    // The replay burst follows this message (up to the cursor report);
    // those events must not mark the transcript dirty -- the attach
    // replaces it (full) or keeps it clean (delta).
    ctx.replayPending = true;
    ctx.attachCursor = null;
    ctx.dirtySinceAttach = false;
    // An attach (switch-back, resume, or reconnect) replaces the visible
    // context; log view ends with it (app.onSessionCreated clears its
    // mirror). The view's KIND rides the payload: a worker-row attach IS
    // the subagent view, so the chrome and the question surface follow.
    ctx.viewedLogId = null;
    const viewKind = data.kind === "subagent" ? "subagent" : null;
    ctx.sessionKindAtom(viewKind);
    ctx.sessionParentAtom(typeof data.parentSessionId === "string" ? data.parentSessionId : null);
    // The named view state follows the attach: an in-flight peek or
    // search seek dies with it, and the worker-row kind IS the composer's
    // steer posture.
    ctx.peekTargetId = null;
    ctx.takeoverPending = false;
    ctx.seek = null;
    ctx.sessionViewAtom({
      mode: "attached",
      attachedId: data.sessionId,
      subjectId: null,
      workerView: viewKind === "subagent",
      note: null,
    });
    // A watcher sees a worker's question but can never answer it: the card
    // renders read-only, awaiting the delegating manager. The flag also
    // lands on the manager onSessionCreated builds AFTER this frame
    // (setSession re-applies it), so the two orders never hand a worker
    // an interactive card. An ADOPTED worker has no delegating lane left
    // to await: its questions answer from this pane.
    ctx.questionReadOnlyWanted = viewKind === "subagent" && data.adopted !== true;
    ctx.messageList?.setQuestionReadOnly(ctx.questionReadOnlyWanted);
    // A worker row is steered, not edited.
    ctx.refreshEditAffordances();
    // On page reload the server can send working state before
    // sessionCreated, so restore it from the map here. The chat-log tell
    // needs no restore: the attach burst ends by re-posting this
    // session's working value (attach.ts), which noteWorking sees once
    // setSession has built the manager.
    const createdSid = data.sessionId;
    if (ctx.sessionWorkingMap.has(createdSid)) {
      ctx.workingAtom(ctx.sessionWorkingMap.get(createdSid) ?? false);
    }
    ctx.onSessionCreated?.({ sessionId: data.sessionId, replayDelta: data.replayDelta === true });
    // An attach is always the epoch view: a position view's coordinates
    // die with it.
    ctx.viewAtFullLog = false;
    ctx.attestSubSessions(data.subSessions);
    // Lazy history: a windowed FULL replay says so on its own frame; a
    // delta for the SAME session keeps the window head the transcript
    // still holds; any other attach starts with nothing older until its
    // frames attest otherwise. AFTER onSessionCreated because that call
    // builds/clears the manager the flag lands on.
    if (data.replayDelta === true && ctx.historyWindow && ctx.historyWindow.id === createdSid) {
      // keep as-is
    } else if (data.hasOlder === true && typeof data.oldestIndex === "number") {
      ctx.historyWindow = {
        id: createdSid,
        oldestIndex: data.oldestIndex,
        epochToken: typeof data.epochToken === "number" ? data.epochToken : null,
        fullLog: false,
      };
    } else {
      ctx.historyWindow = null;
    }
    ctx.olderInFlight = null;
    ctx.messageList?.setHasOlder(ctx.historyWindow !== null);
    return;
  },
  sessionDeleted(ctx, data) {
    // Any tab's delete lands here: the app drops the dead row's stale
    // pin mark (the server store is already pruned by the handler).
    ctx.onSessionDeleted?.(data.sessionId);
    if (data.sessionId === ctx.sessionIdAtom()) {
      if (ctx.messageList) ctx.messageList.clear();
      ctx.sessionIdAtom(null);
      ctx.sessionTitleAtom(null);
      ctx.currentModelAtom("");
      ctx.reasoningEffortAtom(null);
      ctx.reasoningSourceAtom(null);
      // The remembered session is gone: the next reconnect takes the
      // default attach, not a dead id.
      ctx.saveSessionId(null);
      ctx.attachCursor = null;
      ctx.dirtySinceAttach = false;
      // The view cannot keep naming a dead attachment: attached views
      // fall back to "attached to nothing"; a peek/observe keeps its
      // subject on screen with the attach honestly shown as gone.
      {
        const v = ctx.sessionViewAtom();
        ctx.sessionViewAtom(v.mode === "attached" ? { ...ATTACHED_VIEW } : { ...v, attachedId: null });
      }
    }
    return;
  },
  sessions(ctx, data) {
    const sessions = data.sessions;
    const activeSession = sessions.find(s => s.id === ctx.sessionIdAtom());
    if (activeSession) {
      if (activeSession.profile) {
        ctx.currentProfileAtom(activeSession.profile);
      }
      // The list is authoritative for the active session's title
      // (e.g. after a rename from this or another tab).
      ctx.sessionTitleAtom(activeSession.title ?? null);
    }
    // Diff the stamp (and prune dead dots) BEFORE the repaint reads it:
    // onSessionsUpdate renders the cards from these same frames.
    ctx.observeSidecarStamps(data.sessions as SessionInfo[]);
    ctx.onSessionsUpdate?.(data.sessions as SessionInfo[], ctx.sessionIdAtom());
    return;
  },
  profiles(ctx, data) {
    ctx.profilesAtom(data.profiles);
    return;
  },
  profileSwitched(ctx, data) {
    if (data.success) {
      const switched = data.profile || "default";
      ctx.currentProfileAtom(switched);
      // The confirm bubble is a transcript write; it stays out of the
      // log window while one is open (atoms still update either way).
      if (ctx.viewedLogId === null) ctx.messageList?.addSystemMessage(switched);
    }
    return;
  },
};
