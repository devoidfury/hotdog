// The snapshot engine: one status run per repo per tick (cadence), shared by
// every consumer, with skip-if-running, overflow stop, adaptive backoff, and
// the last-good freeze. Transport is NOT this file's business: the extension
// publishes it through the workspaceStatus push service and the websocket
// extension relays it over authenticated sockets.
//
// Invariants:
//  - A failed run NEVER clears badges: the last-good snapshot keeps serving,
//    stale-flagged, and its issued-oid set is preserved too -- an in-flight
//    blob read against the snapshot a client just saw must not refuse
//    because the next tick tripped.
//  - gen bumps only when the published content changes. onChanged fires on
//    that bump only, so unchanged ticks cost the relay nothing, and a
//    client that has seen gen N ignores frames at gen <= N.
//  - Overflow (the STATUS_CAP) parks a repo's cadence runs until an explicit
//    refresh(); the cadence knob at 0 parks everything the same way.
//  - `h` ships only over a regular worktree file: a symlink or a gone path
//    yields no gutter base and its oid is never issued.

import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type {
  WorkspaceStatusRepoWire,
  WorkspaceStatusSnapshotWire,
} from "@extensions/websocket/protocol.ts";
import { logger } from "@utils/logger.ts";
import { decodeText, type RunGit } from "./git.ts";
import { parsePorcelainV2, type StatusEntry } from "./porcelain.ts";

/** Hard cap on status records (the huge-repo statusLimit). */
export const STATUS_CAP = 10_000;
/** Explicit refresh() rate limit, per repo. */
export const FORCE_REFRESH_MIN_MS = 5_000;
/** Backoff: after 3 unchanged results, stretch x2 up to 10 s. */
export const BACKOFF_AFTER_UNCHANGED = 3;
export const BACKOFF_MAX_MS = 10_000;

interface RepoTrack {
  root: string;
  /** Last successful snapshot (wire shape minus the stale flag); a failed
   *  run keeps serving this, stale. */
  last: Omit<WorkspaceStatusRepoWire, "stale"> | null;
  stale: boolean;
  warnedFailure: boolean;
  lastForcedAt: number;
}

export interface EngineDeps {
  runGit: RunGit;
  /** Clock injection seam for the rate-limit tests; defaults to Date.now. */
  now?: () => number;
  /** Regular-file oracle for the gutter-base prune; defaults to
   *  lstat. Tests with synthetic roots inject a permissive one. */
  isRegular?: (absPath: string) => boolean;
}

/** lstat, never stat: a symlink to a regular file still refuses the gutter,
 *  like VSCode's quick-diff. A thrown lstat reads as "not a regular file". */
function lstatIsRegular(absPath: string): boolean {
  try {
    return lstatSync(absPath).isFile();
  } catch {
    return false; // gone from the worktree
  }
}

export class StatusEngine {
  #run: RunGit;
  #now: () => number;
  #isRegular: (absPath: string) => boolean;
  #tracked: RepoTrack[] = [];
  #cadenceMs = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running = false;
  #disposed = false;
  #gen = 0;
  #refreshedAt = 0;
  #lastContent = "";
  #unchangedStreak = 0;
  #tickCount = 0;
  #everSucceeded = false;
  #lastError: string | null = null;
  /** oid -> repo root, current and immediately previous published snapshot. */
  #issued = new Map<string, string>();
  #prevIssued = new Map<string, string>();
  #listeners = new Set<() => void>();

  constructor(deps: EngineDeps) {
    this.#run = deps.runGit;
    this.#now = deps.now ?? (() => Date.now());
    this.#isRegular = deps.isRegular ?? lstatIsRegular;
  }

  /** Re-scan discovery (boot + roots config apply). Keeps per-repo history. */
  async rescan(foundRoots: string[]): Promise<void> {
    const previous = new Map(this.#tracked.map((t) => [t.root, t]));
    this.#tracked = foundRoots.map(
      (root) =>
        previous.get(root) ?? {
          root,
          last: null,
          stale: false,
          warnedFailure: false,
          lastForcedAt: 0,
        },
    );
    // New roots mean new content; the next publish reflects them.
    await this.tick();
  }

  trackedRoots(): string[] {
    return this.#tracked.map((t) => t.root);
  }

  setCadenceSecs(secs: number): void {
    this.#cadenceMs = secs > 0 ? Math.round(secs * 1000) : 0;
    this.#unchangedStreak = 0;
    this.#arm();
  }

  /** Stop the timer permanently (extension shutdown). */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#listeners.clear();
  }

  tickCount(): number {
    return this.#tickCount;
  }

  lastError(): string | null {
    return this.#lastError;
  }

  /** Effective next-tick delay under backoff, ms (exported posture for tests
   *  via stats()). */
  nextDelayMs(): number {
    if (this.#cadenceMs <= 0) return 0;
    if (this.#unchangedStreak < BACKOFF_AFTER_UNCHANGED) return this.#cadenceMs;
    const stretched = this.#cadenceMs * 2 ** (this.#unchangedStreak - BACKOFF_AFTER_UNCHANGED + 1);
    return Math.min(stretched, BACKOFF_MAX_MS);
  }

  stats(): { gen: number; repos: number; stale: number; parked: number } {
    return {
      gen: this.#gen,
      repos: this.#tracked.length,
      stale: this.#tracked.filter((t) => t.stale).length,
      parked: this.#tracked.filter((t) => t.last?.truncated === true).length,
    };
  }

  /** One tick: status every non-parked repo, then publish. Overlapping ticks
   *  are skipped, never queued (skip-if-running). */
  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      for (const repo of this.#tracked) {
        if (repo.last?.truncated === true) continue; // parked by overflow
        await this.#runRepo(repo);
      }
      this.#publish();
      this.#tickCount++;
    } finally {
      this.#running = false;
    }
    this.#arm();
  }

  /** Explicit refresh: one forced status run per repo (overflow-parked ones
   *  re-enter here; a repo whose output fits again un-parks by itself),
   *  rate-limited 5 s per repo. The client's focus/tree-reopen bumps and the
   *  websocket refresh handler all land here. */
  async refresh(): Promise<void> {
    if (this.#running) return;
    const eligible = this.#tracked.filter(
      (repo) => this.#now() - repo.lastForcedAt >= FORCE_REFRESH_MIN_MS,
    );
    if (eligible.length === 0) return;
    this.#running = true;
    try {
      for (const repo of eligible) {
        repo.lastForcedAt = this.#now();
        await this.#runRepo(repo);
      }
      this.#publish();
    } finally {
      this.#running = false;
    }
  }

  /** The current published snapshot, or null while nothing has ever
   *  succeeded. Carries the monotonic generation. */
  snapshot(): WorkspaceStatusSnapshotWire | null {
    if (!this.#everSucceeded) return null;
    return {
      gen: this.#gen,
      refreshedAt: this.#refreshedAt,
      repos: this.#tracked
        .filter((t) => t.last)
        .map((t) => ({ ...t.last!, stale: t.stale })),
    };
  }

  /** Generation-change subscription (the push feed). Fires only when a
   *  publish bumps gen; returns the unsubscribe. */
  onChanged(cb: () => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }

  /** Blob allowlist: the current or immediately previous published
   *  snapshot's issued oids only. The allowlist IS the access control --
   *  there is no path- or rev-based lookup here. */
  async readBlob(oid: string): Promise<Uint8Array | null> {
    const root = this.#issued.get(oid) ?? this.#prevIssued.get(oid);
    if (!root) return null;
    const r = await this.#run(["-C", root, "cat-file", "blob", oid]);
    if (!r || r.code !== 0) return null;
    return r.stdout;
  }

  async #runRepo(repo: RepoTrack): Promise<void> {
    const r = await this.#run([
      "-C",
      repo.root,
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ]);
    if (!r || r.code !== 0) {
      repo.stale = true;
      this.#lastError = `git status failed in ${repo.root}: ${r ? `exit ${r.code} ${decodeText(r.stderr).trim().slice(0, 200)}` : "git not runnable"}`;
      if (!repo.warnedFailure) {
        // One throttled warn per failure streak; the freeze is the posture.
        logger.warn(`[git-status] ${this.#lastError} -- keeping the last snapshot`);
        repo.warnedFailure = true;
      }
      return;
    }
    repo.stale = false;
    repo.warnedFailure = false;
    this.#lastError = null;
    const parsed = parsePorcelainV2(decodeText(r.stdout), STATUS_CAP);
    if (parsed.truncated && repo.last?.truncated !== true) {
      logger.warn(
        `[git-status] ${repo.root}: status overflowed the ${STATUS_CAP}-line cap -- badges partial (first ${STATUS_CAP} entries), auto-refresh parked until an explicit refresh`,
      );
    }
    repo.last = {
      key: repoKey(repo.root),
      root: repo.root,
      truncated: parsed.truncated,
      entries: pruneNonRegular(repo.root, parsed.entries, this.#isRegular),
    };
  }

  #publish(): void {
    const repos = this.#tracked
      .filter((t) => t.last)
      .map((t) => ({ ...t.last!, stale: t.stale }));
    if (repos.length === 0 && this.#tracked.length > 0) {
      // Nothing ever succeeded anywhere yet: no snapshot to freeze.
      return;
    }
    const content = JSON.stringify(repos);
    if (content === this.#lastContent) {
      this.#unchangedStreak++;
      // An unchanged publish must NOT swap the issued-oid sets (they still
      // describe what the wire just served), and it bumps no gen: the push
      // feed stays silent, which is the whole "gate first" contract.
      this.#everSucceeded = true;
      return;
    }
    this.#unchangedStreak = 0;
    this.#gen++;
    this.#refreshedAt = this.#now();
    this.#lastContent = content;
    this.#everSucceeded = true;
    // One swap per changed publish: the previous set keeps in-flight reads
    // alive for exactly one more generation.
    this.#prevIssued = this.#issued;
    this.#issued = new Map<string, string>();
    for (const repo of repos) {
      for (const entry of repo.entries) {
        if (entry.h) this.#issued.set(entry.h, repo.root);
      }
    }
    for (const cb of this.#listeners) {
      try {
        cb();
      } catch {
        // One failing listener never unfeeds the others (and never kills
        // the tick): the push is best-effort, the snapshot is the truth.
      }
    }
  }

  #arm(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#disposed || this.#cadenceMs <= 0) return;
    const delay = this.nextDelayMs();
    this.#timer = setTimeout(() => void this.tick(), delay);
    this.#timer.unref?.();
  }
}

/** 12-hex sha1 of the root path -- stable across polls, never the real path
 *  as a join key. */
export function repoKey(root: string): string {
  return createHash("sha1").update(root).digest("hex").slice(0, 12);
}

/** Gutter bases only exist over regular files: a changed path
 *  whose worktree entry is a symlink, a directory, or gone has no blob to
 *  diff, so its `h` never ships and its oid is never issued. Runs only over
 *  the h-carrying subset, once per changed path per snapshot build. */
function pruneNonRegular(
  root: string,
  entries: StatusEntry[],
  isRegular: (absPath: string) => boolean = lstatIsRegular,
): StatusEntry[] {
  return entries.map((e) => {
    if (!e.h) return e;
    if (isRegular(join(root, e.p))) return e;
    const { h: _h, ...rest } = e;
    return rest;
  });
}
