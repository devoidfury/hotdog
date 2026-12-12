// The tool execution plane's supervisor-side client.
//
// `ToolExecBroker`, the client stub that owns one broker child process, is
// plumbing only: it frames invokes onto the child's stdin and settles them
// from the replies. The child owns the executor pool keyed (sessionId,
// class); the supervisor never talks to pool entries directly. The child
// program itself lives in `tool-exec-broker-main.ts`; process-layout
// constants shared by both live in `tool-exec-layout.ts`.
//
// Hardening contract: nothing here ever downgrades a call to inline.
// Spawn/dispatch failures and pool-entry deaths reject or fail the pending
// call (the executor turns that into an error tool result); broker death
// respawns a capped number of times and then reports the plane degraded.

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { logger } from "@utils/logger.ts";
import { copyScrubbedEnv } from "@utils/env.ts";
import { execFenceBackend, planFor } from "@utils/exec-plan.ts";
import { formatError, ConfigError, ToolError } from "./error.ts";
import { idleReapMsOrDefault, PROJECT_ROOT, RUNNER_ENTRY } from "./tool-exec-layout.ts";
import { readKnob, type ConfigKnob } from "./extensions/types.ts";
import {
  encodeFrame,
  LineDecoder,
  reviveWireError,
  type OutboundFrame,
  type InboundFrame,
  type InvokeFrame,
  type ExecClass,
  type ExecutorDiedError,
  type ExecutorReplacedError,
  type WireError,
  type WireFence,
  type WireToolDescriptor,
  type WireToolResult,
  type WireWorkspace,
  type ToolExecLink,
} from "./tool-exec-protocol.ts";

// The broker child program is its own module, spawned as
// `bun <file> --idle-reap-ms=<n>`; nothing here runs in the child.
const BROKER_ENTRY = fileURLToPath(new URL("./tool-exec-broker-main.ts", import.meta.url));

// ── Mode resolution (config surface) ────────────────────────────────

export interface ToolExecPlaneSettings {
  mode: "worker" | "inline";
  fence: "off" | "probe";
}

/**
 * Validate the plane config values. Both keys are schema-owned
 * (core.config.json); production resolution (resolveAll) always populates
 * them, so an unset key means the host never ran resolution -- a hard config
 * error, like garbage: a security posture must never pick a mode silently.
 * (Deliberately no getLayerDefault fallback either: the schema default is
 * "worker", which would boot broker machinery in hosts that never opted in;
 * the old unset-means-inline reading was a code-resident backup default.)
 */
export function toolExecPlaneSettings(resolved: Record<string, unknown>): ToolExecPlaneSettings {
  const mode = resolved.toolExec;
  const fence = resolved.execFence;
  if (mode !== "worker" && mode !== "inline") {
    throw new ConfigError(`toolExec must be "worker" or "inline", got ${JSON.stringify(resolved.toolExec)}`);
  }
  if (fence !== "off" && fence !== "probe") {
    throw new ConfigError(`execFence must be "off" or "probe", got ${JSON.stringify(resolved.execFence)}`);
  }
  return { mode, fence };
}

/**
 * The fence display for a resolved bag: `off` never probes; `probe` runs the
 * cached platform probe (bwrap or seatbelt, once per process). A worker
 * plane must never claim a fence it does not have, and never hide one it
 * does.
 */
export function execFenceDisplay(resolved: Record<string, unknown>): string {
  const { mode, fence } = toolExecPlaneSettings(resolved);
  // Inline never shows a fence, and `off` never probes: on both paths there
  // is no reason to touch the platform.
  if (mode === "inline" || fence === "off") return "off";
  return execFenceBackend() ?? "none -- probe failed";
}

/**
 * The fence display for one SESSION, for status surfaces that live in a
 * process which may have runtime overrides (`/fence` is per-session): the
 * session's override wins over the boot config; with no override for this
 * session the display is exactly `execFenceDisplay` (the boot posture). Same
 * vocabulary either way (probe -> backend or "none -- probe failed", off ->
 * "off"); inline never shows a fence.
 */
export function sharedExecFenceDisplay(
  session: string,
  resolved: Record<string, unknown>,
): string {
  const { mode, fence } = toolExecPlaneSettings(resolved);
  const live = getExecFencePolicy(session) ?? fence;
  if (mode === "inline" || live === "off") return "off";
  return execFenceBackend() ?? "none -- probe failed";
}

/** One-line status label: `hotdog info` and the webui strip read the posture here. */
export function toolExecModeLabel(
  resolved: Record<string, unknown>,
  degraded = false,
  fenceDisplay = "none",
): string {
  const { mode } = toolExecPlaneSettings(resolved);
  // "bwrap"/"seatbelt" when the probe passed; "off" when policy says plain spawn;
  // "none -- probe failed" when policy wants a jail the platform cannot give.
  const label =
    mode === "inline" ? "inline (unfenced)" : `worker (fence: ${fenceDisplay})`;
  return degraded && mode === "worker" ? `${label} [degraded: broker respawn cap]` : label;
}

/**
 * The shared broker's runtime degraded flag, without constructing one: a
 * status read must never spawn a process. False until this process has
 * actually exhausted its respawn budget.
 */
export function sharedToolExecDegraded(): boolean {
  return sharedBroker?.degraded ?? false;
}

// One supervisor, one broker child. Agent factories share it.
// The first creation pins the posture; later callers with different knobs get
// the same broker, so name the drift once instead of letting an ignored
// config mislead its owner (hand-built multi-agent hosts are where this bites).
// The pin is the BOOT policy: `/fence` overrides are per-session runtime state
// on the broker instance (see setExecFencePolicy), never a process-wide
// rewrite of the pinned posture -- postureDrift keeps comparing late callers
// against the boot value, which is what every session without an override
// still runs under.
let sharedBroker: ToolExecBroker | null = null;
let sharedPosture: SharedPosture | null = null;
let postureWarned = false;
/** Per-session overrides set before the shared broker existed; consumed at construction. */
const pendingFencePolicies = new Map<string, "off" | "probe">();

export interface SharedPosture {
  fence: string;
  envScrubbing: string;
  /** Tool names pinned with this posture; a later build's differing list is drift (postureDrift). */
  toolNames: string[];
}

/**
 * Runtime exec-fence override for ONE SESSION (the `/fence` command): the
 * override decides that session's plan-time posture (probe -> plan as probe,
 * off -> no fence); every other session -- and every future subagent session
 * -- keeps following the boot config. If the shared broker exists the
 * override lands on its instance map immediately (and that session's memoized
 * plans are dropped so its next invoke replans); if not, it is pending and
 * the next `sharedToolExecBroker()` construction consumes it into the broker.
 * Never persisted -- restart, and the boot config decides again; the command
 * side logs every change to the toggled session's transcript as the audit
 * trail.
 */
export function setExecFencePolicy(session: string, policy: "off" | "probe"): void {
  if (sharedBroker) {
    sharedBroker.setSessionFencePolicy(session, policy);
    return;
  }
  pendingFencePolicies.set(session, policy);
}

/**
 * The session's runtime override, or null when the session has none and
 * follows the boot config. Reads the shared broker's live map first; before
 * any broker exists, the pending map.
 */
export function getExecFencePolicy(session: string): "off" | "probe" | null {
  if (sharedBroker) return sharedBroker.getSessionFencePolicy(session);
  return pendingFencePolicies.get(session) ?? null;
}

/**
 * Snapshot of every live runtime override, insertion-ordered (what `hotdog
 * info` enumerates when sessions have toggled). Empty in a virgin process.
 */
export function execFenceOverrides(): Array<{ session: string; policy: "off" | "probe" }> {
  const out: Array<{ session: string; policy: "off" | "probe" }> = [];
  const seen = new Set<string>();
  if (sharedBroker) {
    for (const [session, policy] of sharedBroker.fenceOverrides()) {
      seen.add(session);
      out.push({ session, policy });
    }
  }
  for (const [session, policy] of pendingFencePolicies) {
    if (!seen.has(session)) out.push({ session, policy });
  }
  return out;
}

/**
 * Test-only: drop every runtime override (pending map and, if one exists, the
 * shared broker's map) so later files in a shared test process see the
 * virgin "no override" state (sequential `bun test` runs every file in one
 * process; cf. resetUiSlotsForTesting). No production path clears an operator
 * override -- once set it stands until restart.
 */
export function resetExecFenceOverridesForTesting(): void {
  pendingFencePolicies.clear();
  sharedBroker?.clearSessionFenceOverrides();
}

/** Posture keys a later caller asks for that differ from the pinned ones ("", ""). */
export function postureDrift(pinned: SharedPosture, opts: ToolExecBrokerOptions): string[] {
  const drift: string[] = [];
  // A caller handing over a fence READER is not asking for a different
  // posture -- it is saying "the file decides from here" -- so its scalar
  // `fence` (the value the file held at that one build) is not drift.
  if (opts.fence !== undefined && opts.fence !== pinned.fence && opts.fencePolicy === undefined) {
    drift.push(`fence: kept "${pinned.fence}", ignored "${opts.fence}"`);
  }
  if (opts.envScrubbing !== undefined && String(opts.envScrubbing) !== pinned.envScrubbing) {
    drift.push(`envScrubbing: kept ${pinned.envScrubbing}, ignored ${opts.envScrubbing}`);
  }
  // The constructing broker froze the register list for the process, so a
  // late caller's differing set is drift: it warns here, never evaporates.
  if (opts.toolDescriptors !== undefined) {
    const names = opts.toolDescriptors.map((d) => d.tool);
    const kept = [...pinned.toolNames].sort();
    const asked = [...names].sort();
    if (asked.length !== kept.length || asked.some((n, i) => n !== kept[i])) {
      drift.push(
        `toolDescriptors: kept [${pinned.toolNames.join(", ")}], ignored [${names.join(", ")}]`,
      );
    }
  }
  return drift;
}

export function sharedToolExecBroker(opts?: ToolExecBrokerOptions): ToolExecBroker {
  if (!sharedBroker) {
    // Constructor: boot fence = opts.fence > "probe"; then the pending
    // per-session overrides are CONSUMED into the new broker (per-key they
    // outrank the boot fence for their session -- same precedence shape the
    // process-wide toggle had, now keyed by session id).
    const fence = opts?.fence ?? "probe";
    sharedPosture = {
      fence,
      envScrubbing: String(opts?.envScrubbing ?? true),
      toolNames: (opts?.toolDescriptors ?? []).map((d) => d.tool),
    };
    sharedBroker = new ToolExecBroker({ ...opts, fence });
    for (const [session, policy] of pendingFencePolicies) {
      sharedBroker.setSessionFencePolicy(session, policy);
    }
    pendingFencePolicies.clear();
    return sharedBroker;
  }
  if (!postureWarned && sharedPosture && opts) {
    const drift = postureDrift(sharedPosture, opts);
    if (drift.length > 0) {
      postureWarned = true;
      logger.warn(`[tool-exec] one broker per process keeps its first posture; ${drift.join("; ")}`);
    }
  }
  return sharedBroker;
}

// ── Supervisor-side client ───────────────────────────────────────────────────

/**
 * Computes the fence for one (session, class, roots) tuple: a full spawn argv
 * when the platform can jail, null when it cannot (plain spawn, flagged in
 * the posture line). Lives supervisor-side because the broker child is
 * plumbing only: it prepends argv, it never decides policy.
 *
 * `dropSession` forgets ONE session's memoized plans AND its scratch-dir
 * mapping (the per-session `/fence` toggle calls it; the session replans
 * with a fresh scratch dir while siblings' memo entries and mappings
 * survive untouched). It NEVER removes the directory: a live pool entry
 * may still have it bound. Optional: a seam planner with no memo has
 * nothing to drop.
 *
 * The scratch lifecycle beyond the memo (2026-11 ENOSPC hunt: every
 * session ever run left its dir behind forever):
 *  - `armRelease(session, seq)`: SESSION_END. `seq` is the broker's monotonic
 *    release generation, echoed back by the child's `released` frame. The
 *    session is gone unless it plans again -- plan() DISARMS any pending
 *    generation outright (a resumed session keeps its dir).
 *  - `finishRelease(session, seq)`: the child confirmed seq. A generation
 *    that is not the CURRENT arm (a stale ack from an earlier SESSION_END
 *    re-fire, or the release was disarmed by a plan) never rm's. On the
 *    current arm the child proves every entry dropped at seq or earlier is
 *    process-dead (FIFO ack), so no live pool entry can bind the dir; the
 *    arm surviving since that seq proves no plan landed since (a plan would
 *    have cleared it), so no fence plan references it either.
 *  - `releaseAll()`: the broker child died or closed -- its runners go
 *    down with their jails (`--die-with-parent`, the pid namespace), so
 *    nothing can still bind ANY scratch dir; purge the whole map.
 */
export type FencePlanner = ((
  session: string,
  cls: ExecClass,
  roots: string[],
) => WireFence | null) & {
  dropSession?(session: string): void;
  armRelease?(session: string, seq: number): void;
  finishRelease?(session: string, seq: number): void;
  releaseAll?(): void;
};

/** Sessions ride the scratch dir name; uuids pass untouched, anything else is flattened. */
function sanitizeForPath(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64) || "session";
}

/**
 * Fence identity: sha256 over the NUL-joined containment argv, truncated to
 * 64 bits. The pool's entire respawn rule is one string equality on this id
 * (broker-main `ensureEntry`), so a collision silently serves a call under a
 * DIFFERENT jail's argv -- this is a containment check, not a cache key. The
 * argv carries path bytes a checkout can shape, so it needs a digest, not a
 * fast hash: a 32-bit non-cryptographic id (the old Bun.hash) is seconds of
 * brute force to collide on purpose. 64 bits is past birthday and past
 * adversarial on this path, and short enough for the log lines that carry it.
 */
export function fenceIdentity(prefixArgv: string[]): string {
  return new Bun.CryptoHasher("sha256").update(prefixArgv.join("\u0000")).digest("hex").slice(0, 16);
}

/**
 * The built-in planner: `off` fences nothing (never probes); `probe` pays the
 * cached platform probe (bwrap or seatbelt) on first use, then memoizes per
 * (session, class, roots) tuple -- the fence spec legitimately differs by
 * class and roots. The scratch dir is per SESSION: one mkdtemp shared by
 * every tuple of that session (one tmp bind per session, not one per
 * class/roots). Reclamation is the arm/finish dance on the FencePlanner
 * docs: dropSession alone never removes a dir (live binds), and only the
 * child's confirmed entry death (finishRelease) or the child's own death
 * (releaseAll) may rm one.
 */
export function createFencePlanner(fence: "off" | "probe"): FencePlanner | null {
  if (fence === "off") return null;
  const memo = new Map<string, WireFence | null>();
  /** One scratch dir per session, minted on that session's first planned tuple. */
  const scratchDirs = new Map<string, string>();
  /** Sessions whose scratch reclaim is armed, at the arm's release generation. */
  const armedRelease = new Map<string, number>();
  const forgetSession = (session: string): void => {
    const prefix = `${session}\u0000`;
    for (const key of memo.keys()) {
      if (key.startsWith(prefix)) memo.delete(key);
    }
    const mapped = scratchDirs.get(session);
    if (mapped !== undefined) unregisterLiveTmpDir(mapped);
    scratchDirs.delete(session);
  };
  const rmScratch = (session: string, dir: string): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // Teardown never crashes the host over a directory; the stale sweep
      // (or the tmp policy) gets it another day.
      logger.warn(`[tool-exec] scratch reclaim for ${session} failed: ${formatError(e)}`);
    }
  };
  const plan: FencePlanner = (session, cls, roots) => {
    // A live plan DISARMS any pending scratch release (all generations):
    // the session resumed, so its dir (current mapping, or the fresh one
    // minted below) is in use again and no late `released` ack may rm it.
    armedRelease.delete(session);
    const key = `${session}\u0000${cls}\u0000${roots.join("\u0000")}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    // Probe first (cached): a host with no working jail plans nothing and
    // mints no scratch dir (the scratch map lives only past this gate).
    if (execFenceBackend() === null) {
      memo.set(key, null);
      return null;
    }
    // One scratch dir per session: a memo miss for a new class or roots-set
    // of an already-planned session reuses the session's dir (the name
    // carries no class segment).
    let scratch = scratchDirs.get(session);
    if (scratch === undefined) {
      scratch = mkdtempSync(
        `${join(tmpdir(), `hotdog-exec-${sanitizeForPath(session)}-`)}`,
      );
      scratchDirs.set(session, scratch);
      registerLiveTmpDir(scratch);
    }
    let spec: WireFence | null = null;
    const { prefixArgv, probe } = planFor({
      roots,
      cls,
      scratch,
      command: process.execPath,
      args: [RUNNER_ENTRY],
      repoRoot: PROJECT_ROOT,
    });
    if (prefixArgv && probe) {
      spec = { id: fenceIdentity(prefixArgv), prefix: prefixArgv };
    }
    memo.set(key, spec);
    return spec;
  };
  // The memo key starts with `${session}\u0000`, so a prefix drop hits exactly
  // one session's tuples and its scratch mapping (the next plan mints a
  // FRESH dir); siblings' memos and mappings survive untouched. Never rm()d
  // -- a live pool entry may still have the dropped dir bound; reclamation
  // is armRelease/finishRelease's job (see the FencePlanner docs).
  plan.dropSession = (session: string) => forgetSession(session);
  plan.armRelease = (session: string, seq: number) => {
    armedRelease.set(session, seq);
  };
  plan.finishRelease = (session: string, seq: number) => {
    // Generation gate: a stale ack (an earlier SESSION_END re-fire whose
    // bucket drained late) or an ack for a release the plan() disarm already
    // cancelled must never rm. Only the CURRENT arm's seq answers.
    if (armedRelease.get(session) !== seq) return;
    armedRelease.delete(session);
    const dir = scratchDirs.get(session);
    // Drop the memo too: a resumed session must replan, and the next plan
    // mints a fresh dir (the child's fence-id-mismatch replace rule then
    // respawns any entry still standing under the dead plan).
    forgetSession(session);
    if (dir !== undefined) rmScratch(session, dir);
  };
  plan.releaseAll = () => {
    for (const [session, dir] of scratchDirs) {
      unregisterLiveTmpDir(dir);
      rmScratch(session, dir);
    }
    scratchDirs.clear();
    memo.clear();
    armedRelease.clear();
  };
  return plan;
}

/**
 * Age past which a `hotdog-*-` tmp dir is treated as abandoned by whatever
 * minted it. Module constant (no config key by doctrine). Safety layers, in
 * order of trust:
 *  1. Live-dir immunity: dirs registered in THIS process (planner maps,
 *     agent-browser fallback dirs) are never swept at any age.
 *  2. Freshness, dir AND one entry level: a live jail is bound to a dir its
 *     tools create/remove entries in (dir mtime moves), and a runner
 *     appending to one existing tmp file for days moves only the FILE's
 *     mtime -- so a dir counts as young if it or any direct entry is younger
 *     than the threshold. Unreadable entries/dirs count as young.
 *  3. Age itself, for the cross-process case: two hotdog processes can
 *     coexist and each mints here, and OUR registry cannot see THEIR live
 *     dirs -- absence from our map proves nothing. Residual risk, stated
 *     honestly: a dir in another process that has seen NO entry create/
 *     delete AND no file-mtime touch for 3 straight days is swept. For exec
 *     scratch that is nearly impossible in practice (idle pool entries die
 *     at the 5-minute idle reap, so a live bind is a busy bind), and the
 *     agent-browser fallback dir self-heals (mkdir -p on the next save).
 * Never sweep younger, never sweep a foreign prefix.
 */
export const STALE_TMP_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Dirs whose in-process owner considers them live, whatever the clock says
 * (any prefix). The sweep skips these unconditionally; the exec planner
 * registers/unregisters its current mappings, and agent-browser registers
 * its per-activation fallback dir. In-process only: other processes' live
 * dirs fall to the freshness/age rules (see STALE_TMP_MAX_AGE_MS).
 */
const liveTmpDirs = new Set<string>();

export function registerLiveTmpDir(dir: string): void {
  liveTmpDirs.add(dir);
}

export function unregisterLiveTmpDir(dir: string): void {
  liveTmpDirs.delete(dir);
}

/** Shallow freshness pass: dir or ANY direct entry (or an unreadable one) younger than the threshold. */
function hasFreshTmpEntry(dir: string, now: number): boolean {
  try {
    for (const name of readdirSync(dir)) {
      try {
        if (now - statSync(join(dir, name)).mtimeMs < STALE_TMP_MAX_AGE_MS) return true;
      } catch {
        return true; // an entry we cannot stat is presumed alive
      }
    }
    return false;
  } catch (e) {
    logger.warn(`[tool-exec] stale tmp sweep cannot read entries of ${dir}: ${formatError(e)}`);
    return true; // an unreadable dir is presumed alive
  }
}

/**
 * Remove own-prefix tmp dirs older than STALE_TMP_MAX_AGE_MS (the boot
 * janitor for what crash-paths, a lost ack, and pre-reclaim history left
 * behind), sparing registered live dirs at any age and dirs fresh at the
 * entry level. Tolerates unreadable entries (stat/race failures are logged
 * and skipped); returns the count swept. Parameterized base/now for tests;
 * production calls take the defaults.
 */
export function sweepStaleTmpDirs(
  prefix: string,
  base: string = tmpdir(),
  now: number = Date.now(),
): number {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch (e) {
    logger.warn(`[tool-exec] stale tmp sweep cannot read ${base}: ${formatError(e)}`);
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(base, name);
    if (liveTmpDirs.has(path)) continue; // a live owner in this process: never, at any age
    try {
      const st = statSync(path);
      if (!st.isDirectory()) continue; // prefix collisions with files are not ours
      if (now - st.mtimeMs < STALE_TMP_MAX_AGE_MS) continue; // dir itself too young to call dead
      if (hasFreshTmpEntry(path, now)) continue; // activity lives at the entry level
      rmSync(path, { recursive: true, force: true });
      swept++;
    } catch (e) {
      logger.warn(`[tool-exec] stale tmp sweep skipped ${path}: ${formatError(e)}`);
    }
  }
  if (swept > 0) logger.info(`[tool-exec] stale tmp sweep removed ${swept} "${prefix}*" dir(s)`);
  return swept;
}

/**
 * Consecutive broker crash-respawns allowed before the plane reports
 * degraded and refuses to spawn. Past the cap the answer is a loud
 * error, never a silent downgrade to inline: a security posture must not fail
 * open. Counter resets whenever a call completes, so a broker that dies once
 * an hour is not a degraded broker.
 */
const DEFAULT_RESPAWN_CAP = 3;

/**
 * Sliding crash-death window (increment-3 review follow-up): a broker that
 * dies once per served call resets the consecutive counter forever, so a
 * plain-spawn broker with a startup bug would respawn indefinitely.
 * RESPAWN_WINDOW_DEATHS crash deaths within RESPAWN_WINDOW_MS degrade the
 * plane regardless of completed calls in between.
 */
const RESPAWN_WINDOW_MS = 60_000;
const RESPAWN_WINDOW_DEATHS = 3;

export interface ToolExecBrokerOptions {
  /** Interpreter for the broker entry. Defaults to the running bun. */
  execPath?: string;
  /** Broker entry module. Defaults to `tool-exec-broker-main.ts` (the child program). */
  brokerEntry?: string;
  /**
   * Idle time before the broker drops a pool entry. Passed to the child as
   * argv (the fence is argv; so is every knob the child needs). Test seam --
   * unset takes tool-exec-layout's default via idleReapMsOrDefault().
   */
  idleReapMs?: number;
  /** See DEFAULT_RESPAWN_CAP. Test seam. */
  respawnCap?: number;
  /**
   * Fence policy from the resolved config: the BOOT posture, what every
   * session without a runtime override follows. Per-session overrides
   * (`setExecFencePolicy`, `/fence`) outrank it for their own session only --
   * see `sharedToolExecBroker`.
   */
  fence?: "off" | "probe";
  /**
   * The same posture as a READER instead of a snapshot. A host whose config
   * lives in a store passes one, and every plan-time decision then follows the
   * file: the invoke that lands after a write is planned under the new posture,
   * the broker child replaces the pool entry whose fence no longer matches
   * (the entry's kernel fence is what it was spawned with), and an invoke
   * already in flight keeps the fence its frame carried. Sessions with a
   * runtime override are unaffected -- the override outranks the file for its
   * own session either way. Read once per plan; a reader that throws is
   * reported and answered with the last posture it returned (never with a
   * guess: this decides whether a spawn is jailed).
   */
  fencePolicy?: ConfigKnob<"off" | "probe">;
  /**
   * Scrub secret-shaped env keys at the broker spawn. Default true. `false`
   * is the `envScrubbing: false` / `--disable-env-scrubbing` opt-out, and it
   * must reach this spawn too: pool entries inherit the broker's env, so a
   * broker that scrubbed unconditionally would silently defeat the opt-out
   * for every plane-routed tool (the runner's BashTool cannot restore keys
   * that never arrived).
   */
  envScrubbing?: boolean;
  /** Exact extra secret names (`envScrub.extra`) beyond the substring heuristics. */
  envScrubExtra?: readonly string[];
  /**
   * Test seam replacing the built-in planner: any prefix argv can stand in
   * for the jail backend (e.g. `env VAR=...`) so the fence plumbing is tested
   * on hosts without it. `null` disables the fence, like `fence: "off"`.
   */
  fencePlan?: FencePlanner | null;
  /**
   * Pool tool descriptors, shipped to the broker child as the register
   * frame (first frame of every spawn, replayed by the child to every
   * runner): no invoke can outrun the runner's tool map. Unset means an
   * empty list -- the runner starts tool-less and every invoke answers the
   * loud "not registered in the runner" error, never a silent fallback.
   */
  toolDescriptors?: WireToolDescriptor[];
}

interface PendingCall {
  resolve: (r: WireToolResult) => void;
  reject: (e: Error) => void;
}

export class ToolExecBroker implements ToolExecLink {
  #opts: ToolExecBrokerOptions;
  #respawnCap: number;
  #proc: ChildProcess | null = null;
  #starting: Promise<void> | null = null;
  #onReady: (() => void) | null = null;
  #onFatal: ((e: Error) => void) | null = null;
  #pending = new Map<string, PendingCall>();
  /**
   * Keep the host alive exactly while invokes are in flight: ref the broker
   * child (and its pipes) when #pending is non-empty, unref when it drains.
   * The spawn-time unref alone raced the first invoke on Bun/Windows, where
   * an unref'd child drops the last loop handle mid-call and the host exits
   * 0 with the invoke promise pending (started-with-no-result session log).
   */
  #syncBrokerRef(): void {
    const proc = this.#proc;
    if (!proc) return;
    try {
      if (this.#pending.size > 0) {
        proc.ref();
        for (const pipe of proc.stdio) (pipe as { ref?: () => void } | null)?.ref?.();
      } else {
        proc.unref();
        for (const pipe of proc.stdio) (pipe as { unref?: () => void } | null)?.unref?.();
      }
    } catch {
      // No ref/unref available: the plane keeps its spawn-time posture
      // rather than failing the call.
    }
  }
  #seq = 0;
  /** Monotonic release generation (per frame; finishRelease compares per session). */
  #releaseSeq = 0;
  /** Set when the child dies on its own (not by close()); consumed at respawn. */
  #crashed = false;
  #closing = false;
  #respawns = 0;
  /** Crash-death timestamps for the sliding window (catches the die-after-each-call flapper). */
  #deaths: number[] = [];
  #degraded = false;
  #degradedReason = "";
  /** The probe-planning machinery (built-in memoized planner or seam replacement). */
  #fencePlan: FencePlanner | null;
  /** The BOOT shape: do sessions without an override consult the machinery at all? */
  #bootFenced: boolean;
  /** The last posture a fence POLICY READER answered (also the fallback when a reader throws). */
  #lastFence: "off" | "probe";
  /** Per-session runtime overrides (the `/fence` command surface). */
  #sessionFence = new Map<string, "off" | "probe">();

  constructor(opts: ToolExecBrokerOptions = {}) {
    this.#opts = opts;
    this.#respawnCap = opts.respawnCap ?? DEFAULT_RESPAWN_CAP;
    // The seam encodes the boot shape (a function plans, null disables, like
    // fence: "off"); without it the boot fence option decides, default probe.
    this.#bootFenced =
      opts.fencePlan !== undefined
        ? opts.fencePlan !== null
        : (opts.fence ?? "probe") !== "off";
    this.#fencePlan =
      opts.fencePlan !== undefined
        ? opts.fencePlan
        : createFencePlanner(opts.fence ?? "probe");
    this.#lastFence = opts.fence ?? "probe";
    // Boot janitor: sweep scratch dirs older than STALE_TMP_MAX_AGE_MS off
    // the construction path (deferred, unref'd -- never blocks the first
    // tool exec, never the reason the host stays alive). Age-based, so a
    // coexisting hotdog process's live dirs are never touched (see
    // sweepStaleTmpDirs).
    const janitor = setTimeout(() => sweepStaleTmpDirs("hotdog-exec-"), 0);
    janitor.unref?.();
  }

  /** True once consecutive crash-respawns exhausted the cap. */
  get degraded(): boolean {
    return this.#degraded;
  }

  /**
   * The broker child's pid, or null when no child is running. Diagnostics and
   * tests: pool entries are this process's children, so a pid is what you need
   * to reason about the plane from outside it.
   */
  get pid(): number | null {
    return this.#proc?.pid ?? null;
  }

  /**
   * Plan-time fence for one (session, class, roots) tuple. Effective policy:
   * the session's runtime override when it has one (probe -> plan as probe,
   * off -> null fence), otherwise the boot shape. A session flipped to probe
   * on a boot-off broker gets the built-in planner lazily (the memo starts
   * empty; nothing pre-boot is resurrected).
   */
  #planFence(session: string, cls: ExecClass, roots: string[]): WireFence | null {
    const policy = this.#sessionFence.get(session) ?? this.#currentFence();
    if (policy === "off") return null;
    if (!this.#fencePlan) this.#fencePlan = createFencePlanner("probe");
    return this.#fencePlan?.(session, cls, roots) ?? null;
  }

  /**
   * The posture for a session with no runtime override: the reader's answer
   * when this broker was built with one, the pinned boot posture otherwise.
   * A throwing reader is logged and answered with the last value this broker
   * served (boot posture on the first plan) -- an unreadable config must not
   * silently pick a spawn posture, and the alternative (throwing out of an
   * invoke) would fail the tool call for a config the plane was already
   * running under.
   */
  #currentFence(): "off" | "probe" {
    if (this.#opts.fencePolicy === undefined) return this.#bootFenced ? "probe" : "off";
    try {
      const read = readKnob(this.#opts.fencePolicy);
      if (read !== "off" && read !== "probe") throw new Error(`fence policy reader answered ${JSON.stringify(read)}`);
      this.#lastFence = read;
      return read;
    } catch (e: unknown) {
      logger.error(
        `[tool-exec] the fence-policy reader failed (${formatError(e)}); keeping the last posture "${this.#lastFence}"`,
      );
      return this.#lastFence;
    }
  }

  /**
   * Set (or replace) ONE session's runtime fence policy. Only that session's
   * memoized plans are dropped (`dropSession` on the planner memo, keyed by
   * session id) so its next invoke replans under the new policy -- sibling
   * sessions' memo entries survive untouched, byte-identical: another
   * session's toggle must never force-replace their entries. `fencePlan`
   * mirrors the constructor's test seam (any prefix argv stands in for the
   * jail backend); production callers pass only the policy.
   *
   * No forced reap of existing pool entries: the broker child already
   * replaces an entry whose fenceId mismatches the fence planned for the
   * invoke (the executor-replaced machinery is the enforcement; the toggle
   * leans on it). In-flight entries keep the fence they were born with --
   * their process is the old argv; the toggled session's entry swaps on its
   * next invoke, or idles out like any other entry.
   */
  setSessionFencePolicy(
    session: string,
    policy: "off" | "probe",
    fencePlan?: FencePlanner | null,
  ): void {
    if (fencePlan !== undefined) {
      this.#fencePlan = fencePlan; // seam replacement (an explicit null disables planning again)
    }
    this.#sessionFence.set(session, policy);
    this.#fencePlan?.dropSession?.(session);
  }

  /** The session's runtime override, or null (follow the boot config). */
  getSessionFencePolicy(session: string): "off" | "probe" | null {
    return this.#sessionFence.get(session) ?? null;
  }

  /** Live per-session overrides, insertion-ordered (status surfaces enumerate these). */
  fenceOverrides(): Iterable<[string, "off" | "probe"]> {
    return this.#sessionFence;
  }

  /** Drop every override (test reset; production has no clear path by design). */
  clearSessionFenceOverrides(): void {
    this.#sessionFence.clear();
  }

  /**
   * Execute one tool call on the plane. Rejects (never downgrades) when the
   * broker cannot start, dies, or closes with the call in flight; the
   * executor turns that into an error tool result, so the session-log
   * started-with-no-result record still classifies as outcome-unknown.
   */
  async invoke(req: {
    id?: string;
    session: string;
    tool: string;
    args: string | Record<string, unknown>;
    ctx: InvokeFrame["ctx"];
    /** The model-facing tool call id; `id` correlates cancel, this attributes output. */
    toolCallId?: string;
  }): Promise<WireToolResult> {
    await this.#ensureStarted();
    const proc = this.#proc!;
    const id = req.id ?? `x${++this.#seq}`;
    const fence = this.#planFence(req.session, "rw", req.ctx.workspace.roots);
    const frame: InvokeFrame = {
      id,
      op: "invoke",
      session: req.session,
      class: "rw",
      ...(fence ? { fence } : {}),
      ...(req.toolCallId !== undefined ? { toolCallId: req.toolCallId } : {}),
      tool: req.tool,
      args: req.args,
      ctx: req.ctx,
    };
    const settled = new Promise<WireToolResult>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#syncBrokerRef();
    proc.stdin!.write(encodeFrame(frame) + "\n", (err) => {
      const p = this.#pending.get(id);
      if (err && p) {
        this.#pending.delete(id);
        this.#syncBrokerRef();
        p.reject(new Error(`[tool-exec] broker write failed: ${err.message}`));
      }
    });
    return settled;
  }

  /**
   * Interrupt an in-flight call. Fire-and-forget: the caller settles
   * the call itself, and whatever the runner answers afterwards is dropped
   * because this id is no longer pending.
   */
  cancel(id: string): void {
    const p = this.#pending.get(id);
    if (p) {
      this.#pending.delete(id);
      this.#syncBrokerRef();
      p.reject(new ToolError(`[tool-exec cancelled] call ${id}`));
    }
    this.#writeFrame({ id, op: "cancel" });
  }

  /**
   * Fire-and-forget pool pre-spawn: never fails a run. The
   * workspace rides along so a warmed entry gets the same fence an invoke
   * would plan; a warm without it still pre-spawns (unfenced) and the first
   * invoke replaces the entry if a fence is expected.
   */
  warm(session: string, cls: ExecClass, workspace?: WireWorkspace): void {
    const fence = workspace ? this.#planFence(session, cls, workspace.roots) : undefined;
    void this.#post({
      op: "warm",
      session,
      class: cls,
      ...(fence ? { fence } : {}),
      ...(workspace ? { workspace } : {}),
    });
  }

  /** Drop pool entries: the supervisor's idle/session-delete hook. */
  reap(session?: string, cls?: ExecClass): void {
    // Pool entries only ever exist inside the broker child: no child,
    // nothing to reap -- and a teardown hook must never spawn the plane
    // just to ask it for entries it cannot have.
    if (!this.#proc) return;
    void this.#post({ op: "reap", session, class: cls });
  }

  /**
   * Session end: drop the session's pool entries AND arm its scratch-dir
   * reclaim. The teardown seam is the SESSION_END wiring in
   * `wireSessionEndReap` (agent-factory.ts): this is what it calls on the
   * real link, in place of the bare `reap`. SESSION_END re-fires (the
   * registry re-fires on delete, task paths fire on shared hooks), so every
   * frame carries a monotonic generation `seq`.
   *
   * The safety guarantee, stated exactly: the scratch dir is rm()'d only
   * when no live pool entry and no fence plan can reference it --
   *  - entries: the child's FIFO watch answers `released` for seq N only
   *    after the PROCESS of every entry dropped at seq <= N has exited (a
   *    re-fired release with nothing left to drop cannot jump ahead of a
   *    draining older bucket; a draining runner may bind the dir until its
   *    death);
   *  - plans: the ack rm's only when seq is the CURRENT arm (finishRelease),
   *    and any plan() for the session after that arm DISARMS (clears the
   *    arm), so a resumed session keeps its dir against any ack; on the
   *    reclaimed side the confirmation drops the session's memo AND mapping,
   *    and the next plan mints a fresh dir;
   *  - death: if the child dies before answering, releaseAll purges (its
   *    runners die with their jails: --die-with-parent, the pid namespace).
   * No child means nothing to wait for and nothing to reclaim (same
   * no-spawn-on-teardown rule as reap()).
   */
  release(session: string): void {
    if (!this.#proc) return;
    const seq = ++this.#releaseSeq;
    this.#fencePlan?.armRelease?.(session, seq);
    void this.#post({ op: "release", session, seq });
  }

  async #post(frame: OutboundFrame): Promise<void> {
    try {
      await this.#ensureStarted();
      this.#writeFrame(frame);
    } catch (e) {
      // A dropped warm/reap costs an entry, not a run.
      logger.warn(`[tool-exec] ${(frame as { op: string }).op} frame dropped: ${formatError(e)}`);
    }
  }

  #writeFrame(frame: OutboundFrame): void {
    const stdin = this.#proc?.stdin;
    if (!stdin || !stdin.writable) return;
    try {
      stdin.write(encodeFrame(frame) + "\n");
    } catch (e) {
      logger.warn(`[tool-exec] frame write failed: ${formatError(e)}`);
    }
  }

  /** Tear the child down (stdin EOF -> broker kills its pool -> exit). For shutdown and tests. */
  async close(): Promise<void> {
    const proc = this.#proc;
    if (!proc) return;
    // Deliberate teardown, not a crash: it must not consume respawn budget.
    this.#closing = true;
    this.#proc = null;
    this.#starting = null;
    let childGone = false;
    const exited = new Promise<void>((resolve) =>
      proc.once("exit", () => {
        childGone = true;
        resolve();
      }),
    );
    try {
      proc.stdin?.end();
    } catch {
      // already gone
    }
    // Grace covers the runner-side drain (in-flight cancel + bash SIGKILL
    // escalation, ~2s) so an orderly close takes the whole tree with it; a
    // broker that outlives the grace is killed and the runners drain alone.
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3500).unref())]);
    try {
      proc.kill();
    } catch {
      // already gone
    }
    if (!childGone) {
      // Outlived the grace: the kill is delivered but the scratch purge must
      // not outrun the child's actual death either (its runners die with the
      // jail at broker exit) -- give the exit event a short beat before the
      // purge. Unref'd: a wedged child must not hold the host.
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000).unref())]);
    }
    // The child is gone: its runners died with their jails, so no scratch
    // dir can still be bound. Purge -- the close-time ENOSPC hole. (The
    // crash path purges in #failAll; close nulls #proc first, so the
    // identity-checked #handleDeath never reaches it here.)
    this.#fencePlan?.releaseAll?.();
    const err = new Error("[tool-exec] broker closed");
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
    this.#syncBrokerRef();
  }

  #ensureStarted(): Promise<void> {
    if (this.#starting) return this.#starting;
    if (this.#degraded) return Promise.reject(degradedError(this.#degradedReason));
    if (this.#crashed) {
      this.#crashed = false;
      let reason: string | null = null;
      if (this.#respawns >= this.#respawnCap) {
        reason = `died ${this.#respawns} times in a row (respawn cap ${this.#respawnCap})`;
      } else {
        // Sliding death window: consecutive respawns reset when a call
        // completes (a flapping host is not a crash loop), but that reset is
        // unreachable protection for a broker that dies once per served call.
        // Deaths inside the window count regardless of completions.
        const now = Date.now();
        this.#deaths = this.#deaths.filter((t) => now - t <= RESPAWN_WINDOW_MS);
        if (this.#deaths.length >= RESPAWN_WINDOW_DEATHS) {
          reason =
            `died ${this.#deaths.length} times within ${RESPAWN_WINDOW_MS / 1000}s ` +
            `(sliding-window cap ${RESPAWN_WINDOW_DEATHS}; completions do not reset this one)`;
        }
      }
      if (reason) {
        this.#degraded = true;
        this.#degradedReason = reason;
        return Promise.reject(degradedError(reason));
      }
      this.#respawns++;
      logger.warn(`[tool-exec] respawning broker worker (${this.#respawns}/${this.#respawnCap})`);
    }
    this.#closing = false;
    let proc: ChildProcess;
    try {
      proc = spawn(
        this.#opts.execPath ?? process.execPath,
        [
          this.#opts.brokerEntry ?? BROKER_ENTRY,
          `--idle-reap-ms=${idleReapMsOrDefault(this.#opts.idleReapMs)}`,
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: PROJECT_ROOT,
          // The tool plane never sees provider credentials or hotdog's own
          // env; pool entries inherit from the broker. `envScrubbing: false`
          // copies the full environment on purpose (see ToolExecBrokerOptions).
          env: copyScrubbedEnv(
            process.env,
            this.#opts.envScrubExtra,
            this.#opts.envScrubbing !== false,
          ) as Record<string, string>,
        },
      );
    } catch (e) {
      return Promise.reject(new Error(`[tool-exec] broker spawn failed: ${formatError(e)}`));
    }
    this.#proc = proc;
    // Pipe errors (EPIPE racing a dying child) arrive on the stdio sockets,
    // not just the write callbacks; an unhandled 'error' event would throw in
    // the supervisor. Death itself is handled via the exit/error events.
    proc.stdin?.on("error", () => {});
    proc.stdout?.on("error", () => {});
    proc.stderr?.on("error", () => {});
    // Descriptors before any other frame: the pipe is FIFO, so write order
    // here is arrival order at the child and, transitively, at each runner
    // (the child replays register first at every runner spawn). The pipe
    // error handlers attach first so a child dying mid-write cannot emit an
    // unhandled event.
    this.#writeFrame({ op: "register", tools: this.#opts.toolDescriptors ?? [] });
    // The plane must never be the reason a host process stays alive: a one-shot
    // `hotdog -p` that warmed an entry would otherwise sit holding the broker's
    // stdio open forever. unref drops the claim, and the broker still goes away
    // with us -- its stdin hits EOF and it takes its pool down.
    // Spawn-time posture is idle (nothing pending yet): unref, and let
    // #syncBrokerRef re-ref the child for the duration of each invoke.
    this.#syncBrokerRef();
    this.#starting = new Promise<void>((resolve, reject) => {
      this.#onReady = resolve;
      this.#onFatal = reject;

      const decoder = new LineDecoder();
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        let lines: string[];
        try {
          lines = decoder.push(chunk);
        } catch (e) {
          // A broker child that emits an oversized (or hostile) frame has a
          // frame stream we cannot trust past it -- so it is broker death:
          // the existing crash path fails pending calls, consumes respawn
          // budget, and degrades once the caps run out. The kill is the piece
          // a real crash performed on its own; the exit handler that follows
          // is identity-checked, so it no-ops.
          if (this.#proc === proc) {
            this.#handleDeath(
              proc,
              new Error(`[tool-exec] broker frame overflow: ${formatError(e)}`),
            );
            try {
              proc.kill();
            } catch {
              // already gone
            }
          }
          return;
        }
        for (const line of lines) this.#handleLine(line);
      });
      // stderr is a log channel: an oversized line loses only itself; drop it
      // and resume with a fresh decoder at the next chunk.
      let errDecoder = new LineDecoder();
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (chunk: string) => {
        try {
          for (const line of errDecoder.push(chunk)) logger.warn(`[tool-exec:broker] ${line}`);
        } catch (e) {
          logger.warn(`[tool-exec:broker] stderr frame overflow dropped: ${formatError(e)}`);
          errDecoder = new LineDecoder();
        }
      });
      proc.on("error", (e: Error) => {
        this.#handleDeath(proc, new Error(`[tool-exec] broker process error: ${e.message}`));
      });
      proc.on("exit", (code) => {
        this.#handleDeath(
          proc,
          new Error(`[tool-exec] broker worker exited (code ${code ?? "signal"})`),
        );
      });
    });
    return this.#starting;
  }

  /**
   * The death of a child we already replaced (close(), or one respawn after
   * another) must not clobber the current child's bookkeeping, so the events
   * are identity-checked. A death that was not our own teardown consumes
   * respawn budget.
   */
  #handleDeath(proc: ChildProcess, err: Error): void {
    if (this.#proc !== proc) return;
    if (!this.#closing) {
      this.#crashed = true;
      this.#deaths.push(Date.now());
    }
    this.#failAll(err);
  }

  #handleLine(line: string): void {
    let frame: InboundFrame;
    try {
      frame = JSON.parse(line) as InboundFrame;
    } catch {
      logger.warn(`[tool-exec:broker] malformed frame dropped: ${line.slice(0, 200)}`);
      return;
    }
    if ("ok" in frame) {
      const p = this.#pending.get(frame.id);
      // Not pending = the caller already settled it (cancel) and stopped
      // listening: the late reply is dropped, exactly as a cancelled
      // uninterruptible tool's reply must be.
      if (!p) return;
      this.#pending.delete(frame.id);
      this.#syncBrokerRef();
      if (frame.ok) {
        // A call completed: the plane works, so crash-respawn history is stale.
        this.#respawns = 0;
        p.resolve(frame.result);
      } else {
        p.reject(wireFailToError(frame.error));
      }
      return;
    }
    if (frame.op === "ready") {
      const ready = this.#onReady;
      this.#onReady = null;
      this.#onFatal = null;
      ready?.();
      return;
    }
    if (frame.op === "released") {
      // Confirmed entry death for one release generation: the armed reclaim
      // may now rm, but ONLY if this seq is the current arm (stale re-fire
      // acks and post-resume acks are no-ops in the planner).
      this.#fencePlan?.finishRelease?.(frame.session, frame.seq);
      return;
    }
    if (frame.op === "log") {
      // Defense in depth: the relay whitelists runner levels, but this site
      // must never index the logger with a bare wire string -- an off-set
      // level would throw inside the stdout handler. Own function properties
      // only, so prototype-shaped keys ("__proto__", "constructor") cannot
      // ride through as inherited members either.
      const level = frame.level;
      if (
        typeof level === "string" &&
        Object.hasOwn(logger, level) &&
        typeof logger[level] === "function"
      ) {
        logger[level](`[tool-exec:broker] ${frame.msg}`);
      }
    }
  }

  #failAll(err: Error): void {
    this.#proc = null;
    this.#starting = null;
    // Pool entries live and die inside the child: a dead child means every
    // fenced runner went down with its jail (--die-with-parent fires on
    // broker death even by SIGKILL; the pid namespace takes the rest), so
    // no scratch dir can still be bound host-side. Purge them all -- the
    // ENOSPC hunt's crash-path hole (a pending `released` ack never arrives).
    this.#fencePlan?.releaseAll?.();
    const fatal = this.#onFatal;
    this.#onFatal = null;
    this.#onReady = null;
    fatal?.(err);
    for (const { reject } of this.#pending.values()) reject(err);
    this.#pending.clear();
    this.#syncBrokerRef();
  }
}

/** Past a respawn cap or the death window: loud, capped, never an inline downgrade. */
function degradedError(reason: string): ToolError {
  return new ToolError(
    `[tool-exec degraded] broker worker ${reason}; ` +
      "it is not being respawned and calls are NOT falling back to in-process execution. " +
      "Check the [tool-exec:broker] log lines, or set toolExec: \"inline\" deliberately.",
  );
}

/**
 * FailFrame payloads: the plain wire error, the executor-died shape (a pool
 * entry that vanished with the call in flight), or the executor-replaced
 * shape (a deliberate swap: the fence plan changed under a live entry).
 * Surfaced as "[tool-exec crashed]" respectively "[tool-exec replaced]" error
 * tool results; the entry itself is already gone from the broker's pool map,
 * so the next call re-fills it.
 */
function wireFailToError(error: WireError | ExecutorDiedError | ExecutorReplacedError): Error {
  if ("message" in error) return reviveWireError(error);
  if (error.kind === "executor-died") {
    return new ToolError(
      `[tool-exec crashed] pool entry ${error.poolKey ?? "?"} died with the call in flight`,
    );
  }
  if (error.kind === "executor-replaced") {
    return new ToolError(
      `[tool-exec replaced] pool entry ${error.poolKey ?? "?"} was replaced by a changed fence plan with the call in flight`,
    );
  }
  return new Error(`[tool-exec] unknown fail frame (kind ${String((error as { kind?: string }).kind)})`);
}
