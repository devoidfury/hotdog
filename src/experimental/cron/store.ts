/**
 * Durable task store plus per-fire claim files.
 *
 * Layout under the hotdog data dir (joinDataDir, the same convention
 * sessions/ and workflows/ use), one directory per workspace so two checkouts
 * never share a task list:
 *
 *   <dataDir>/cron/<workspace-slug>/tasks.json   the task list
 *   <dataDir>/cron/<workspace-slug>/claims/      one file per fired slot
 *
 * Claims are the cross-process ownership seam (zeroclaw's atomic SQL claim,
 * atomic-agent's exclusive-create posture). A fire claims
 * `claims/<taskId>-<slot>.claim` with an exclusive create: the loser of a race
 * sees EEXIST and does not fire, so two processes watching the same store file
 * deliver one run at a time. The guarantee is at-most-one CONCURRENT delivery
 * with at-least-once retry on crash: a crash after the enqueue but before the
 * save leaves the claim behind, and sweeping the dead pid re-opens the slot,
 * so that one slot can fire a second time later. Claims are fail-open: a
 * filesystem error means ownership is unknowable, and an unknowable claim must
 * not silence the scheduler forever, so the fire proceeds.
 *
 * Stale claims are swept by liveness, not by age alone: a claim whose pid is
 * dead on THIS host goes early, and every claim -- foreign or not -- older
 * than the TTL goes (a pid recycled onto a live process, or a host that does
 * not share this pid namespace). Sweeping runs at scheduler start and on the
 * slow tick (before the tick's disabled/zero-task early returns).
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { createExclusive } from "@utils/fs-atomic.ts";
import { pidAlive } from "@utils/process-group.ts";
import { joinDataDir } from "@core/session/session-log.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";

/** A claim older than this is swept regardless of what its pid says. */
export const DEFAULT_CLAIM_TTL_MS = 3_600_000;

/** Expression text cap: the tick reparses every stored expression at 1 Hz, so
 *  an unbounded comma list (up to the model/handler input size) would be a
 *  persistent CPU sink. 512 chars is generous for any hand-written 5-field
 *  expression (a fully enumerated field is ~180). Enforced at add time AND
 *  on load, so a hand-edited file cannot smuggle one past the cap. */
export const MAX_EXPR_CHARS = 512;

/** Task names are claim-file identities and list keys: no slashes, no spaces,
 *  bounded. Enforced at add/rename time AND on load (see isTask). */
export const TASK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Prompt cap: the tool is default-on and autonomous, so a model must not be
 *  able to persist unbounded prompt text. Enforced at add time AND on load. */
export const MAX_PROMPT_CHARS = 8192;

/** Failure-snippet cap: lastRun.error is worker error text persisted verbatim;
 *  a load must not accept an unbounded snippet from a hand-edited file. */
export const MAX_ERROR_CHARS = 4096;

/** Temp-file sequence for save(); unique per call within a process. */
let saveTmpSeq = 0;

/** Who authored a task's prompt: the cron tool's model, or a human surface
 *  (`hotdog cron add`, /cron, the webui panel). Rides the fire as the spawned
 *  worker's prompt provenance, so a human-created task does not escape as
 *  untrusted. Absent on pre-field stores: read as "model" (the conservative
 *  default). */
export type CronTaskOrigin = "model" | "user";

/** The last fire's outcome, recorded when the worker session completes. The
 *  worker's durable log is the only full record; this is the panel/list
 *  summary of it. */
export interface CronLastRun {
  atMs: number;
  ok: boolean;
  /** Failure snippet (worker error text), present when ok is false. */
  error?: string;
}

export interface CronTask {
  id: string;
  /** Cron expression or @shortcut, stored as authored. */
  expr: string;
  prompt: string;
  /** Author of the prompt; absent = "model" (see CronTaskOrigin). */
  origin?: CronTaskOrigin;
  /** Worker profile the fire spawns under; absent = the cron default
   *  (CRON_DEFAULT_PROFILE, copied from the resolved task-default profile). */
  profile?: string;
  /** False = one-shot: removed after its fire. */
  recurring: boolean;
  createdAt: number;
  /** Slot ms of the last fire, or null when it has never fired. */
  lastDispatch: number | null;
  /** Last worker completion, or null/absent when it has never run. */
  lastRun?: CronLastRun | null;
}

/** Stable, readable directory name for a workspace path: 60-char prefix plus
 *  an 8-hex SHA-1 suffix (32 bits -- distinct in practice, not provably). */
export function workspaceSlug(dir: string): string {
  const clean = dir.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  const hash = createHash("sha1").update(dir).digest("hex").slice(0, 8);
  return `${clean.slice(0, 60) || "root"}-${hash}`;
}

export interface CronStoreOptions {
  /** Workspace root the store is keyed by (default process.cwd()). */
  dir?: string;
  /** Test seam: override the whole store root. */
  root?: string;
  pid?: number;
  host?: string;
  pidAlive?: (pid: number) => boolean;
  claimTtlMs?: number;
  /** Test seam: claim timestamps, so TTL sweeps can run on a fake clock. */
  now?: () => number;
}

interface ClaimRecord {
  pid: number;
  host: string;
  ts: number;
  taskId: string;
  slot: number;
}

export class CronStore {
  readonly root: string;
  readonly tasksPath: string;
  readonly claimsDir: string;
  #pid: number;
  #host: string;
  #pidAlive: (pid: number) => boolean;
  #claimTtlMs: number;
  #now: () => number;

  constructor(opts: CronStoreOptions = {}) {
    const workspace = opts.dir ?? process.cwd();
    this.root = opts.root ?? joinDataDir("cron", workspaceSlug(workspace));
    this.tasksPath = join(this.root, "tasks.json");
    this.claimsDir = join(this.root, "claims");
    this.#pid = opts.pid ?? process.pid;
    this.#host = opts.host ?? hostname();
    this.#pidAlive = opts.pidAlive ?? pidAlive;
    this.#claimTtlMs = opts.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
    this.#now = opts.now ?? (() => Date.now());
  }

  /**
   * The stored list. [] only when the file is genuinely missing; a corrupt or
   * unreadable file throws, and so does a single malformed entry -- a silently
   * dropped task is a schedule nobody wrote down, so the next write cannot
   * replace a list that was not fully readable.
   */
  async load(): Promise<CronTask[]> {
    let raw: string;
    try {
      raw = await readFile(this.tasksPath, "utf-8");
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e: unknown) {
      throw new Error(`[cron] task store corrupt at ${this.tasksPath}: ${formatError(e)}`);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`[cron] task store malformed at ${this.tasksPath}: not an object`);
    }
    const rawTasks = (parsed as { tasks: unknown }).tasks;
    if (!Array.isArray(rawTasks)) {
      throw new Error(`[cron] task store malformed at ${this.tasksPath}: no tasks array`);
    }
    const tasks: CronTask[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawTasks.length; i++) {
      if (!isTask(rawTasks[i])) {
        throw new Error(
          `[cron] task store malformed at ${this.tasksPath}: entry ${i} fails the task shape`,
        );
      }
      const t = rawTasks[i] as CronTask;
      if (seen.has(t.id)) {
        throw new Error(
          `[cron] task store malformed at ${this.tasksPath}: duplicate id '${t.id}' at entry ${i}`,
        );
      }
      seen.add(t.id);
      tasks.push(t);
    }
    return tasks;
  }

  /**
   * Atomic rewrite: temp sibling then rename, so a crash never leaves a half
   * list. The temp name is unique per call (pid + counter + random) so two
   * concurrent saves never share one. Cross-process, a save merges with what
   * is on disk instead of blind last-writer-wins: per id the higher
   * lastDispatch wins (it only ever advances), and tasks this writer neither
   * has nor tombstoned (peer additions) are kept. Two honest ceilings of one
   * lockless JSON file: a delete made by a stale writer can still be
   * resurrected by a newer save that never saw it, and two concurrent saves
   * that both loaded the same snapshot still last-writer-win, so a peer
   * addition made between their loads can be lost. Propagates failures: a
   * caller that reports success must have persisted.
   */
  async save(tasks: CronTask[], opts: { removedIds?: ReadonlySet<string> } = {}): Promise<void> {
    // A corrupt or unreadable disk state propagates: overwriting it would
    // silently replace a list nobody could read. Only a genuinely missing file
    // (load returns []) replaces.
    const onDisk = await this.load();
    mergeTasks(onDisk, tasks, opts.removedIds);
    const tmp =
      `${this.tasksPath}.${this.#pid}.${(saveTmpSeq++).toString(36)}.${randomBytes(3).toString("hex")}.tmp`;
    await mkdir(this.root, { recursive: true });
    try {
      await writeFile(tmp, JSON.stringify({ version: 1, tasks }, null, 2) + "\n");
    } catch (e: unknown) {
      try { await rm(tmp, { force: true }); } catch {}
      throw e;
    }
    try {
      await rename(tmp, this.tasksPath);
    } catch (e: unknown) {
      try { await rm(tmp, { force: true }); } catch {}
      throw e;
    }
  }

  /** mtimeMs of the task file, or null when it does not exist (reload trigger). */
  async mtime(): Promise<number | null> {
    try {
      return (await stat(this.tasksPath)).mtimeMs;
    } catch {
      return null;
    }
  }

  /**
   * Claim one fire. True when this caller owns it: a fresh create, or a
   * filesystem that cannot answer (fail open). False only on a real EEXIST.
   */
  async claim(taskId: string, slot: number): Promise<boolean> {
    const path = this.claimPath(taskId, slot);
    const record: ClaimRecord = { pid: this.#pid, host: this.#host, ts: this.#now(), taskId, slot };
    try {
      await mkdir(this.claimsDir, { recursive: true });
      return await createExclusive(path, JSON.stringify(record));
    } catch (e: unknown) {
      logger.warn(`[cron] claim failed open for ${taskId}@${slot}: ${formatError(e)}`);
      return true;
    }
  }

  /** Best-effort claim removal (a fired slot need not be retried by anyone). */
  async release(taskId: string, slot: number): Promise<void> {
    try {
      await unlink(this.claimPath(taskId, slot));
    } catch {
      // Already gone: nothing to clean.
    }
  }

  /** Delete claims whose pid is dead here or that outlived the TTL. Returns the count. */
  async sweepClaims(nowMs: number = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.claimsDir);
    } catch {
      return 0;
    }
    let swept = 0;
    for (const name of names) {
      if (!name.endsWith(".claim")) continue;
      const path = join(this.claimsDir, name);
      let rec: ClaimRecord | null = null;
      try {
        const parsed: unknown = JSON.parse(await readFile(path, "utf-8"));
        // A shape-wrong record (e.g. {}) would read as "live foreign claim"
        // and block the slot forever: treat it as inert litter, like bad JSON.
        rec = isClaimRecord(parsed) ? parsed : null;
      } catch {
        // Unreadable claim: inert litter, sweep it.
      }
      const stale =
        rec === null
          ? true
          : nowMs - rec.ts > this.#claimTtlMs ||
            // A foreign host's pid says nothing about liveness here, so its
            // claim dies by TTL alone; only this host's dead pids are swept
            // early (a live foreign claim must not be stolen and refired).
            (rec.host === this.#host && !this.#pidAlive(rec.pid));
      if (!stale) continue;
      try {
        await rm(path, { force: true });
        swept++;
      } catch {
        // Raced away: fine.
      }
    }
    return swept;
  }

  claimPath(taskId: string, slot: number): string {
    // Hashed, never raw: a task name is model-supplied text, and a claim file
    // must not become a path built from it.
    const h = createHash("sha1").update(taskId).digest("hex").slice(0, 16);
    return join(this.claimsDir, `${h}-${slot}.claim`);
  }
}

/**
 * Cross-process write merge, mutating `ours` in place: per id the higher
 * lastDispatch wins (it only advances), and on-disk tasks this writer does
 * not have join the list UNLESS it tombstoned the id -- a task this writer
 * deleted or renamed away must not come back. A timestamp bound cannot tell
 * those apart from peer additions once the clock advances past the load.
 */
function mergeTasks(onDisk: CronTask[], ours: CronTask[], removedIds: ReadonlySet<string> | undefined): void {
  const byId = new Map(ours.map((t) => [t.id, t]));
  for (const d of onDisk) {
    const o = byId.get(d.id);
    if (o) {
      if ((d.lastDispatch ?? -1) > (o.lastDispatch ?? -1)) o.lastDispatch = d.lastDispatch;
      continue;
    }
    if (removedIds?.has(d.id)) continue;
    ours.push(d);
  }
}

function isTask(t: unknown): t is CronTask {
  if (typeof t !== "object" || t === null) return false;
  const r = t as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    TASK_NAME_RE.test(r.id) &&
    typeof r.expr === "string" &&
    r.expr.length <= MAX_EXPR_CHARS &&
    typeof r.prompt === "string" &&
    r.prompt.length <= MAX_PROMPT_CHARS &&
    typeof r.recurring === "boolean" &&
    typeof r.createdAt === "number" &&
    (r.lastDispatch === null || typeof r.lastDispatch === "number") &&
    (r.origin === undefined || r.origin === "model" || r.origin === "user") &&
    (r.profile === undefined || (typeof r.profile === "string" && r.profile !== "")) &&
    (r.lastRun === undefined ||
      r.lastRun === null ||
      (typeof r.lastRun === "object" &&
        r.lastRun !== null &&
        typeof (r.lastRun as CronLastRun).atMs === "number" &&
        typeof (r.lastRun as CronLastRun).ok === "boolean" &&
        ((r.lastRun as CronLastRun).error === undefined ||
          (typeof (r.lastRun as CronLastRun).error === "string" &&
            (r.lastRun as CronLastRun).error!.length <= MAX_ERROR_CHARS))))
  );
}

/** The fields sweepClaims reads; anything else is inert litter. */
function isClaimRecord(r: unknown): r is ClaimRecord {
  if (typeof r !== "object" || r === null) return false;
  const x = r as Record<string, unknown>;
  return typeof x.pid === "number" && typeof x.host === "string" && typeof x.ts === "number";
}
