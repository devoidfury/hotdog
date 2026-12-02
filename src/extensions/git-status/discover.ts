// Repo discovery: per start dir (workspace roots + the process cwd), walk up
// to the filesystem root looking for a `.git` entry -- directory OR file (the
// linked-worktree shape is a one-line `gitdir:` FILE, existence-checked
// only -- we never traverse .git from the fs -- and otherwise left to
// `git -C`).
//
// Walk-up alone misses the common daemon shape: the roots are NOT the repo
// (the daemon runs with broad roots like $HOME), and the repos are NESTED
// under them. So where walk-up finds no repo AT a start dir, discovery also
// DESCENDS, bounded:
//  - depth <= 2 below the start (children, then grandchildren);
//  - a directory whose listing exceeds DESCENT_DIR_ENTRY_CAP contributes only
//    its first DESCENT_DIR_ENTRY_CAP names in sorted order (debug-logged: a
//    silently truncated scan would lie);
//  - children containing a `.git` entry are repo candidates and are NEVER
//    descended into (their own status covers their subtree; a nested repo
//    inside a repo is a documented miss);
//  - hidden (dot-prefixed) directories and node_modules are skipped;
//  - at most DESCENT_MAX_CANDIDATES descent candidates in total per discovery
//    (debug-logged when the cap cuts).
// Symlinks are never followed (a listing's dirent kind decides). Descent runs
// only here, and discovery itself runs only at boot and on the
// workspace.paths rescan hook -- never on a cadence tick.
//
// Candidates are deduped and verified with `rev-parse --is-inside-work-tree`
// (a bare/corrupt candidate drops, honest); the result is sorted so the
// payload's repo order is deterministic across polls.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, normalize, parse as parsePath, sep } from "node:path";
import { logger } from "@utils/logger.ts";
import { decodeText, type RunGit } from "./git.ts";

/** How deep below a start dir the descent looks (1 = children only). */
export const DESCENT_MAX_DEPTH = 2;
/** Per-directory listing cap; beyond it only the sorted-first N names scan. */
export const DESCENT_DIR_ENTRY_CAP = 500;
/** Total descent candidates per discovery pass. */
export const DESCENT_MAX_CANDIDATES = 16;

/** The `.git` segment a repo path may legitimately carry nowhere: a
 *  repo-key containing one is rejected belt-and-suspenders. */
function hasGitSegment(p: string): boolean {
  return p.split(sep).includes(".git");
}

/** First directory at-or-above `start` containing a `.git` entry. Normalized
 *  so roots differing only in trailing slashes or `..` dedupe and prefix-join. */
export function walkUpToGitRoot(start: string): string | null {
  let dir = normalize(start);
  const rootName = parsePath(dir).root;
  for (;;) {
    if (existsSync(dir + sep + ".git")) return dir;
    if (dir === rootName || dir === parsePath(dir).root) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Bounded breadth-first descent collecting repo candidates (raw,
 *  unverified) into `found`; `descentCandidates` counts what descent added
 *  across the whole discovery pass (the budget lives in the caller). Silent
 *  on unreadable dirs (they are not ours to read); loud via debug when a cap
 *  cuts the scan. */
function descendForRepos(
  start: string,
  found: Set<string>,
  descentCandidates: { n: number },
): void {
  let frontier = [normalize(start)];
  for (let depth = 0; depth < DESCENT_MAX_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of frontier) {
      let dirents;
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // gone, unreadable, or a racing rename: not ours
      }
      const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (sorted.length > DESCENT_DIR_ENTRY_CAP) {
        logger.debug(
          `[git-status] descent: ${dir} lists ${sorted.length} entries, only the sorted first ${DESCENT_DIR_ENTRY_CAP} are scanned`,
        );
      }
      for (const ent of sorted.slice(0, DESCENT_DIR_ENTRY_CAP)) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
        const child = join(dir, ent.name);
        if (existsSync(join(child, ".git"))) {
          if (descentCandidates.n >= DESCENT_MAX_CANDIDATES) {
            logger.debug(
              `[git-status] descent: candidate cap (${DESCENT_MAX_CANDIDATES}) reached at ${child}; the rest of this pass is not scanned`,
            );
            return; // cap cut the scan
          }
          descentCandidates.n++;
          if (!hasGitSegment(child)) found.add(child);
          // never descend INTO a repo: its own status covers its subtree
        } else {
          next.push(child);
        }
      }
    }
    frontier = next;
  }
}

/** Walk-up from every start dir; where walk-up found nothing at a start,
 *  the bounded descent. Then deduped, .git-segment rejects, verified with
 *  rev-parse (a bare/corrupt candidate drops); sorted. */
export async function discoverRepos(
  startDirs: string[],
  runGit: RunGit,
): Promise<string[]> {
  const found = new Set<string>();
  const descents: string[] = [];
  for (const start of startDirs) {
    const root = walkUpToGitRoot(start);
    if (root) {
      if (!hasGitSegment(root)) found.add(root);
    } else {
      descents.push(start);
    }
  }
  const descentCandidates = { n: 0 };
  for (const start of descents) {
    if (descentCandidates.n >= DESCENT_MAX_CANDIDATES) break;
    descendForRepos(start, found, descentCandidates);
  }
  const verified: string[] = [];
  for (const candidate of [...found].sort()) {
    const r = await runGit(["-C", candidate, "rev-parse", "--is-inside-work-tree"]);
    if (r && r.code === 0 && decodeText(r.stdout).trim() === "true") {
      verified.push(candidate);
    }
  }
  return verified;
}

/** The path->repo join rule: the longest matching repo root
 *  wins, so a nested repo beats its parent for files under it. Absolute-path
 *  byte-exact prefixing only (no realpath -- case-insensitive FS is a
 *  documented v1 miss); returns null when no repo owns the path. */
export function owningRepo(roots: string[], absPath: string): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (absPath === root || absPath.startsWith(root.endsWith(sep) ? root : root + sep)) {
      if (best === null || root.length > best.length) best = root;
    }
  }
  return best;
}
