/// <reference lib="dom" />
// The webui send outbox: prompts written to localStorage BEFORE the socket
// is touched, removed when the server's userMessage echo carries their id
// back. Rows survive a reload marked queued; the reconnect flush re-sends
// FIFO and the server's per-session id admission (websocket send-dedupe)
// makes retries no-ops. Attachments NEVER ride here -- base64 in
// localStorage would blow the quota on the first paste; the row keeps a
// flag so a restored row can say they were dropped. A failed write reports
// false: an unpersisted prompt must stay in the composer, not "queue" into
// a throw.

import { type DraftStorage } from "./draft.ts";

const OUTBOX_STORAGE_KEY = "hotdog-webui-outbox";
export { OUTBOX_STORAGE_KEY };

export const OUTBOX_MAX = 50;

/** Every session's rows share ONE localStorage key and a server-side-dead
 *  session never acks its own (its enqueue silently no-ops), so a per-
 *  session cap alone leaves the key boundless: global ceiling, oldest rows
 *  (by ts, across sessions) die first. */
export const OUTBOX_MAX_TOTAL_ROWS = 200;

/** Rows older than this at flush time are dropped, not re-sent: a day
 *  later, an unacked prompt answers to a session nobody is waiting on. */
export const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

export interface OutboxEntry {
  id: string;
  text: string;
  ts: number;
  /** The send carried attachments; their bytes live only in memory. */
  att?: true;
  /** The send rode steering; the flush replays it as a steer, not a turn. */
  steer?: true;
}

function browserStorage(): DraftStorage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: DraftStorage): DraftStorage | null {
  return storage ?? browserStorage();
}

type OutboxMap = Record<string, OutboxEntry[]>;

/** Stored map read; garbage decodes to empty (a broken record costs the queue, never the app). */
function readMap(s: DraftStorage): OutboxMap {
  try {
    const raw = s.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: OutboxMap = {};
    for (const [sid, rows] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(rows)) continue;
      const clean = rows.filter(
        (r): r is OutboxEntry =>
          !!r &&
          typeof r === "object" &&
          typeof (r as OutboxEntry).id === "string" &&
          (r as OutboxEntry).id !== "" &&
          typeof (r as OutboxEntry).text === "string",
      );
      if (clean.length > 0) out[sid] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(s: DraftStorage, map: OutboxMap): boolean {
  try {
    if (Object.keys(map).length === 0) s.removeItem(OUTBOX_STORAGE_KEY);
    else s.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    // quota exceeded / blocked storage: report the failure so the composer
    // keeps its text.
    return false;
  }
}

/** Global ceiling, oldest-first by ts across every session. */
function enforceTotal(map: OutboxMap): void {
  let total = 0;
  for (const rows of Object.values(map)) total += rows.length;
  if (total <= OUTBOX_MAX_TOTAL_ROWS) return;
  const all = Object.entries(map).flatMap(([sid, rows]) => rows.map((row) => ({ sid, row })));
  all.sort((a, b) => a.row.ts - b.row.ts);
  for (const { sid, row } of all.slice(0, total - OUTBOX_MAX_TOTAL_ROWS)) {
    const kept = map[sid]!.filter((r) => r.id !== row.id);
    if (kept.length === 0) delete map[sid];
    else map[sid] = kept;
  }
}

/** Queue one prompt. False when the session's queue is at OUTBOX_MAX or the
 *  persist failed (the caller refuses visibly; nothing was cleared or sent). */
export function appendOutbox(
  sessionId: string,
  entry: OutboxEntry,
  storage?: DraftStorage,
): boolean {
  const s = resolveStorage(storage);
  if (!s) return true; // no storage: the send rides the socket posture only
  const map = readMap(s);
  const rows = map[sessionId] ?? [];
  if (rows.some((r) => r.id === entry.id)) return true;
  if (rows.length >= OUTBOX_MAX) return false;
  map[sessionId] = [...rows, entry];
  enforceTotal(map);
  return writeMap(s, map);
}

/** FIFO rows for one session. */
export function loadOutbox(sessionId: string, storage?: DraftStorage): OutboxEntry[] {
  const s = resolveStorage(storage);
  if (!s) return [];
  return readMap(s)[sessionId] ?? [];
}

/** Every session with pending rows (the authOk flush walks these). */
export function outboxSessions(storage?: DraftStorage): string[] {
  const s = resolveStorage(storage);
  if (!s) return [];
  return Object.keys(readMap(s));
}

/** Drop rows older than the TTL (dead sessions never ack). True when
 *  anything went. */
export function pruneExpiredOutbox(now: number, storage?: DraftStorage): boolean {
  const s = resolveStorage(storage);
  if (!s) return false;
  const map = readMap(s);
  let dropped = false;
  for (const [sid, rows] of Object.entries(map)) {
    const kept = rows.filter((r) => now - r.ts <= OUTBOX_TTL_MS);
    if (kept.length === rows.length) continue;
    dropped = true;
    if (kept.length === 0) delete map[sid];
    else map[sid] = kept;
  }
  if (dropped) writeMap(s, map);
  return dropped;
}

/** Ack: the echo carried this id -- drop the row. */
export function removeOutbox(
  sessionId: string,
  id: string,
  storage?: DraftStorage,
): void {
  const s = resolveStorage(storage);
  if (!s) return;
  const map = readMap(s);
  const rows = map[sessionId];
  if (!rows) return;
  const kept = rows.filter((r) => r.id !== id);
  if (kept.length === rows.length) return;
  if (kept.length === 0) delete map[sessionId];
  else map[sessionId] = kept;
  writeMap(s, map);
}
