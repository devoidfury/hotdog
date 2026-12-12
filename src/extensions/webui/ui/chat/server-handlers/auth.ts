// Auth domain: the handshake frames.

import type { ServerHandler } from "./context.ts";
import { versionSkews } from "../../build-info.ts";

export const authHandlers: {
  authRequired: ServerHandler<"authRequired">;
  authError: ServerHandler<"authError">;
  authOk: ServerHandler<"authOk">;
} = {
  authRequired() {
    // Expected empty: the upgrade carries no token; the server holds the
    // socket open until our AUTH message validates.
    return;
  },
  authError(ctx, data) {
    if (data.code === "auth_required") {
      // A message raced ahead of the AUTH handshake; the handshake decides
      // the outcome, so this is not a token failure.
      console.warn("[chat] Message sent before auth completed, ignored");
      return;
    }
    ctx.logger.error("[chat] Auth error:", data.message);
    ctx.authFailed = true;
    ctx.onAuthFailure?.();
    return;
  },
  authOk(ctx, data) {
    // Flip connected last: its effects (flushOutbox FIFO, listLogs) are
    // only legal after AUTH; the server may already be attaching a session
    // (sessionCreated drives the rest). Version skew first: an old daemon
    // is the diagnosis for every mystery error behind it.
    ctx.versionSkewAtom(versionSkews(data.version));
    ctx.connectedAtom(true);
    ctx.flushOutbox();
    ctx.listLogs();
    return;
  },
};
