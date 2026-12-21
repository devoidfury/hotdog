/**
 * The scheduler: a 1s tick that turns due tasks into worker sessions.
 *
 * A fire is a spawn, never an enqueue: the task's prompt runs as a subagent
 * in a NEW session under the resolved profile (the task-manager seam), and
 * the worker's durable log is the only record of the run -- no result is
 * delivered back to any session. The tick only decides WHEN the spawn
 * happens: at-most-one concurrent delivery, at-least-once retry on crash,
 * and missed slots paid late exactly once.
 *
 * The tick reads the kill switch from the environment every second, not once at
 * load: HOTDOG_CRON_DISABLE=1 stops firing without a restart, and clearing it
 * resumes on the next tick.
 */

import { parseCron, latestSlotAtOrBefore, nextSlotAfter } from "./cron.ts";
import { dueSlot } from "./debt.ts";
import { oneLine } from "./surfaces.ts";
import {
  CronStore,
  MAX_EXPR_CHARS,
  MAX_PROMPT_CHARS,
  TASK_NAME_RE,
  type CronLastRun,
  type CronTask,
  type CronTaskOrigin,
} from "./store.ts";
import { logger } from "@utils/logger.ts";
import { formatError, ToolError } from "@core/error.ts";

export const TICK_MS = 1000;
/** How often the stale-claim sweep runs (every 60th tick). */
const SWEEP_EVERY_TICKS = 60;
/** Sanity caps: the tool is default-on and autonomous, so a model must not be
 *  able to persist unbounded task count. */
const MAX_TASKS = 100;

function nameError(name: string): string {
  return (
    `Task name '${name}' is invalid: use letters, digits, '.', '_' or '-', ` +
    `starting with a letter or digit, at most 64 characters.`
  );
}

/** Spawns one fire. False means "not spawned" -- the slot is not consumed.
 * `slot` is null for a manual `run` (no schedule is consumed). A fire that
 * cannot resolve its profile throws: the tick logs it and releases the claim. */
export type FireFn = (task: CronTask, slot: number | null) => boolean | Promise<boolean>;

export interface CronServiceOptions {
  store: CronStore;
  fire: FireFn;
  /** Catchup window: how far back a missed slot still pays. */
  catchupMs: number;
  now?: () => number;
  /** Live kill switch, read every tick. */
  isDisabled?: () => boolean;
  /** Startup/user-facing notice sink (missed one-shots, fire failures). */
  notice?: (message: string) => void;
  /** Test seam: tick interval. */
  tickMs?: number;
}

export class CronService {
  readonly store: CronStore;
  #fire: FireFn;
  #catchupMs: number;
  #now: () => number;
  #isDisabled: () => boolean;
  #notice: (message: string) => void;
  #tasks: CronTask[] = [];
  #loaded = false;
  #loadedMtime: number | null = null;
  /** Ids this writer intentionally deleted or renamed away: the save-merge's
   *  tombstones, so the save they ride on cannot resurrect them as "peer
   *  additions". Scoped to ONE save cycle: #persist clears the set after each
   *  successful save, so a peer that LATER re-creates a deleted id is not
   *  dropped by this writer's next save. A failed save keeps them for the
   *  retry. (A spent one-shot is NOT tombstoned at fire: its row stays until
   *  its slot leaves the catchup window, so the missed pass tombstones it.) */
  #removedIds = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;
  /** Set by stop(): start() must not arm a timer after a shutdown. */
  #disposed = false;
  /** Cumulative ticks run (regression witness: a leaked timer multiplies this). */
  tickCount = 0;
  /** Task ids whose unparseable-expression warning was already logged. */
  #warnedUnparseable = new Set<string>();
  /** Task ids whose FIRE THREW, mapped to the task signature that threw
   *  (expr/prompt/profile/recurring). A throwing fire is deterministic -- an
   *  unresolvable profile, a spawn that throws -- so retrying it at 1 Hz would
   *  flood the log and churn claims forever. The task is PARKED instead: it
   *  stops firing until its signature changes (an edit) or the process
   *  restarts. A fire that merely returns false keeps the retry semantics
   *  above (claim released, slot re-offered). */
  #parked = new Map<string, string>();
  /** Mutation serialization: one tick/add/remove/rename at a time, ever. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: CronServiceOptions) {
    this.store = opts.store;
    this.#fire = opts.fire;
    this.#catchupMs = opts.catchupMs;
    this.#now = opts.now ?? (() => Date.now());
    this.#isDisabled = opts.isDisabled ?? (() => false);
    this.#notice = opts.notice ?? (() => {});
    this.#tickMs = opts.tickMs ?? TICK_MS;
  }
  #tickMs: number;

  /** Chain one mutation after the previous, so ticks and writes never interleave. */
  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Save with this writer's tombstones, then clear them: the tombstones
   *  guard THIS save against a stale on-disk entry, and a peer's later
   *  re-creation of a deleted id must survive this writer's next save. A
   *  failed save keeps them for the retry.
   *
   *  The reload baseline is left UNKNOWN (null), not stat()'d: save-then-stat
   *  is not atomic against a peer, and a peer rename between our rename and
   *  our stat would record THEIR mtime as the baseline for OUR stale in-memory
   *  list, so the next reload would skip their change. null forces the next
   *  reload to re-read the file we just wrote (plus any peer write since). */
  async #persist(): Promise<void> {
    await this.store.save(this.#tasks, { removedIds: this.#removedIds });
    this.#removedIds.clear();
    this.#loadedMtime = null;
  }

  /** Load, sweep stale claims, surface missed one-shots once, start the tick. */
  async start(): Promise<void> {
    await this.reload(true);
    await this.store.sweepClaims(this.#now());
    // A SHUTDOWN_CLEANUP that landed while we awaited must not be undone by a
    // timer armed afterwards.
    if (this.#disposed || this.#timer) return;
    this.#timer = setInterval(() => {
      this.tick().catch((e: unknown) => logger.warn(`[cron] tick failed: ${formatError(e)}`));
    }, this.#tickMs);
    // A held-open timer would keep a one-shot `hotdog -p` process alive.
    (this.#timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.#disposed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Reload from disk when the file changed underneath us (another process wrote).
   * Serialized: a reload may only swap #tasks between queued mutations, never
   * mid-tick, or the tick's post-fire save would write the replaced array. */
  async reload(force = false): Promise<void> {
    await this.#serialize(() => this.#reload(force));
  }

  /** Unlocked reload: callers already inside #serialize (tick, add, ...). */
  async #reload(force = false): Promise<void> {
    const mtime = await this.store.mtime();
    if (!force && this.#loaded && mtime === this.#loadedMtime) return;
    this.#tasks = await this.store.load();
    this.#loaded = true;
    this.#loadedMtime = mtime;
    // Park/warn state is per id of THIS list: a peer removed (or renamed) a
    // task mid-life, so ids no longer present must not stay parked/warned --
    // a later task re-using the id would inherit a dead id's park.
    const live = new Set(this.#tasks.map((t) => t.id));
    for (const id of this.#parked.keys()) if (!live.has(id)) this.#parked.delete(id);
    for (const id of this.#warnedUnparseable.keys()) if (!live.has(id)) this.#warnedUnparseable.delete(id);
  }

  /** One scheduler pass. Safe to call directly from tests; serialized. */
  async tick(): Promise<void> {
    await this.#serialize(() => this.#tick());
  }

  async #tick(): Promise<void> {
    this.tickCount++;
    // Reload and the slow-tick sweep run BEFORE the disabled/zero-task early
    // returns: stale claims must not accumulate while the scheduler is idle,
    // disabled, or watching an empty store.
    await this.#reload();
    if (this.tickCount % SWEEP_EVERY_TICKS === 0) {
      await this.store.sweepClaims(this.#now());
      // One-shots whose slot expires mid-run are surfaced here too, not only
      // at startup: a long-lived process must not keep a dead one-shot around.
      await this.#surfaceMissedOneShots();
    }
    if (this.#isDisabled()) return;
    if (this.#tasks.length === 0) return;

    const now = this.#now();
    const fired: CronTask[] = [];

    for (const task of this.#tasks) {
      // A spent one-shot (fired, row kept until its slot leaves the catchup
      // window so its lastRun stays visible) never fires again: the slot it
      // consumed is its only one.
      if (!task.recurring && task.lastDispatch !== null) continue;
      try {
        const spec = parseCron(task.expr);
        if (!spec) {
          // Once per task id: an unparseable expression would otherwise log
          // every tick (1 Hz) for as long as it sits in the store.
          if (!this.#warnedUnparseable.has(task.id)) {
            this.#warnedUnparseable.add(task.id);
            logger.warn(`[cron] task ${task.id} has an unparseable schedule ${JSON.stringify(task.expr)}`);
          }
          continue;
        }
        const slot = dueSlot(spec, now, task.lastDispatch, this.#catchupMs, task.createdAt);
        if (slot === null) continue;
        const sig = taskSignature(task);
        const parkedAs = this.#parked.get(task.id);
        if (parkedAs !== undefined) {
          // Same task as when it threw: stay parked. Edited since: re-arm.
          if (parkedAs === sig) continue;
          this.#parked.delete(task.id);
        }
        // Claim before firing: two processes sharing this store deliver one run.
        if (!(await this.store.claim(task.id, slot))) continue;
        let ok = false;
        try {
          ok = await this.#fire(task, slot);
        } catch (e: unknown) {
          // One throwing fire must not abort the tick: the claim is released
          // and the loop (and the save below) carry on with the other tasks.
          this.#parked.set(task.id, sig);
          logger.warn(
            `[cron] fire for '${task.id}' threw: ${formatError(e)}; ` +
              `parked until the task is edited or the daemon restarts`,
          );
        }
        if (!ok) {
          // Not delivered: release the claim so the slot can be retried here or
          // by another process, and leave lastDispatch alone so it pays late
          // once the session is back, inside the catchup window.
          await this.store.release(task.id, slot);
          continue;
        }
        task.lastDispatch = slot;
        fired.push(task);
      } catch (e: unknown) {
        logger.warn(`[cron] tick pass for '${task.id}' failed: ${formatError(e)}`);
      }
    }

    if (fired.length > 0) {
      try {
        await this.#persist();
      } catch (e: unknown) {
        // Same rollback as the verb surface: the disk is the truth, so fire
        // state the save rejected must not stay in memory for a later tick.
        await this.#reload(true);
        throw e;
      }
    }
  }

  /**
   * Startup pass (and every slow tick): one-shots whose slot has already
   * fallen outside the catchup window can never fire under the debt rule, so
   * they are reported once and removed (mimo-code's missed-one-shot
   * surfacing). One-shots still inside the window are left alone; the first
   * tick fires them. A one-shot whose first slot is still in the FUTURE
   * (created today for next year) is not missed: it is kept for its tick.
   */
  async surfaceMissedOneShots(): Promise<CronTask[]> {
    return this.#serialize(() => this.#surfaceMissedOneShots());
  }

  async #surfaceMissedOneShots(): Promise<CronTask[]> {
    await this.#reload();
    const now = this.#now();
    const missed: CronTask[] = [];
    for (const task of this.#tasks) {
      if (task.recurring) continue;
      const spec = parseCron(task.expr);
      if (!spec) continue;
      if (task.lastDispatch !== null) {
        // A spent one-shot owes nothing: expire from the slot it consumed,
        // not from later slots that happen to match the expression.
        if (task.lastDispatch >= now - Math.max(0, this.#catchupMs)) continue;
        missed.push(task);
        continue;
      }
      // nextSlotAfter is strict; back up 1ms so creation exactly on a slot
      // includes that slot, matching dueSlot's >= createdAt anchor.
      const first = nextSlotAfter(spec, task.createdAt - 1);
      if (first !== null && first > now) continue; // future: the tick will fire it
      const slot = latestSlotAtOrBefore(spec, now, this.#catchupMs);
      if (slot !== null) continue; // still payable: the tick will fire it
      missed.push(task);
    }
    if (missed.length > 0) {
      for (const t of missed) this.#removedIds.add(t.id);
      this.#tasks = this.#tasks.filter((t) => !missed.includes(t));
      try {
        await this.#persist();
      } catch (e: unknown) {
        await this.#reload(true); // disk is the truth; keep the missed tasks in memory
        throw e;
      }
      for (const task of missed) {
        // Branch on the completion record, not just the dispatch: a healthy
        // one-shot records lastRun and must not be reported as never
        // finished. The record's ok decides done vs failed: a FAILED fire
        // retires its row with it, and the notice is the only human line
        // left once the store row is gone. expr is neutralized --
        // whitespace-y control characters survive parseCron and would break
        // the log line.
        const expr = oneLine(task.expr);
        this.#notice(
          task.lastDispatch === null
            ? `Missed one-shot '${task.id}' (${expr}): never fired, removed.`
            : task.lastRun
              ? task.lastRun.ok
                ? `One-shot '${task.id}' (${expr}): done, removed.`
                : `One-shot '${task.id}' (${expr}): last run failed, removed.`
              : `One-shot '${task.id}' (${expr}): fired, completion never recorded, removed.`,
        );
      }
    }
    return missed;
  }

  // ── Verb surface (the cron tool) ──────────────────────────────────────────

  /** False until the first load lands: `hotdog info` reads list() sync, and
   *  the eager preload in create() is fire-and-forget, so a cold info can
   *  otherwise report 0 before the read lands. */
  isLoaded(): boolean {
    return this.#loaded;
  }

  list(): CronTask[] {
    return this.#tasks.map((t) => ({ ...t }));
  }

  get(id: string): CronTask | null {
    const t = this.#tasks.find((x) => x.id === id);
    return t ? { ...t } : null;
  }

  async add(input: {
    expr: string;
    prompt: string;
    recurring: boolean;
    name?: string;
    origin: CronTaskOrigin;
    profile?: string;
  }): Promise<CronTask> {
    return this.#serialize(() => this.#add(input));
  }

  async #add(input: {
    expr: string;
    prompt: string;
    recurring: boolean;
    name?: string;
    origin: CronTaskOrigin;
    profile?: string;
  }): Promise<CronTask> {
    await this.#reload();
    if (this.#tasks.length >= MAX_TASKS) {
      throw new ToolError(`Task cap reached (${MAX_TASKS}); delete one before scheduling more.`);
    }
    if (input.prompt.length > MAX_PROMPT_CHARS) {
      throw new ToolError(`Prompt too long: ${input.prompt.length} chars, max ${MAX_PROMPT_CHARS}.`);
    }
    if (input.expr.length > MAX_EXPR_CHARS) {
      throw new ToolError(`Schedule too long: ${input.expr.length} chars, max ${MAX_EXPR_CHARS}.`);
    }
    // A schedule that can never match (Feb 31, say) would persist as a dead
    // recurring task with `next fire never`: reject it at schedule time.
    const spec = parseCron(input.expr);
    if (!spec) throw new ToolError(`'${input.expr}' is not a valid 5-field cron expression or @shortcut`);
    if (nextSlotAfter(spec, this.#now()) === null) {
      throw new ToolError(`'${input.expr}' never matches: no slot exists within the scan window.`);
    }
    const id = input.name?.trim() || nextFreeId(this.#tasks);
    if (!TASK_NAME_RE.test(id)) throw new ToolError(nameError(id));
    if (this.#tasks.some((t) => t.id === id)) {
      throw new ToolError(`A task named '${id}' already exists; delete or rename it first.`);
    }
    const task: CronTask = {
      id,
      expr: input.expr,
      prompt: input.prompt,
      recurring: input.recurring,
      origin: input.origin,
      createdAt: this.#now(),
      lastDispatch: null,
      ...(input.profile !== undefined ? { profile: input.profile } : {}),
    };
    this.#tasks.push(task);
    this.#removedIds.delete(id); // a re-added name is not a tombstone anymore
    this.#parked.delete(id); // nor is it born parked under a dead id's park
    try {
      await this.#persist();
    } catch (e: unknown) {
      // Disk rejected the write: roll memory back to the on-disk list so a
      // later tick cannot retry-persist a task the caller was told failed.
      await this.#reload(true);
      throw e;
    }
    return { ...task };
  }

  async remove(id: string): Promise<boolean> {
    return this.#serialize(() => this.#remove(id));
  }

  async #remove(id: string): Promise<boolean> {
    await this.#reload();
    const before = this.#tasks.length;
    this.#tasks = this.#tasks.filter((t) => t.id !== id);
    if (this.#tasks.length === before) return false;
    this.#removedIds.add(id);
    this.#parked.delete(id);
    try {
      await this.#persist();
    } catch (e: unknown) {
      await this.#reload(true); // same rollback as #add: disk is the truth
      throw e;
    }
    return true;
  }

  async rename(id: string, newName: string): Promise<CronTask | null> {
    return this.#serialize(() => this.#rename(id, newName));
  }

  async #rename(id: string, newName: string): Promise<CronTask | null> {
    await this.#reload();
    const task = this.#tasks.find((t) => t.id === id);
    if (!task) return null;
    const name = newName.trim();
    if (!name) throw new ToolError("New name must not be empty.");
    if (!TASK_NAME_RE.test(name)) throw new ToolError(nameError(name));
    if (this.#tasks.some((t) => t.id === name && t !== task)) {
      throw new ToolError(`A task named '${name}' already exists.`);
    }
    this.#removedIds.add(task.id); // the old name is renamed away, not deleted
    this.#parked.delete(task.id);
    task.id = name;
    this.#removedIds.delete(name);
    try {
      await this.#persist();
    } catch (e: unknown) {
      await this.#reload(true); // restores the old id: disk is the truth
      throw e;
    }
    return { ...task };
  }

  /** Manual run: fire now, ignore the schedule, do not consume a slot. */
  async run(id: string): Promise<{ ok: boolean; message: string }> {
    if (this.#isDisabled()) {
      return { ok: false, message: `Cron is disabled (HOTDOG_CRON_DISABLE); 'run' does not fire.` };
    }
    const task = this.#tasks.find((t) => t.id === id);
    if (!task) return { ok: false, message: `No task named '${id}'.` };
    try {
      if (!(await this.#fire(task, null))) {
        return { ok: false, message: `Task '${id}' did not spawn.` };
      }
    } catch (e: unknown) {
      return { ok: false, message: formatError(e) };
    }
    return { ok: true, message: `Fired '${id}' as a worker session.` };
  }

  /** Record a fire's outcome once its worker session completes: the panel and
   *  `cron list` read it back; the worker's durable log stays the full record. */
  async recordLastRun(id: string, lastRun: CronLastRun): Promise<void> {
    await this.#serialize(async () => {
      await this.#reload();
      const task = this.#tasks.find((t) => t.id === id);
      // A task deleted (or fired off as a one-shot) mid-run has no row to
      // annotate: the worker log still holds the record, so this is a no-op.
      if (!task) return;
      task.lastRun = lastRun;
      try {
        await this.#persist();
      } catch (e: unknown) {
        await this.#reload(true); // disk is the truth: drop the in-memory write
        throw e;
      }
    });
  }

  /** Next slot for a task, for list/get output. A task that is DUE now (a
   *  missed slot still inside the catchup window) reports the pending slot,
   *  not the next future occurrence: the next tick fires it. */
  nextFire(task: CronTask, nowMs: number = this.#now()): number | null {
    // A spent one-shot has no next fire: its one slot is consumed.
    if (!task.recurring && task.lastDispatch !== null) return null;
    const spec = parseCron(task.expr);
    if (!spec) return null;
    const due = dueSlot(spec, nowMs, task.lastDispatch, this.#catchupMs, task.createdAt);
    if (due !== null) return due;
    return nextSlotAfter(spec, nowMs);
  }
}

function nextFreeId(tasks: CronTask[]): string {
  let n = tasks.length + 1;
  while (tasks.some((t) => t.id === `task-${n}`)) n++;
  return `task-${n}`;
}

/** What a parked fire keys on: any change here re-arms the task. */
function taskSignature(t: CronTask): string {
  return [t.expr, t.prompt, t.profile ?? "", String(t.recurring)].join("\u0000");
}
