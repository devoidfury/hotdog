// Subagent task feed domain. The feed is server-global (not per active
// session), so it is handled before the message-list/session guards. The
// viewed task's deltas additionally ride straight into the main transcript's
// MessageListManager (imperative DOM path -- no App repaint).

import type { ServerHandler } from "./context.ts";

export const taskHandlers: {
  taskList: ServerHandler<"taskList">;
  taskUpdate: ServerHandler<"taskUpdate">;
  taskControl: ServerHandler<"taskControl">;
} = {
  taskList(ctx, data) {
    // The attach burst ends with the socket's task snapshot, scoped to the
    // ATTACHED session; task rows carry the MANAGER's id, so a WORKER-row
    // attach ships an empty one -- accepting it would delete the parent
    // card's Subagents section. While a worker row is the view the board
    // stands as last attested; every non-worker attach re-attests it
    // wholesale. (Known ceiling: a reconnect identity that IS a worker
    // attaches without ever having seen the manager's board.)
    if (!ctx.sessionViewAtom().workerView) ctx.tasksAtom(data.tasks.slice());
    return;
  },
  taskUpdate(ctx, data) {
    ctx.observeTaskDelta(ctx.upsertTask(data.task), data.task);
    return;
  },
  taskControl(ctx, data) {
    // Requester-only reply to our taskFollowup/taskInterrupt: a refusal
    // must not pass silently, it lands as the app's honest toast. "Stop"
    // is the composer's word for the interrupt action (the sidebar row's
    // "Cancel subagent" rides the same frame, so one wording covers both).
    ctx.onTaskControl?.(data);
    return;
  },
};
