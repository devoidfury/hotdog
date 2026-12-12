// Workspace-status domain: the workspace-status bridge's two frames (see
// files/status.ts). DATA ARRIVAL IS the capability -- a daemon without a
// provider never sends workspaceStatus, and the feature stays dormant.

import type { ServerHandler } from "./context.ts";
import { ingestWorkspaceStatus, resolveWorkspaceBlob } from "../../files/status.ts";

export const workspaceHandlers: {
  workspaceStatus: ServerHandler<"workspaceStatus">;
  workspaceBlobResponse: ServerHandler<"workspaceBlobResponse">;
} = {
  workspaceStatus(_ctx, data) {
    // Rebuilds the join atom; the badges/tabs/gutters repaint through the
    // app's atom subscription. No transcript side effects.
    ingestWorkspaceStatus(data);
    return;
  },
  workspaceBlobResponse(_ctx, data) {
    // Base-blob reply for the editor gutter (requestId-correlated; the
    // bridge drops stale/unknown ids, refusals settle as misses).
    resolveWorkspaceBlob(data);
    return;
  },
};
