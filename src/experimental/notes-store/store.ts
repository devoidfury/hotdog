// notes-store storage: one snapshot document per session under the data dir.
//
// WHY NOT THE SESSION LOG. The log would carry a notes record type, but the
// record vocabulary (LOG_SOURCE) is core's: a new type needs a sanctioned
// source string, which is a core change this extension cannot make, and
// replay only tolerates unknown sources by ignoring them. The log is also
// append-only, so note() overwrites would append a fresh record every time
// and grow the audit file without bound -- the store's caps bound LIVE
// state, never log bytes. And the log is a user-facing audit surface
// (session viewer, search): model scratch values would surface there, an
// exposure path this design never intended. Writing through the log also
// means reaching into the session-log extension's private write queue and
// its hook-append ordering rules.
//
// So: a per-session sidecar, `<data-dir>/notes-store/<sessionId>.json` --
// the data dir is hotdog-owned runtime output (the codemode run store and
// the desktop lockfile live there the same way). One JSON document,
// rewritten whole on every note(): overwrite semantics are natural, the
// file never outgrows the live state, and a reader never sees a torn write.
// Atomic replace is a sibling temp file renamed ONTO the target
// (rename(2) replaces atomically -- the lane-ledger pattern; fs-atomic's
// createExclusive covers exclusive creation, not replacement).
//
// LIFETIME. The file is keyed by session id: it survives process restart
// and session resume (a resumed session re-reads it), and no other session
// can name it. Rewind (/rewind, /clear) rewrites the conversation epoch and
// never touches the sidecar: notes outlive a rewind, because the store is
// harness-side state, not context. Nothing deletes the file yet (no GC on
// session deletion -- a follow-up), so sidecars accumulate like codemode
// run dirs until then.
//
// VALUES ARE INERT. A value is stored and retrieved verbatim: no template
// expansion, no interpretation, no execution. The `$N$` expansion lever
// (expand.ts) READS the store to expand markers in model output; the values
// themselves stay inert -- a marker inside a stored value is literal text.
//
// CAPS are constants, not config (tuning them needs a documented reason):
// key grammar [a-zA-Z][a-zA-Z0-9_.-]{0,63}, value <= 64 KiB UTF-8, <= 200
// entries, total <= 1 MiB. The total counts ENTRY bytes (key + value, the
// codemode store's accounting): 200 x 64 KiB of values could reach 12.5
// MiB, so for large values the total cap is the binding one.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentError, formatError } from "@core/error.ts";
import { joinDataDir, isSafeSessionId } from "@core/session/session-log.ts";
import { logger } from "@utils/logger.ts";

/** Keys: a letter first, then up to 63 letters/digits/underscore/dot/dash. */
export const NOTE_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

export const VALUE_MAX_BYTES = 64 * 1024;
export const MAX_ENTRIES = 200;
export const TOTAL_MAX_BYTES = 1024 * 1024;

/** Snapshot document version. A document carrying anything else is refused. */
export const DOCUMENT_VERSION = 1;

/** Root for all notes sidecars: `<data-dir>/notes-store`. */
export function notesStoreDir(): string {
  return joinDataDir("notes-store");
}

/** The sidecar path for one session id, behind the session-id safety gate
 *  (the same gate sessionPath() applies, so a hostile id cannot escape the
 *  dir through the file name). */
export function notesStorePath(sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new AgentError(
      `Invalid session id for notes store: ${JSON.stringify(String(sessionId).slice(0, 80))}`,
    );
  }
  return join(notesStoreDir(), `${sessionId}.json`);
}

/** The key-grammar verdict as a model-facing message, or null when the key
 *  is admissible. Shared by note() and recall() so both refuse identically. */
export function validateNoteKey(key: unknown): string | null {
  if (typeof key !== "string" || key === "") {
    return "notes-store: key must be a non-empty string";
  }
  if (!NOTE_KEY_PATTERN.test(key)) {
    return (
      `notes-store: key ${JSON.stringify(key.slice(0, 80))} does not match the key grammar ` +
      "[a-zA-Z][a-zA-Z0-9_.-]{0,63} (a letter first, then up to 63 letters, digits, underscore, dot, or dash)"
    );
  }
  return null;
}

export interface NoteEntryInfo {
  key: string;
  /** UTF-8 bytes of the value (what the caps measure). */
  bytes: number;
}

interface Snapshot {
  v: number;
  entries: Array<[string, string]>;
}

/**
 * One session's store: an in-memory Map (insertion order, last write keeps
 * its position) backed by the snapshot document. note() serializes through
 * a write chain -- validate, project, write, adopt -- so two concurrent
 * notes cannot both pass a cap against the same pre-write state, and a
 * failed write leaves memory untouched (the retry is safe: note() overwrites).
 */
export class NotesStore {
  #path: string;
  #dir: string;
  #base: string;
  #entries = new Map<string, string>();
  #totalBytes = 0;
  #writeChain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
    this.#dir = path.slice(0, path.lastIndexOf("/"));
    this.#base = path.slice(path.lastIndexOf("/") + 1);
  }

  /** Open (or start empty when the sidecar is absent) one session's store.
   *  A corrupt snapshot warns and starts empty: scratch state is not an
   *  audit source, and a blocked session over a broken sidecar is worse
   *  than lost scratch. The corrupt bytes stand until the first note()
   *  renames a fresh snapshot over them. */
  static async open(sessionId: string): Promise<NotesStore> {
    const store = new NotesStore(notesStorePath(sessionId));
    let text: string | null;
    try {
      text = await readFile(store.#path, "utf8");
    } catch (e: unknown) {
      // Absent is the common case (a fresh session never wrote one); any
      // other read error degrades the same way -- an empty store, loud in
      // the debug log, never a blocked session.
      logger.debug(`[notes-store] ${store.#path}: no readable snapshot: ${formatError(e)}`);
      return store;
    }
    try {
      const doc = JSON.parse(text) as Snapshot;
      if (doc?.v !== DOCUMENT_VERSION || !Array.isArray(doc.entries)) {
        throw new Error(`unsupported snapshot (v=${String(doc?.v)})`);
      }
      for (const pair of doc.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [key, value] = pair as [unknown, unknown];
        if (typeof key !== "string" || typeof value !== "string") continue;
        // Re-validate every key on hydration: the file is harness-written,
        // but a hand-edited or foreign document must not smuggle a
        // prototype-shaped or oversized key in. Map insertion keeps the
        // prototype surface out entirely.
        if (validateNoteKey(key) !== null) continue;
        store.#entries.set(key, value);
      }
      store.#totalBytes = [...store.#entries].reduce(
        (sum, [k, v]) => sum + Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8"),
        0,
      );
    } catch (e: unknown) {
      logger.warn(`[notes-store] ${store.#path}: corrupt snapshot, starting empty: ${formatError(e)}`);
      store.#entries.clear();
      store.#totalBytes = 0;
    }
    return store;
  }

  /** Store value under key. Resolves to a model-facing error message, or
   *  null when stored. Overwrites in place (position kept); the totals
   *  subtract the old entry's bytes. */
  async note(key: string, value: string): Promise<string | null> {
    const run = this.#writeChain.then(() => this.#commitNote(key, value));
    // The chain survives a failed write; the caller still sees the rejection.
    this.#writeChain = run.catch(() => undefined);
    return run;
  }

  /** The stored value, or undefined when the key has no note. */
  get(key: string): string | undefined {
    return this.#entries.get(key);
  }

  /** Keys in insertion order with value sizes. Never carries values. */
  entries(): NoteEntryInfo[] {
    return [...this.#entries].map(([key, value]) => ({
      key,
      bytes: Buffer.byteLength(value, "utf8"),
    }));
  }

  count(): number {
    return this.#entries.size;
  }

  totalBytes(): number {
    return this.#totalBytes;
  }

  async #commitNote(key: string, value: string): Promise<string | null> {
    const keyErr = validateNoteKey(key);
    if (keyErr) return keyErr;
    if (typeof value !== "string") {
      return "notes-store: value must be a string";
    }
    const keyBytes = Buffer.byteLength(key, "utf8");
    const valueBytes = Buffer.byteLength(value, "utf8");
    if (valueBytes > VALUE_MAX_BYTES) {
      return `notes-store: value is ${valueBytes} bytes, over the ${VALUE_MAX_BYTES}-byte value cap`;
    }
    const existing = this.#entries.get(key);
    const oldBytes =
      existing === undefined ? 0 : keyBytes + Buffer.byteLength(existing, "utf8");
    if (existing === undefined && this.#entries.size >= MAX_ENTRIES) {
      return `notes-store: the store holds ${this.#entries.size} notes, at the ${MAX_ENTRIES}-entry cap`;
    }
    const nextTotal = this.#totalBytes - oldBytes + keyBytes + valueBytes;
    if (nextTotal > TOTAL_MAX_BYTES) {
      return `notes-store: total would be ${nextTotal} bytes, over the ${TOTAL_MAX_BYTES}-byte total cap`;
    }
    // Project the new document BEFORE adopting: memory moves only when the
    // bytes land, so a failed write leaves the store as it was.
    const projected: Array<[string, string]> = [];
    for (const [k, v] of this.#entries) {
      projected.push(k === key ? [key, value] : [k, v]);
    }
    if (existing === undefined) projected.push([key, value]);
    const doc: Snapshot = { v: DOCUMENT_VERSION, entries: projected };
    await this.#writeSnapshot(JSON.stringify(doc));
    this.#entries.set(key, value);
    this.#totalBytes = nextTotal;
    return null;
  }

  /** Whole-document atomic replace: sibling temp, then rename(2) onto the
   *  target. The temp is a hidden sibling (leading dot) so it never matches
   *  a prefix glob of the store, the same discipline fs-atomic keeps. */
  async #writeSnapshot(doc: string): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    const tmp = join(
      this.#dir,
      `.${this.#base}.new-${process.pid}-${randomBytes(4).toString("hex")}`,
    );
    try {
      await writeFile(tmp, doc, "utf8");
      await rename(tmp, this.#path);
    } catch (e: unknown) {
      try {
        await rm(tmp, { force: true });
      } catch (cleanupErr: unknown) {
        logger.debug(`[notes-store] temp cleanup failed for ${tmp}: ${formatError(cleanupErr)}`);
      }
      throw e;
    }
  }
}

/**
 * Per-process registry of open stores, keyed by session id: one instance
 * serves every session in the process (webui hosts many). The cached entry
 * is the open promise, so concurrent callers share one open; a failed open
 * evicts itself instead of poisoning later calls. SESSION_END drops the
 * cache entry -- the sidecar stays on disk, and a resumed session re-reads
 * it. (A note() in flight when the session ends still lands its snapshot;
 * cross-process races on one session id are out of scope, the same posture
 * as the session log's per-process append queue.)
 */
export class NotesStoreRegistry {
  #stores = new Map<string, Promise<NotesStore>>();

  for(sessionId: string): Promise<NotesStore> {
    const cached = this.#stores.get(sessionId);
    if (cached) return cached;
    const opening = NotesStore.open(sessionId).catch((e: unknown) => {
      if (this.#stores.get(sessionId) === opening) this.#stores.delete(sessionId);
      throw e;
    });
    this.#stores.set(sessionId, opening);
    return opening;
  }

  /** Drop the in-memory entry (session ended). The sidecar persists. */
  forget(sessionId: string): void {
    this.#stores.delete(sessionId);
  }
}
