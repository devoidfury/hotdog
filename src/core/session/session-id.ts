// The leaf, not session-log.ts: the browser bundle cannot carry that module's
// sqlite-backed index, and a copy of the gate would drift from the server's.
// session-log.ts re-exports it for the server-side callers.

/** Allows hand-supplied IDs (e.g. CLI --session) while rejecting path separators and `..` traversal. */
export const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** True when the id can be safely embedded in a sessions-dir file name. */
export function isSafeSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}