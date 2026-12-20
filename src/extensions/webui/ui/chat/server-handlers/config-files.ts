// Settings/config + workbench file-op replies: the "not session-scoped"
// forwarder family. Each reply rides its own request id; the app drops stale
// ids against its own sequence (the settings-viewer precedent). No transcript
// side effects -- rejections ride the payload's error field, correlated.

import type { ServerHandler } from "./context.ts";

export const configFilesHandlers: {
  configSnapshotResult: ServerHandler<"configSnapshotResult">;
  setConfigKeyResult: ServerHandler<"setConfigKeyResult">;
  editConfigListResult: ServerHandler<"editConfigListResult">;
  cronListed: ServerHandler<"cronListed">;
  listDirResult: ServerHandler<"listDirResult">;
  searchFilesResult: ServerHandler<"searchFilesResult">;
  readFileResult: ServerHandler<"readFileResult">;
  fileOpResult: ServerHandler<"fileOpResult">;
} = {
  configSnapshotResult(ctx, data) {
    // The settings viewer's snapshot reply (not session-scoped); the app
    // drops stale ids. No transcript side effects.
    ctx.onConfigSnapshot?.(data.requestId, data);
    return;
  },
  setConfigKeyResult(ctx, data) {
    // The settings editor's write reply (not session-scoped); the app
    // drops stale ids against its own save sequence. No transcript side
    // effects -- rejections ride the payload's error field, correlated.
    ctx.onSetConfigKey?.(data.requestId, data);
    return;
  },
  editConfigListResult(ctx, data) {
    // The provider add/remove reply (not session-scoped); the app drops
    // stale ids against its own list sequence. No transcript side
    // effects -- rejections ride the payload's error field, correlated.
    ctx.onEditConfigList?.(data.requestId, data);
    return;
  },
  cronListed(ctx, data) {
    // The cron panel's post-op list (not session-scoped); the app drops
    // stale ids. No transcript side effects -- a refusal rides `error`.
    ctx.onCronListed?.(data.requestId, data);
    return;
  },
  listDirResult(ctx, data) {
    // The workbench file tree's listing reply (not session-scoped); the
    // tree state drops stale ids by its pending map. No transcript side
    // effects -- rejections ride the payload's error field, correlated.
    ctx.onListDir?.(data.requestId, data);
    return;
  },
  searchFilesResult(ctx, data) {
    // The palette's quick-open reply; same doctrine.
    ctx.onSearchFiles?.(data.requestId, data);
    return;
  },
  readFileResult(ctx, data) {
    // The workbench file viewer's page reply; same doctrine.
    ctx.onReadFile?.(data.requestId, data);
    return;
  },
  fileOpResult(ctx, data) {
    // The write family's reply (create/rename/delete/save); the app
    // matches it by its own op id. No transcript side effects --
    // rejections ride the payload's error field, correlated.
    ctx.onFileOp?.(data.requestId, data);
    return;
  },
};
