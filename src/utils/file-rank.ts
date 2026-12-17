// Relevance order over a workspace file search's matches: ONE rule, two
// surfaces -- the webui's Ctrl+K palette (browser bundle) and the @-completion
// provider (server, shared with the interactive CLI) -- so the two can never
// drift into two ideas of "best match".
//
// This leaf imports NOTHING, deliberately: server.ts hands ui/index.html to
// Bun's browser bundler, and that bundle carries no node builtins. Importing
// ./file-search.ts here -- or anything reaching @core/config/defaults.ts --
// fails the client build on node:os/node:url. Pure text over `path`; keep it.

/** Ordered-subsequence check: every needle is a substring of SOME haystack
 *  segment with increasing indices. Greedy earliest-match is exact here. */
function subsequenceMatch(haystack: string[], needles: string[]): boolean {
  if (needles.length === 0) return true;
  let i = 0;
  for (const seg of haystack) {
    if (seg.includes(needles[i]!)) {
      i++;
      if (i === needles.length) return true;
    }
  }
  return false;
}

/**
 * Relevance order over search matches, best first. Accepts anything with a
 * `path` (server FileSearchMatch, wire SearchFileMatchWire) and returns the
 * same elements re-ordered.
 *
 * The LAST query segment is the one still being typed, so it is the segment
 * most likely to name the file itself; a query that only turns up in an
 * ancestor directory is a weaker claim on it. Hence the tiers:
 *
 * TIER 0: the basename starts with the last segment AND the leading segments
 *   subsequence-match the dirs above it -- the whole query is spent on this
 *   file's own name and its place in the tree.
 * TIER 1: the basename starts with the last segment but the dirs above it do
 *   not confirm the earlier segments. Still a CLEAN PREFIX on the segment
 *   being typed, so it outranks every hit that only matches somewhere inside
 *   its name or somewhere in its path.
 * TIER 2: some query segment appears in the BASENAME.
 * TIER 3: only the path carries a query segment.
 * TIER 4: nothing matched -- a caller that pre-filtered never sees these; they
 *   sort last rather than being dropped.
 * Ties: shallower first, then path order, so the result is a total order and
 * the walk's DFS grouping survives only as a tiebreak.
 *
 * An EMPTY term scores every row tier 0, so the list comes back sorted by
 * depth then path -- NOT the walk order a BROWSE posture wants ("@" listing
 * the tree). Rank a SEARCH; leave a listing alone.
 */
export function rankFiles<T extends { path: string }>(matches: T[], term: string): T[] {
  const q = term.trim().toLowerCase().split("/").filter((s) => s !== "");
  const last = q[q.length - 1] ?? "";
  const score = (m: T): number => {
    const segs = m.path.toLowerCase().split(/[/\\]/);
    const base = segs[segs.length - 1] ?? "";
    if (base.startsWith(last) && subsequenceMatch(segs.slice(0, -1), q.slice(0, -1))) return 0;
    if (base.startsWith(last)) return 1;
    if (q.some((s) => base.includes(s))) return 2;
    return subsequenceMatch(segs, q) ? 3 : 4;
  };
  const depth = (m: T): number => m.path.split(/[/\\]/).length;
  return [...matches].sort(
    (a, b) =>
      score(a) - score(b) ||
      depth(a) - depth(b) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}
