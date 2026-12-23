// Shared workspace file search: one bounded walk, one matcher, one ignore
// layer. Wire types and wire-bound caps stay with the callers.
//
// THREE LAYERS, deliberately distinct:
// - workspace.deny (deniedRuleFor below) is the SECURITY boundary. Never
//   liftable by a query; enforced here on every entry.
// - The ignore layer is a UX noise filter for THIS walk only. The file
//   tree (listDir) stays unfiltered -- deliberate VSCode posture: the
//   Explorer shows everything, quick-open filters.
// - Plain query matching is neither: what survives the two filters above.
//
// The query matches root-relative path TEXT -- it is never used as a path
// and never reaches the filesystem: no join, no resolveSafe, no fs call
// takes it as an argument; the walk's paths are built by joining readdir
// names onto roots.

import path from "node:path";
import fsPromises, { type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { resolveConfigDir } from "@core/config/defaults.ts";
import { Workspace, pathMatchesRule } from "./workspace.ts";
import { compileGitignore, compileIgnoreLayer } from "./gitignore.ts";

/** One search match: the owning configured root (absolute, as configured)
 *  and the file's path relative to it (OS separators, never absolute). */
export interface FileSearchMatch {
  root: string;
  path: string;
}

/** Per-request walk budgets. Callers own the numbers. */
export interface FileSearchCaps {
  /** Ceiling on matches; a cap-cut walk attests truncated. */
  maxResults: number;
  /** Ceiling on dirents EXAMINED (files and dirs alike; denied entries
   *  count too -- their check cost the scan). Ignore skips cost nothing. */
  maxScanned: number;
  /** Ceiling on directory depth descended below each root. */
  maxDepth: number;
  /** Wall-clock instant (Date.now() units) the walk must stop at, absolute so
   *  a caller that already spent time can hand over what is left. Past it the
   *  walk returns what it has and attests truncated.
   *  Why it exists: a completion popup drops a late answer entirely, so an
   *  over-budget query shows an EMPTY list where a partial one would do.
   *  Absent = no deadline, the count caps alone bind. */
  deadline?: number;
}

export interface FileSearchOptions {
  workspace: Workspace;
  /** Raw query text: lowercase, "/"-split, empty segments dropped. Empty
   *  after cleanup is an error, not a full listing. */
  query: unknown;
  /** false drops the WHOLE ignore layer: no top-predicate use, no nested
   *  .gitignore reads, no `ignored` attestation. Anything else (absent
   *  included) is the ignoring walk. */
  respectIgnores?: boolean;
  /** Skip dot-prefixed entries for free (no scan budget, no descent) unless a
   *  DOTTED query segment prefixes it: "@.hotdog" and the "@.hot" being typed
   *  reach it, "@hotdog" does not. Absent/false walks them like any entry --
   *  the quick-open palette shows the tree it was handed. Deny is untouched and
   *  stays the boundary; this is noise, as with the ignore layer. */
  skipHidden?: boolean;
  caps: FileSearchCaps;
  /** Compiled hotdog.ignore+defaults keep-predicate (see
   *  defaultTopIgnoreLayer); consulted first for every entry. A walk that
   *  ignores but gets no predicate simply has no top layer (nested files
   *  ride along underneath it only when a predicate is present). */
  topIgnoreLayer?: (relPath: string) => boolean;
  /** Empty-query posture. Default (absent/false): an empty query is the
   *  honest error -- no listing. True: an empty query MATCHES EVERY file --
   *  the completion-popup posture, where "@" means "show me what is here".
   *  Caps and the ignore layer still bind; a non-empty query matches with
   *  the normal segment semantics either way. */
  emptyQueryMatchesAll?: boolean;
  /** Clock the deadline is measured against; defaults to Date.now. Tests inject
   *  one because a wall-clock deadline cannot guarantee a mid-walk cut: a fast
   *  box finishes the walk before the deadline ever passes. */
  now?: () => number;
}

export interface FileSearchResult {
  /** Present unless `error` is; matches in walk order (roots in configured
   *  order, minus any root nested under another; per directory, dirs-first/
   *  name order). */
  matches?: FileSearchMatch[];
  /** The walk did not see everything: a cap cut it, the deadline cut it, or
   *  a dir could not be read. Deliberate ignore skips never set it. */
  truncated: boolean;
  /** At least one entry was actually skipped by the ignore layer (never a
   *  lifted one) -- the "a query can unlock more" hint. Never set when the
   *  layer is off. */
  ignored: boolean;
  error?: string;
}

/** Owning root of a lexical absolute path (null when outside every root).
 *  Mirrors workspace.ts's private `within`; resolveSafe stays the
 *  authoritative gate for every fs touch -- this only feeds the entry
 *  filter's root exception. Internal: the `./utils/*` surface stops here. */
function ownerOf(roots: string[], absolutePath: string): string | null {
  for (const r of roots) {
    if (absolutePath === r || absolutePath.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) {
      return r;
    }
  }
  return null;
}

/**
 * Denylist verdict for a walk candidate, mirroring Workspace.#deniedRule
 * exactly (gitignore-style order, last match wins, `!` negations, root
 * exception) via the exported pathMatchesRule. The authoritative check on
 * expand/read is resolveSafe itself; mirroring keeps listings and searches
 * free of dead ends without paying a realpath walk per entry.
 */
export function deniedRuleFor(workspace: Workspace, absolutePath: string): string | null {
  const owner = ownerOf(workspace.roots, absolutePath);
  if (owner === null) return null; // never reached in practice: the listed dir passed resolveSafe
  const comps = absolutePath.split(path.sep).filter(Boolean);
  const ownerComps = owner.split(path.sep).filter(Boolean);
  let matched: string | null = null;
  let denied = false;
  for (const candidate of workspace.deniedPatterns) {
    const negated = candidate.startsWith("!");
    const rule = negated ? candidate.slice(1) : candidate;
    if (!negated && pathMatchesRule(ownerComps, rule)) continue; // the root itself is trusted
    if (pathMatchesRule(comps, rule)) {
      matched = candidate;
      denied = !negated;
    }
  }
  return denied ? matched : null;
}

/** Lexical deny plus the authoritative workspace boundary. Recursive tools
 *  use this before statting, reading, or descending through an entry. */
export function isWorkspacePathAllowed(workspace: Workspace, absolutePath: string): boolean {
  const resolved = path.resolve(absolutePath);
  if (deniedRuleFor(workspace, resolved) !== null) return false;
  try {
    workspace.resolveSafe(resolved);
    return true;
  } catch {
    return false;
  }
}

export interface DeniedWorkspaceEntry {
  absolutePath: string;
}

/** Collect entries that a recursive walk must not return or descend into.
 *  The walk only descends into real directories, never symlinks. Callers
 *  resolve the start and returned paths with resolveSafe; doing that for every
 *  entry here would add a realpath syscall per file on large workspaces. */
export async function deniedWorkspaceEntries(
  workspace: Workspace,
  start: string,
  maxDepth = Number.POSITIVE_INFINITY,
): Promise<DeniedWorkspaceEntry[]> {
  const denied: DeniedWorkspaceEntry[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth >= maxDepth) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);
      const entryDepth = depth + 1;
      if (deniedRuleFor(workspace, absolutePath) !== null) {
        denied.push({ absolutePath });
        continue;
      }
      if (entry.isDirectory() && entryDepth < maxDepth) {
        await walk(absolutePath, entryDepth);
      }
    }
  };
  await walk(path.resolve(start), 0);
  return denied;
}

/** gitignore-style noise patterns the walk skips unless the query lifts one.
 *  Directory patterns (trailing slash), unanchored -- they match at any depth
 *  and the matcher takes the path AND everything below it. .cache/ is in
 *  the list because roots like a home directory swallow ~/.cache (session
 *  stores live there); hotdog.ignore can re-include it via negation, and a
 *  root AT .cache is unaffected (patterns are root-relative). Internal: the
 *  `./utils/*` surface stops here. */
const DEFAULT_IGNORE_PATTERNS = [
  "node_modules/",
  "vendor/",
  "dist/",
  "build/",
  "out/",
  "target/",
  "__pycache__/",
  ".venv/",
  "venv/",
  ".cache/",
];

/** The ignore file beside the config, in the RESOLVED config directory
 *  (resolveConfigDir's chain: CLI > HOTDOG_CONFIG_DIR > /etc/hotdog >
 *  ~/.config/hotdog > bundled). */
const IGNORE_FILENAME = "hotdog.ignore";

/** Ignore-file read cap (256 KiB): a 1.6MB repo-authored .gitignore stalled
 *  searchWorkspace for ~200s, so reads are fstat-gated. An oversized nested
 *  file is skipped as a layer; an oversized hotdog.ignore degrades to
 *  defaults-only. */
export const MAX_IGNORE_FILE_BYTES = 256 * 1024;

/** Walk-wide aggregate of nested-ignore cost. The per-rule budgets bound one
 *  classifier, not the walk: an entry under 8 stacked in-cap .gitignores pays
 *  the SUM of their rulesets (8 budget-max layers measured 339 s at the wire
 *  caps 200/20k/8, PRE/POST identical -- nothing but this constant bounds it).
 *  Nested layers are charged, top-down in DFS order across ALL roots of one
 *  searchWorkspace call, against this single budget; the first layer that
 *  would carry the sum past the budget contributes NOTHING -- never
 *  truncated: past budget stops ignoring and its negations stop reinstating,
 *  the same first-past-drop posture as an over-budget rule. The top layer
 *  (hotdog.ignore) is not charged: user sidecar, one per request, capped by
 *  MAX_IGNORE_FILE_BYTES and the per-rule budgets.
 *  Ceiling: one classify costs at most chain cost x slice length x ~2 ns,
 *  the chain capped here (~8 ms at the caps' longest legal slice, ~2,303
 *  chars: maxDepth 8 dirs of 255-byte names + NAME_MAX 255); the walk's
 *  TOTAL work is bounded by MAX_IGNORE_WALK_CELLS below. Measured for the
 *  in-budget crafted maximum (24 rules x 64 cost = exactly this budget,
 *  every rule alive) at the 20k maxScanned cap: ~4.3 s with 64-char names,
 *  ~10 s at ~96-char paths -- both fully within the cells budget; the
 *  ~2,303-char craft, 105-152 s for a complete walk before the cells
 *  budget existed, spends it ~1.1k entries in. Over-budget layers (any
 *  MAX_GITIGNORE_RULES x MAX_GITIGNORE_RULE_TOKENS-crafted file) drop and
 *  cost nothing instead. Retention: hotdog's own root .gitignore costs 735
 *  and compiles whole with ~800 spare for nested layers; a single root
 *  layer of 128 rules averaging cost > 12 stops ignoring entirely
 *  (documented posture, same as any drop). */
export const MAX_IGNORE_WALK_COST = 1536;

/** Walk-wide budget of CHARGED CELLS -- the length dimension the cost
 *  aggregate above cannot see: per-entry work is charged cost x path
 *  length, so every dirent the ignore layer CLASSIFIES bills the sum over
 *  its live layers of (layer cost x that layer's slice length) -- the same
 *  product, in the same units, the matcher pays (~2 ns per cell, measured
 *  on two hosts). The first entry that would carry the sum past the budget
 *  is not classified, and the walk then stops ignoring entirely for the
 *  rest of the call -- no nested reads, no top-layer checks (deterministic
 *  DFS-order first-past-drop, the same whole-drop posture as any budget;
 *  `ignored` still attests any skip that happened before the spend).
 *  Ceiling: <= ~8 s of charged classify work per call at worst (the walk
 *  pays ~1.9 ns per priced cell end-to-end; the D12-A craft -- exactly-W
 *  chain over 8 dirs of 255-byte names -- measured 105.1 s / 151.6 s
 *  untruncated on two hosts before this gate, 7.6 s after it). Not
 *  charged: the TOP layer (hotdog.ignore) -- its per-entry work scales the
 *  same way, but a max-budget sidecar is user-authored config, the same
 *  trusted posture this budget never polices. Real walks: hotdog's own
 *  repo pays ~5e7 cells (1%); the budget only bites a full 1,536-unit
 *  chain averaging > ~130-char paths across a full 20k-entry walk
 *  (documented drop posture: past spend the walk shows what ignores hid). */
export const MAX_IGNORE_WALK_CELLS = 4_000_000_000;

/** Compile the top ignore predicate for ONE request: built-in defaults ride
 *  as compileGitignore's implicitPatterns (applied FIRST, so a file rule --
 *  including a negation like "!node_modules/" -- overrides a default).
 *  Read per request, no cache: edits apply to the next search and the file
 *  is tiny. Missing or unreadable means defaults only, silently -- a
 *  per-request log line during an editor save storm is spam. */
export async function defaultTopIgnoreLayer(): Promise<(relPath: string) => boolean> {
  let fileContent = "";
  try {
    const ignorePath = path.join(resolveConfigDir(), IGNORE_FILENAME);
    // Same fstat gate as the nested walk.
    const st = await fsPromises.stat(ignorePath);
    if (st.size <= MAX_IGNORE_FILE_BYTES) {
      fileContent = await fsPromises.readFile(ignorePath, "utf-8");
    }
  } catch {
    // missing / unreadable / unreadable dir: defaults only.
  }
  return compileGitignore(fileContent, { implicitPatterns: DEFAULT_IGNORE_PATTERNS });
}

// 3: one- and two-keystroke prefixes ("d", "no", "di", "ou") name nearly
// every default noise dir; three is the shortest segment that must mean it.
const MIN_LIFT_SEGMENT = 3;

/** Lift verdict: does the query explicitly address this ignored entry? A
 *  query segment EQUAL to the entry's own segment name always lifts it;
 *  otherwise only segments of at least MIN_LIFT_SEGMENT chars match by
 *  case-insensitive substring IN EITHER DIRECTION: "node_mod" lifts
 *  node_modules and plain "react" does not. Lifting is UX, not security:
 *  deny still applies inside a lifted dir. */
function liftedByQuery(querySegments: string[], name: string): boolean {
  const lowered = name.toLowerCase();
  return querySegments.some(
    (q) =>
      q === lowered ||
      (q.length >= MIN_LIFT_SEGMENT && (lowered.includes(q) || q.includes(lowered))),
  );
}

/** Hidden-entry lift. Same SHAPE as liftedByQuery, deliberately NOT its test:
 *  that one's either-direction substring lifts ".hotdog" for the plain query
 *  "hotdog", exactly the case a hidden entry must survive. Here the dot is the
 *  ask, so the segment must start with "." and prefix the name. An empty query
 *  lifts nothing: a browse has no segment to ask with. */
function liftedByDot(querySegments: string[], name: string): boolean {
  return querySegments.some((q) => q.startsWith(".") && name.toLowerCase().startsWith(q));
}

/** A compiled nested `.gitignore` plus its directory's root-relative path
 *  ("" for the root's own file); entries are classified on the path made
 *  relative to the file's directory -- that re-rooting is what gives a
 *  nested file git's subtree scope: unanchored patterns match any depth
 *  inside it, slash-bearing patterns anchor to its own directory. */
type NestedLayer = {
  dirRel: string;
  /** Priced cost, charged per classified entry against MAX_IGNORE_WALK_CELLS. */
  cost: number;
  classify: (rel: string) => "ignore" | "reinclude" | null;
};

/** Read `${dir}/.gitignore` as a classifier plus its priced cost (charged
 *  against MAX_IGNORE_WALK_COST by the caller), or null: missing, unreadable,
 *  or oversized means no layer for that dir, silently (a log line per
 *  directory would be spam).
 *  O_NOFOLLOW treats a symlinked .gitignore as absent (git agrees) and
 *  O_NONBLOCK keeps a FIFO from parking the open; fstat on the fd then
 *  demands a regular file, so no swap between check and act can hang or
 *  leak the walk. */
async function nestedIgnoreLayer(dir: string): Promise<{
  classify: (rel: string) => "ignore" | "reinclude" | null;
  cost: number;
} | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await fsPromises.open(
      path.join(dir, ".gitignore"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_IGNORE_FILE_BYTES) return null;
    return compileIgnoreLayer(await handle.readFile("utf-8"), { implicitPatterns: [] });
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/** Chain verdict for a root-relative entry path: the top predicate decides
 *  first (its keep counts as "no verdict"), then every nested layer
 *  root-down, each on the entry path relative to its own dir. The LAST
 *  non-null verdict wins (deeper files outrank shallower ones, git
 *  semantics); all-null keeps. */
function chainKeeps(
  ignore: ((rel: string) => boolean) | undefined,
  layers: NestedLayer[],
  rel: string,
): boolean {
  if (!ignore) return true;
  let keep = ignore(rel);
  for (const l of layers) {
    // Re-root for the layer's dir; the root's own file classifies the rel as-is.
    const v = l.classify(l.dirRel === "" ? rel : rel.slice(l.dirRel.length + 1));
    if (v === "ignore") keep = false;
    else if (v === "reinclude") keep = true;
  }
  return keep;
}

/** Ordered-subsequence path match: every query segment is a substring of
 *  SOME path segment and the matched segment indices strictly increase
 *  ("tests"+"ind" hits tests/dom-helper/index.ts, dom-helper skipped;
 *  "ind"+"tests" hits nothing). Greedy earliest-match is exact here: an
 *  ordered subsequence either exists or the greedy scan fails to find it.
 *  Internal: the `./utils/*` surface stops here. */
function queryMatchesPath(pathSegments: string[], querySegments: string[]): boolean {
  if (querySegments.length === 0) return false;
  let i = 0;
  for (const seg of pathSegments) {
    if (seg.includes(querySegments[i]!)) {
      i++;
      if (i === querySegments.length) return true;
    }
  }
  return false;
}

/** Shared dirs-first/name order: the walk's DFS queue and the listDir wire
 *  rows hang on one comparator, so one home (exported for handlers-files). */
export function byDirsThenName(a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Visit order for one directory's dirents during a TYPED query: whatever the
 *  query names most specifically is walked first (a FILE by the last segment, a
 *  DIR by an earlier one), the rest in listing order. Same thesis as
 *  utils/file-rank.ts -- the LAST segment is the word still being typed, so it
 *  is the one most likely to name the answer -- applied to WHERE the walk spends
 *  its budget instead of to the reply.
 *  A dir is never judged by the LAST segment: that segment names a file, so a
 *  directory merely sharing its spelling carries no signal about where answers
 *  live, and promoting those would put every directory on a matching path ahead
 *  of the walk's other work. "@hot" naming a folder is answered by the ancestor
 *  row the caller synthesizes, not by this order.
 *  A BUDGET heuristic, not the reply's order: the walk still stops at
 *  maxResults and the caller ranks what survived. */
function walkOrder(querySegments: string[]): (a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }) => number {
  const last = querySegments[querySegments.length - 1] ?? "";
  const earlier = querySegments.slice(0, -1);
  const rank = (name: string, isDir: boolean): number => {
    const n = name.toLowerCase();
    if (!isDir) {
      if (last !== "" && n.startsWith(last)) return 0;
      if (last !== "" && n.includes(last)) return 1;
    } else if (earlier.length > 0) {
      if (earlier.some((s) => n.startsWith(s))) return 2;
      if (earlier.some((s) => n.includes(s))) return 3;
    }
    return 4;
  };
  return (a, b) => rank(a.name, a.isDir) - rank(b.name, b.isDir) || byDirsThenName(a, b);
}

/**
 * The roots worth walking: a root lexically under another is dropped, because
 * the outer walk already covers that subtree and walking both reports every
 * file in it twice -- once per root, with two different `path` spellings for
 * the same file (and the inner one is the wrong root to answer with: it is the
 * spelling a caller cannot resolve back through resolveSafe's root exception
 * in the deny-free case). Containment is computed on resolved roots, so
 * relative paths and ".." segments count too; the check is order-insensitive
 * for real nesting (inner-before-outer still answers with the outer path), and
 * equal roots keep the first-listed spelling so a duplicate walks once.
 */
function distinctWalkRoots(roots: string[]): string[] {
  const abs = roots.map((r) => path.resolve(r));
  return roots.filter((_, i) => {
    const nested = (outer: string, inner: string): boolean => {
      const rel = path.relative(outer, inner);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    return !abs.some((other, j) => j !== i && (other === abs[i] ? j < i : nested(other, abs[i]!)));
  });
}

/**
 * Bounded, case-insensitive walk over the Workspace's configured roots.
 * Matching is queryMatchesPath, on lowercased paths split on path.sep
 * (queries split on "/" -- on POSIX a backslash is an ordinary filename
 * char, never a segment boundary) with empty segments dropped
 * ("dom-helper/" is one segment). Files are the only results; dirs carry
 * segments but never ride back. deniedRuleFor
 * omits denied entries AND refuses descent into denied dirs; symlinked
 * dirs are never followed (they match as leaves if named). Any cap cutting
 * the walk, a deadline passing mid-walk, or an unreadable dir attests
 * truncated.
 *
 * Visit order: an empty query walks the listing's dirs-first/name order, so a
 * cap-cut reply is the HEAD of the order a full listing would have produced. A
 * typed query biases each directory's dirents by what the query names
 * (walkOrder), because a cap-cut reply is worth more as the matches the query
 * points at than as the head of a listing.
 *
 * The ignore layer (active unless respectIgnores is exactly false): a
 * matching entry/subtree is skipped unless the query lifts it
 * (liftedByQuery), and a lifted dir is descended whole -- children are no
 * longer ignore-checked. Nested `.gitignore` files join the layer via
 * chainKeeps (last non-null verdict wins). An ignore skip is deliberate
 * exclusion, like denial, never coverage loss: it never sets truncated
 * and skipped subtrees do not count toward the scanned cap. Any actual
 * skip attests `ignored`. skipHidden excludes dot entries the same free way
 * (liftedByDot lifts them), which is a request-scoped choice, not a layer.
 */
export async function searchWorkspace(opts: FileSearchOptions): Promise<FileSearchResult> {
  const { workspace, caps } = opts;
  const ignore =
    opts.respectIgnores === false ? undefined : opts.topIgnoreLayer;
  const skipHidden = opts.skipHidden === true;
  const query = typeof opts.query === "string" ? opts.query.trim() : "";
  const querySegments = query.toLowerCase().split("/").filter((s) => s !== "");
  const matchAll = querySegments.length === 0;
  if (matchAll && !opts.emptyQueryMatchesAll) {
    return { truncated: false, ignored: false, error: "search needs a non-empty query" };
  }
  const order = matchAll ? byDirsThenName : walkOrder(querySegments);

  const matches: FileSearchMatch[] = [];
  let scanned = 0;
  let truncated = false;
  let ignoredSkipped = false;
  let walkCost = 0; // one MAX_IGNORE_WALK_COST budget per call, across all roots
  // Charged-work state (MAX_IGNORE_WALK_CELLS): cells the ignore layer has
  // consumed this call, and whether the budget is spent -- after a spend the
  // rest of the walk is a bare scan (no classify, no nested reads).
  const walk = { cells: 0, spent: false };

  /** Ignore verdict for one dirent, charged FIRST: the cells this classify
   *  would cost (layer cost x slice length, summed over the live layers --
   *  the top layer rides free, same posture as the compile aggregate). The
   *  entry that would carry the walk past the budget is not classified at
   *  all: it keeps, the budget is marked spent, and ignoring stops for the
   *  rest of the call (whole-walk first-past-drop, never truncation). */
  const chargedKeeps = (layers: NestedLayer[], rel: string): boolean => {
    let cells = 0;
    for (const l of layers) cells += l.cost * (l.dirRel === "" ? rel.length : rel.length - l.dirRel.length - 1);
    if (walk.cells + cells > MAX_IGNORE_WALK_CELLS) {
      walk.spent = true;
      return true; // the past-budget entry pays nothing: kept, not classified
    }
    walk.cells += cells;
    return chainKeeps(ignore, layers, rel);
  };

  type WalkItem = { dir: string; rel: string; lifted: boolean; layers: NestedLayer[]; depth: number } | { leaf: string };

  const now = opts.now ?? Date.now;
  const expired =
    caps.deadline === undefined ? () => false : () => now() >= caps.deadline!;

  outer: for (const root of distinctWalkRoots(workspace.roots)) {
    const stack: WalkItem[] = [{ dir: root, rel: "", lifted: false, layers: [], depth: 0 }];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if ("leaf" in item) {
        const rel = path.relative(root, item.leaf);
        if (matchAll || queryMatchesPath(rel.toLowerCase().split(path.sep), querySegments)) {
          if (matches.length >= caps.maxResults) {
            truncated = true;
            break outer;
          }
          matches.push({ root, path: rel });
        }
        continue;
      }
      let dirents: import("node:fs").Dirent[];
      try {
        dirents = await fsPromises.readdir(item.dir, { withFileTypes: true });
      } catch {
        truncated = true; // root/dir vanished or unreadable: coverage loss rides the flag, the rest of the walk answers
        continue;
      }
      // Nested .gitignore layering: read this dir's own file when the ignore
      // layer is active and this is not a lifted descent (below a lifted dir
      // the WHOLE ignore layer is bypassed, nested reads included). DFS
      // visits each dir once, so the per-dir read needs no cache.
      let layers = item.layers;
      if (ignore && !item.lifted && !walk.spent) {
        const nested = await nestedIgnoreLayer(item.dir);
        // First layer that carries the walk-wide sum past MAX_IGNORE_WALK_COST
        // contributes nothing: past budget stops ignoring and its negations
        // stop reinstating (whole-layer first-past-drop, never truncation).
        if (nested && walkCost + nested.cost <= MAX_IGNORE_WALK_COST) {
          walkCost += nested.cost;
          layers = [...item.layers, { dirRel: item.rel, cost: nested.cost, classify: nested.classify }];
        }
      }
      const kept: Array<{ name: string; isDir: boolean; abs: string; rel: string }> = [];
      for (const d of dirents) {
        // First, so a deadline stops even the free hidden/ignore skips.
        if (expired()) {
          truncated = true;
          break outer;
        }
        // Hidden noise goes first and free: no scanned tally, no descent.
        if (skipHidden && d.name.startsWith(".") && !liftedByDot(querySegments, d.name)) continue;
        const abs = path.join(item.dir, d.name);
        const rel = item.rel === "" ? d.name : `${item.rel}/${d.name}`;
        if (ignore && !item.lifted && !walk.spent && !chargedKeeps(layers, rel)) {
          if (!liftedByQuery(querySegments, d.name)) {
            ignoredSkipped = true; // no scanned tally, no truncated
            continue;
          }
        }
        if (++scanned > caps.maxScanned) {
          truncated = true;
          break outer;
        }
        if (deniedRuleFor(workspace, abs) === null) {
          kept.push({ name: d.name, isDir: d.isDirectory(), abs, rel }); // links: isDir is false -- they match as leaves, never followed
        }
      }
      kept.sort(order);
      for (let i = kept.length - 1; i >= 0; i--) {
        const e = kept[i]!;
        if (e.isDir) {
          if (item.depth >= caps.maxDepth) {
            truncated = true; // a dir we refused to enter: the walk did not see everything
            continue;
          }
          stack.push({
            dir: e.abs,
            rel: e.rel,
            lifted: item.lifted || (ignore && !walk.spent ? !chargedKeeps(layers, e.rel) : false), // a lifted dir stays lifted below
            layers,
            depth: item.depth + 1,
          });
        } else {
          stack.push({ leaf: e.abs });
        }
      }
    }
  }
  return { matches, truncated, ignored: ignoredSkipped };
}
