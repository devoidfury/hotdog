// Idempotent admission of webui sends carrying a clientMessageId. Per live
// session a bounded recently-admitted set answers in O(1); the session's
// first id since process start seeds the set from the durable log, so a
// restart still dedupes a reconnect flush. Window bounds on the constants.

import { readSessionEntries, LOG_SOURCE } from "@core/session/session-log.ts";
import {
  MAX_SEEN_CLIENT_MESSAGE_IDS,
  MAX_SEEN_ID_SESSIONS,
} from "./constants.ts";

interface SeenIds {
  /** Insertion-ordered (Set) -- the first entry is the oldest. */
  ids: Set<string>;
  /** The session's ONE durable-log read; every caller awaits it before
   *  deciding, so two tabs flushing on one reconnect never judge against
   *  the empty pre-seed set. */
  seeding?: Promise<Set<string>>;
}

const sessions = new Map<string, SeenIds>();

/** The log's INPUT/PROMPT ids, newest window-many. An unreadable log
 *  degrades admission to the live-process window only (empty seed). */
async function readSeed(sessionId: string): Promise<Set<string>> {
  try {
    const entries = await readSessionEntries(sessionId, { full: true });
    const logIds: string[] = [];
    for (const e of entries) {
      if (
        (e.source === LOG_SOURCE.INPUT || e.source === LOG_SOURCE.PROMPT) &&
        typeof e.clientMessageId === "string" &&
        e.clientMessageId !== ""
      ) {
        logIds.push(e.clientMessageId);
      }
    }
    return new Set(logIds.slice(-MAX_SEEN_CLIENT_MESSAGE_IDS));
  } catch {
    return new Set();
  }
}

/** True when this (sessionId, clientMessageId) is admitted (first sight);
 *  false on a duplicate -- the caller must no-op the enqueue and answer with
 *  the id's echo instead. */
export async function admitClientMessageId(
  sessionId: string,
  clientMessageId: string,
): Promise<boolean> {
  let seen = sessions.get(sessionId);
  if (!seen) {
    seen = { ids: new Set() };
    sessions.set(sessionId, seen);
    if (sessions.size > MAX_SEEN_ID_SESSIONS) {
      const oldest = sessions.keys().next();
      if (!oldest.done) sessions.delete(oldest.value);
    }
  }
  if (seen.ids.has(clientMessageId)) return false;
  if (!seen.seeding) seen.seeding = readSeed(sessionId);
  const logIds = await seen.seeding;
  // Merge the seed (Set.add: a racing sibling's merge is a no-op); the id
  // may already be admitted by a racer, so the check runs on the merged set.
  for (const id of logIds) seen.ids.add(id);
  if (seen.ids.has(clientMessageId)) return false;
  seen.ids.add(clientMessageId);
  while (seen.ids.size > MAX_SEEN_CLIENT_MESSAGE_IDS) {
    const oldest = seen.ids.values().next();
    if (oldest.done) break;
    seen.ids.delete(oldest.value);
  }
  return true;
}
