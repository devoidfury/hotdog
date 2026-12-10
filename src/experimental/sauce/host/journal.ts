// sauce P2: the run journal (DESIGN 4.1 step 6, open item 4). One directory
// per run under `joinDataDir("sauce")/<runId>`; `run.jsonl` is append-only,
// one JSON object per line, fsync'd BEFORE `append` resolves so a record is
// on disk before the act it describes takes effect (the codemode journal's
// durability doctrine -- a crash mid-run reads as started-not-answered,
// never never-asked). Appends serialize on an internal queue, which is what
// lets the seam journal without interleaving.
//
// The digest is the audit trail the model sees; the session log stays the
// truth (open item 4). Lines are caller-supplied plain JSON objects; `ts` is
// stamped when absent. Readers fold tolerantly: a torn tail or a foreign
// line is inert noise (parseJsonLines "warn").
//
// sauce-local rather than codemode's RunJournal: codemode retires under the
// supersede decision (DESIGN 8), and the journal is the one piece sauce must
// outlive it. The reuse is at the right level -- the session-log data-dir
// helper and the JSON-lines parser -- not the codemode module.

import { mkdir, open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { formatError } from "@core/error.ts";
import { joinDataDir } from "@core/session/session-log.ts";
import { logger } from "@utils/logger.ts";
import { parseJsonLines } from "@utils/json-lines.ts";

export const RUN_JOURNAL_FILE = "run.jsonl";

/** Root for all sauce run dirs: `<data-dir>/sauce`. */
export function sauceRunsRoot(): string {
  return joinDataDir("sauce");
}

/** Directory identity for one run (journal + fence scratch). */
export function runDirFor(runId: string): string {
  return join(sauceRunsRoot(), runId);
}

/**
 * Fresh run id: date-ordered stamp plus entropy, safe to embed in a path
 * ([a-z0-9][a-z0-9._-]*), unique per call within a second across processes
 * (pid) and within a process (random).
 */
export function newRunId(now = new Date()): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const stamp =
    `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type JournalLine = Record<string, unknown>;

/**
 * One run's append-only journal. The handle stays open for the run's
 * lifetime: lines append in order, and every append fsyncs BEFORE resolving
 * -- whatever happens to the host afterwards, the line is there.
 */
export class SauceJournal {
  #fh: FileHandle | null;
  #tail: Promise<void> = Promise.resolve();
  #failedWrites = 0;

  private constructor(fh: FileHandle) {
    this.#fh = fh;
  }

  /** Creates the run dir when missing (the fence scratch appears with it). */
  static async open(runDir: string): Promise<SauceJournal> {
    await mkdir(runDir, { recursive: true });
    return new SauceJournal(await open(join(runDir, RUN_JOURNAL_FILE), "a"));
  }

  async append(ev: JournalLine): Promise<void> {
    const line = `${JSON.stringify({ ...ev, ts: ev.ts ?? new Date().toISOString() })}\n`;
    await this.#enqueue(line);
  }

  /** Journal writes that FAILED to land. The settle-once semantics do not
   *  change (a failed write still rejects its caller and the queue survives
   *  it), but a silently swallowed write is a journal that looks complete and
   *  is not -- so the count is readable and the first failure is logged. */
  get failedWrites(): number {
    return this.#failedWrites;
  }

  #enqueue(payload: string): Promise<void> {
    const write = this.#tail.then(async () => {
      if (!this.#fh) throw new Error("sauce journal already closed");
      await this.#fh.appendFile(payload);
      await this.#fh.sync();
    });
    // The queue survives a failed write; the failure still rejects THIS
    // caller (the caller's durability promise is the point of fsync).
    this.#tail = write.catch((e: unknown) => {
      this.#noteFailure(e);
    });
    return write;
  }

  /** One log line for the first failure, then the counter only: a run whose
   *  journal is wedged would otherwise print once per record. */
  #noteFailure(e: unknown): void {
    this.#failedWrites += 1;
    if (this.#failedWrites === 1) {
      logger.warn(`[sauce] journal write failed: ${formatError(e)} -- the run continues; the journal is missing records`);
    }
  }

  async close(): Promise<void> {
    // Close after everything already queued: settle-time ordering means the
    // final records land, not evaporate behind a close().
    const fh = this.#fh;
    await this.#tail.catch(() => {});
    this.#fh = null;
    if (fh) await fh.close();
  }
}

/** Disk view of a run's journal; [] when the file does not exist yet. */
export async function readRunJournal(runDir: string): Promise<JournalLine[]> {
  const text = await readFile(join(runDir, RUN_JOURNAL_FILE), "utf8").catch(() => null);
  if (text === null) return [];
  return parseJsonLines<JournalLine>(text, "warn", "sauce-journal");
}