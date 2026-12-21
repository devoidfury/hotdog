/**
 * Restart sidecar for task records: one append-only JSONL file beside the
 * task-lanes/ and sessions/ dirs (resolved config: taskSpawnsPath). One
 * spawn line per spawn (engine-owned parked spawns carry `parked: true` and
 * optionally their `run` dir; every spawn carries its resolved profile name),
 * one agent line when the worker's own session id is known, one end line per
 * terminal transition, and one promote line
 * when a human adopts a worker log (D6: the id stops reading as a joined
 * worker). A later process
 * lifetime reads it to surface restart orphans (plan_status section, honest
 * task_status answers), to rebuild the webui subagent lineage
 * (lineage(): per-task records for the sidebar feed), and -- owner ruling
 * 2026-12-08, overruling the old "surfacing only" stance -- to RESUME them:
 * TaskManager.resumeOrphans() re-dispatches every open record whose full
 * brief the worker's own durable log still holds, and the `agent` line is
 * exactly that join. Parked spawns rebuild the
 * lineage but never read as orphans: the workflow run journal owns their
 * reconciliation, and a double report in task_status would lie twice.
 *
 * Fire-and-forget by contract: a sidecar write must NEVER break task
 * execution (debug-log and continue), and torn/unparsable lines are skipped
 * on read. The sidecar is a resume record, never a transcript: `desc` is
 * describeTask's 140-char display string and is never a resume input -- the
 * worker's durable log (keyed by the `agent` line) holds the brief.
 *
 * Spawn lines carry the writer's pid + host: a co-resident live process
 * (webui daemon + CLI share the data dir) must not read as a restart orphan,
 * so survivors whose pid is alive on this host are excluded. A foreign-host
 * record cannot be liveness-checked and is reported, mirroring the workflow
 * run-dir claim stance.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { parseJsonLines } from "@utils/json-lines.ts";
import { logger } from "@utils/logger.ts";
import { pidAlive } from "@utils/process-group.ts";
import { formatError } from "../error.ts";
import type { SpawnOriginLabel } from "./task-types.ts";

/** A task spawned by a process lifetime that ended without a terminal record. */
export interface OrphanedTask {
  taskId: string;
  description: string;
  sessionId: string | null;
  /** Spawn wall-clock (epoch ms); null when the record carried no usable timestamp. */
  spawnedAt: number | null;
}

/**
 * Everything the sidecar still attests about one task id, for the webui's
 * rebuilt subagent feed (live-card TASK_LIST rows and cold-row nesting).
 * The spawn line is the base; an `agent` line adds the worker's durable-log
 * key when the writer recorded one (records predating the agent line carry
 * null -- there is no key to join the worker transcript by); an end line
 * lands `endedAt`/`outcome`. `observedAt` is this read's clock: the upper
 * bound on an open task's death (it died between spawn and boot, nobody can
 * attest the exact moment) and the freeze anchor for display clocks.
 */
export interface LineageRecord {
  taskId: string;
  description: string;
  /** The delegating (manager) session; null: no parent. */
  sessionId: string | null;
  /** The worker's own session id (key of its durable log); null when unrecorded. */
  agentSessionId: string | null;
  spawnedAt: number | null;
  /** Terminal line's clock; null while the record is open (never ended). */
  endedAt: number | null;
  /** Recorded terminal status; null while open, "" if the end line lost it. */
  outcome: string | null;
  /** The engine run dir (workflow rows' reveal target); null when unrecorded. */
  runDir: string | null;
  /**
   * The resolved worker profile name; null when the spawn line predates the
   * field or carried none (records written before the profile ride simply
   * render without a profile segment -- nothing is invented).
   */
  profile: string | null;
  /**
   * The spawn-origin label (cron fires): persisted so a resumed worker gets
   * its own marker row -- without it the resume transcript reads untagged.
   * Null when the spawn line predates the field or the stored label is
   * malformed (an honest absence is never re-imagined).
   */
  spawnOrigin: SpawnOriginLabel | null;
  observedAt: number;
}

/** Read a persisted spawn-origin label; malformed shapes read as absent
 *  (same skip rule as every other optional line field). Mirrors the shape
 *  gate the session-log marker writer applies to agent.config.spawnOrigin,
 *  plus the read-time bounds a hand-edited or corrupted sidecar cannot
 *  exceed: the kind is allowlisted (cron fires are the only labeled spawns
 *  today) and the strings are capped at sane multiples of the cron store's
 *  own validation caps (TASK_NAME_RE's 64-char name bound; the stamp is the
 *  panel's formatted slot, far shorter than 256). A violation is an honest
 *  absent origin -- warn, never crash resume, never invent a provenance. */
const ORIGIN_KINDS = new Set(["cron"]);
/** Cron task ids are TASK_NAME_RE-bounded (<= 64); a longer string is not one. */
const MAX_ORIGIN_TASK_CHARS = 64;
const MAX_ORIGIN_STAMP_CHARS = 256;

function parseSpawnOriginLine(value: unknown, taskId: string): SpawnOriginLabel | null {
  if (value === undefined || value === null) return null; // pre-field record: silence
  const bad = (why: string): null => {
    logger.warn(`[task-log] spawn sidecar: dropping malformed spawn_origin for '${taskId}': ${why}`);
    return null;
  };
  if (typeof value !== "object" || Array.isArray(value)) return bad("not an object");
  const o = value as Record<string, unknown>;
  if (typeof o.kind !== "string" || !ORIGIN_KINDS.has(o.kind)) return bad("unknown origin kind");
  if (typeof o.task !== "string" || o.task.length > MAX_ORIGIN_TASK_CHARS) {
    return bad("task field too long or not a string");
  }
  if (typeof o.stamp !== "string" || o.stamp.length > MAX_ORIGIN_STAMP_CHARS) {
    return bad("stamp field too long or not a string");
  }
  if (typeof o.slotMs !== "number" || !Number.isFinite(o.slotMs)) return bad("slotMs not a finite number");
  return { kind: o.kind, task: o.task, stamp: o.stamp, slotMs: o.slotMs };
}

/** Upper bound on the orphan list handed to status surfaces (plan_status stays small). */
const MAX_ORPHANS = 50;

export class SpawnLog {
  #path: string;
  #pidAlive: (pid: number) => boolean;
  /** Appends chain through one promise: lines stay whole and ordered. */
  #chain: Promise<void> = Promise.resolve();
  #dirReady = false;
  #orphans: Promise<OrphanedTask[]> | null = null;
  #lineage: Promise<LineageRecord[]> | null = null;
  /** Spawns recorded by THIS lifetime: taskId -> delegating session. The
   *  live joins resolve their parent through it (the boot snapshot cannot
   *  see either). */
  #liveSpawnSession = new Map<string, string | null>();
  /** Joins recorded by THIS lifetime: worker sid -> what its task attests
   *  (id, delegating session, terminal outcome once one lands). The
   *  once-cached lineage view cannot see them (boot-snapshot doctrine); the
   *  list filter's live half reads this map (joinedAgentSessionIds) and the
   *  adoption stamp resolves linkage through attestationForAgentSession. */
  #liveAttest = new Map<string, { taskId: string; sessionId: string | null; outcome: string | null }>();
  /** Promotions recorded by THIS lifetime (recordPromote). */
  #livePromoted = new Set<string>();
  /** Task ids whose resume this log handed out (see claimResume). */
  #resumeClaims = new Set<string>();
  /** Promote ids the lineage read attested (boot file; refreshed with it). */
  #bootPromoted = new Set<string>();

  /** `pidAliveFn` is the restart-simulation test seam (default: signal-0 check). */
  constructor(path: string, pidAliveFn?: (pid: number) => boolean) {
    this.#path = path;
    this.#pidAlive = pidAliveFn ?? pidAlive;
  }

  recordSpawn(rec: {
    taskId: string;
    description: string;
    sessionId: string | null;
    /** The resolved worker profile name; rides the spawn line when set. */
    profile?: string;
    /** Engine-owned (workflow) spawn: lineage-only, never an orphan. */
    parked?: boolean;
    /** The engine run dir (reveal target for workflow rows). */
    runDir?: string | null;
    /** Spawn-origin label (cron fires); rides the spawn line when set, so a
     *  resumed worker re-stamps its origin marker. */
    spawnOrigin?: SpawnOriginLabel;
  }): void {
    this.#liveSpawnSession.set(rec.taskId, rec.sessionId);
    this.#append({
      ev: "spawn",
      id: rec.taskId,
      desc: rec.description,
      session: rec.sessionId,
      // Omit-when-absent: a spawn without a profile writes the same bytes as
      // before the field existed (old readers and old records both ignore it).
      ...(typeof rec.profile === "string" && rec.profile !== "" ? { profile: rec.profile } : {}),
      ...(rec.spawnOrigin !== undefined ? { spawn_origin: rec.spawnOrigin } : {}),
      ...(rec.parked === true ? { parked: true } : {}),
      ...(typeof rec.runDir === "string" && rec.runDir !== "" ? { run: rec.runDir } : {}),
      pid: process.pid,
      host: hostname(),
    });
  }

  recordEnd(taskId: string, outcome: string): void {
    // This lifetime's own facts follow the append: the live-join attestation
    // and the cached boot record read CLOSED from here on (an adopted
    // worker's completion lands the card's terminal truth without waiting
    // for a restart; ids that are not in the cache -- this lifetime's
    // spawns -- simply miss and stay live-half-only).
    for (const att of this.#liveAttest.values()) {
      if (att.taskId === taskId) att.outcome = outcome;
    }
    void this.#lineage?.then((recs) => {
      for (const rec of recs) {
        if (rec.taskId !== taskId) continue;
        rec.endedAt = Date.now();
        rec.outcome = outcome;
      }
    });
    this.#append({ ev: "end", id: taskId, outcome });
  }

  /** The worker agent's own session id, recorded when the agent is built.
   *  This is the durable manager->worker join: it lets the next lifetime open
   *  the subagent's transcript. A line for an id with no live spawn record
   *  stays inert on read (same stance as a stray end line). */
  recordAgent(taskId: string, agentSessionId: string): void {
    // The list filter's live half: the boot lineage cache predates this
    // line, so the attestation is remembered beside the append (one
    // entry; the fire-and-forget chain and the line format are untouched).
    this.#liveAttest.set(agentSessionId, {
      taskId,
      sessionId: this.#liveSpawnSession.get(taskId) ?? null,
      outcome: null,
    });
    this.#append({ ev: "agent", id: taskId, agent: agentSessionId });
  }

  /**
   * Resume claim: the first resolver to claim a task id owns its resume, every
   * later one gets false. The claim is a sidecar row written before the resume
   * proceeds, so the durable file records who took it; the in-memory set is
   * what makes the check atomic for resolvers sharing this log (two concurrent
   * resumeOrphaned calls on one orphan). A claim is never released: a resume
   * that dies after claiming leaves the task claimed for this lifetime rather
   * than risk a second dispatch of the same brief.
   */
  claimResume(taskId: string): boolean {
    if (this.#resumeClaims.has(taskId)) return false;
    this.#resumeClaims.add(taskId);
    this.#append({ ev: "resume", id: taskId });
    return true;
  }

  /** D6 promotion: a human claimed this worker's log (manual Continue).
   *  The line is keyed by the WORKER session id -- no task-id collision,
   *  and older readers skip the foreign ev like any other. Read as: joined
   *  ids minus promote ids (see joinedAgentSessionIds). */
  recordPromote(agentSessionId: string): void {
    this.#livePromoted.add(agentSessionId);
    this.#append({ ev: "promote", id: agentSessionId });
  }

  /**
   * Session ids attested as WORKER logs: the once-cached boot lineage view's
   * `agentSessionId`s UNION this lifetime's live joins, minus promotions
   * (sidecar promote lines plus this lifetime's recordPromote calls). The
   * union is what the Recent Logs filter consumes: a current-process spawn
   * is hidden WITHOUT a restart, closing the boot-cache gap the lineage
   * snapshot doctrine otherwise leaves. The lineage view's live-pid-open
   * drop rule stays as-is (other processes' live workers are a documented
   * edge). Torn lines skip like everywhere else; an `agent` line whose
   * spawn record is gone stays inert, so an unattested log is never
   * excluded (no attestation, no claim).
   */
  joinedAgentSessionIds(): Promise<Set<string>> {
    return this.lineage().then((recs) => {
      const ids = new Set<string>();
      for (const rec of recs) if (rec.agentSessionId !== null) ids.add(rec.agentSessionId);
      for (const id of this.#liveAttest.keys()) ids.add(id);
      for (const id of this.#bootPromoted) ids.delete(id);
      for (const id of this.#livePromoted) ids.delete(id);
      return ids;
    });
  }

  /**
   * What the sidecar attests about the task a WORKER session id ran: the
   * task id, its delegating (manager) session, and the recorded outcome
   * (null while the record is open). The boot lineage view answers first;
   * this lifetime's live joins cover spawns the boot snapshot predates.
   * Null when nothing attests the id: no attestation, no claim (the
   * adoption stamp must never invent linkage the file does not hold).
   */
  attestationForAgentSession(agentSessionId: string): Promise<{
    taskId: string;
    sessionId: string | null;
    outcome: string | null;
  } | null> {
    return this.lineage().then((recs) => {
      for (const rec of recs) {
        if (rec.agentSessionId === agentSessionId) {
          return { taskId: rec.taskId, sessionId: rec.sessionId, outcome: rec.outcome };
        }
      }
      const live = this.#liveAttest.get(agentSessionId);
      return live ? { ...live } : null;
    });
  }

  #append(rec: Record<string, unknown>): void {
    const line = `${JSON.stringify({ t: new Date().toISOString(), ...rec })}\n`;
    this.#chain = this.#chain
      .then(async () => {
        if (!this.#dirReady) {
          await mkdir(dirname(this.#path), { recursive: true });
          this.#dirReady = true;
        }
        await appendFile(this.#path, line); // O_APPEND single-line append, never a rewrite
      })
      .catch((e: unknown) =>
        logger.debug(`[task-log] spawn sidecar write failed (continuing): ${formatError(e)}`),
      );
  }

  /**
   * Spawned-but-never-ended records from the file, spawn order, once-cached.
   * The LAST line for an id decides (terminal ids get reused). Survivors
   * whose pid is alive on this host belong to a live process, not to a past
   * lifetime, and drop out. Engine-owned (parked) spawns drop out too: their
   * lifecycle is reconciled from the run journal (plan_status), and an orphan
   * line for them would double-report the same dead run.
   *
   * Ids THIS lifetime re-spawned drop out of the view as well: the snapshot is
   * a boot read and cannot see this process's own spawn lines, so without the
   * filter a resumed task (re-dispatched under the SAME id) would keep reading
   * as interrupted beside its own live row for the rest of the lifetime.
   */
  orphans(): Promise<OrphanedTask[]> {
    if (!this.#orphans) this.#orphans = this.#readOrphans();
    return this.#orphans.then((list) => {
      if (this.#liveSpawnSession.size === 0) return list;
      return list.filter((orphan) => !this.#liveSpawnSession.has(orphan.taskId));
    });
  }

  async #readOrphans(): Promise<OrphanedTask[]> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch {
      return []; // no sidecar yet: nothing orphaned
    }
    const host = hostname();
    const open = new Map<string, { task: OrphanedTask; pid?: number; host?: string; parked?: boolean }>();
    // Torn or foreign lines are skipped, never fatal: the sidecar is best-effort.
    for (const ev of parseJsonLines(text, "skip")) {
      if (typeof ev.id !== "string") continue;
      if (ev.ev === "spawn") {
        open.set(ev.id, {
          task: {
            taskId: ev.id,
            description: typeof ev.desc === "string" ? ev.desc : "",
            sessionId: typeof ev.session === "string" ? ev.session : null,
            spawnedAt: typeof ev.t === "string" ? Date.parse(ev.t) || null : null,
          },
          pid: typeof ev.pid === "number" ? ev.pid : undefined,
          host: typeof ev.host === "string" ? ev.host : undefined,
          parked: ev.parked === true,
        });
      } else if (ev.ev === "end") {
        open.delete(ev.id);
      }
    }
    const out: OrphanedTask[] = [];
    for (const rec of open.values()) {
      if (rec.parked) continue;
      if (rec.host === host && rec.pid !== undefined && this.#pidAlive(rec.pid)) continue;
      out.push(rec.task);
    }
    return out.slice(-MAX_ORPHANS);
  }

  /**
   * Full lineage view: one record per task id the sidecar still attests,
   * spawn order, once-cached (the boot doctrine `orphans()` already follows:
   * the read is a snapshot of the lifetimes that ended before this process
   * started, and this lifetime's own tasks answer from memory anyway).
   * The LAST line for an id decides (terminal ids get reused: a re-spawn
   * resets the record, its stray agent/end lines included). `agent` lines
   * merge into the record they name; strays stay inert. OPEN records owned by
   * a pid alive on this host belong to a live process -- surfacing them as
   * interrupted would lie -- so they drop out (the orphan rule); closed
   * records always survive, whoever wrote them. Engine-owned (parked)
   * spawns ride like any other: the parked mark parks them out of the
   * ORPHAN view only (the run journal reconciles the run itself), and the
   * sidebar needs those workers too. Torn/unparsable lines skip.
   */
  lineage(): Promise<LineageRecord[]> {
    if (!this.#lineage) this.#lineage = this.#readLineage();
    return this.#lineage;
  }

  async #readLineage(): Promise<LineageRecord[]> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch {
      return []; // no sidecar yet: no lineage
    }
    const observedAt = Date.now();
    const host = hostname();
    const byId = new Map<string, { rec: LineageRecord; pid?: number; host?: string }>();
    // D6 promote lines ride the same read (they name worker session ids,
    // not task ids, so they never enter the per-task records).
    const promoted = new Set<string>();
    for (const ev of parseJsonLines(text, "skip")) {
      if (typeof ev.id !== "string") continue;
      if (ev.ev === "spawn") {
        byId.set(ev.id, {
          rec: {
            taskId: ev.id,
            description: typeof ev.desc === "string" ? ev.desc : "",
            sessionId: typeof ev.session === "string" ? ev.session : null,
            agentSessionId: null,
            spawnedAt: typeof ev.t === "string" ? Date.parse(ev.t) || null : null,
            endedAt: null,
            outcome: null,
            runDir: typeof ev.run === "string" && ev.run !== "" ? ev.run : null,
            // Pre-profile records read null: the row renders without a
            // profile segment (honest absence, never an invented name).
            profile: typeof ev.profile === "string" && ev.profile !== "" ? ev.profile : null,
            spawnOrigin: parseSpawnOriginLine(ev.spawn_origin, ev.id),
            observedAt,
          },
          pid: typeof ev.pid === "number" ? ev.pid : undefined,
          host: typeof ev.host === "string" ? ev.host : undefined,
        });
      } else if (ev.ev === "agent") {
        const cur = byId.get(ev.id);
        if (cur && typeof ev.agent === "string") cur.rec.agentSessionId = ev.agent;
      } else if (ev.ev === "end") {
        const cur = byId.get(ev.id);
        if (cur) {
          cur.rec.endedAt = typeof ev.t === "string" ? Date.parse(ev.t) || null : null;
          cur.rec.outcome = typeof ev.outcome === "string" ? ev.outcome : "";
        }
      } else if (ev.ev === "promote") {
        promoted.add(ev.id);
      }
    }
    this.#bootPromoted = promoted;
    const out: LineageRecord[] = [];
    for (const { rec, pid, host: recHost } of byId.values()) {
      if (rec.outcome === null && recHost === host && pid !== undefined && this.#pidAlive(pid)) continue;
      out.push(rec);
    }
    return out;
  }
}
