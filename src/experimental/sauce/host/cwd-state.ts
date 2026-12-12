// sauce P3: the per-session cwd state (owner ruling B, 2026-12-11). Today
// every sauce call starts at the workspace root: the broker's cd state dies
// with its run, so `cd "dir"` in one call never reaches the next. This module
// is the persistence layer -- a process-wide map from the harness SESSION
// identity to that session's last cd state (an absolute, workspace-resolved
// path).
//
// The key is the caller's to supply: runSauce takes `sessionKey` (the tool
// wiring passes the agent's sessionId) and re-resolves whatever the store
// holds against the workspace on entry (run.ts), so persistence never
// bypasses resolveSafe and a stale or broken entry falls back to the root.
// No session key = no persistence = the pre-ruling behavior (byte-for-byte:
// every call starts at the workspace root).
//
// A fresh session has no entry and starts at the workspace root. Entries are
// tiny (a session id -> a path); the map lives for the process, like every
// other per-session harness state.

/** The last cd state per session key. */
const cwdBySession = new Map<string, string>();

/** The session's persisted cwd, or undefined when the session has none
 *  (a fresh session, or a caller that passed no session key). */
export function readSessionCwd(sessionKey: string): string | undefined {
  return cwdBySession.get(sessionKey);
}

/** Persist the session's cwd after a run. The value is whatever the broker
 *  ended at (its #cwd is only ever moved by a SUCCESSFUL cd -- a refused cd
 *  never moves it), so the entry is always a path the fence already accepted
 *  once; run.ts still re-resolves it against the workspace on entry. */
export function writeSessionCwd(sessionKey: string, cwd: string): void {
  cwdBySession.set(sessionKey, cwd);
}

/** Drop every entry (tests: session isolation between cases). */
export function clearSessionCwdState(): void {
  cwdBySession.clear();
}