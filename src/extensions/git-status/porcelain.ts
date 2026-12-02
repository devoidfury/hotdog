// porcelain v2 (-z) parser + the XY fold.
//
// Parsing contract: split the raw output on NUL; the first byte of a record
// dispatches its type (`1 | u | ? | ! | #`); field counts are fixed and the
// path is everything after the LAST field boundary (paths may contain
// spaces); unknown `#` headers are ignored (forward compat); record order is
// undefined, so nothing here assumes it. `-z` means raw bytes with no
// core.quotePath quoting -- the only correct choice for names containing
// newline/quote/backslash.
//
// The shipped spawn is `--untracked-files=all --no-renames` (no --branch),
// and the parser matches that truth: type 2 (renames) is never produced, so
// a staged rename arrives as a delete of the old path plus an add of the
// new; untracked files list individually, so directory entries never appear
// and directory badges are derived client-side; with no branch header there
// is nothing branch-shaped to read (all `#` records just ride the ignore
// rule). Unconflicted letters fold to the combined worktree-vs-HEAD state;
// an unstaged change wins the tone.
//
// The fold is server-owned: the wire carries only the glyph + tone enum,
// never XY letters.

import type { WorkspaceStatusEntryWire, WorkspaceStatusTone } from "@extensions/websocket/protocol.ts";

/** Wire entry: p = repo-root-relative POSIX path, g = glyph,
 *  t = tone, h = HEAD-blob oid present ONLY when a gutter can exist. */
export type StatusEntry = WorkspaceStatusEntryWire;
export type Tone = WorkspaceStatusTone;

export interface PorcelainStatus {
  entries: StatusEntry[];
  truncated: boolean;
}

const ZERO_OID = "0".repeat(40);

// The canonical seven unmerged codes.
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Fold one unconflicted XY pair to glyph + tone. The worktree side (Y)
 *  wins the letter and the tone when it moved. R/C letters never appear:
 *  the spawn runs --no-renames (a staged rename is delete + add), and any
 *  other future letter rides the generic modified fallback. */
export function foldXy(xy: string): { g: string; t: Tone } | null {
  if (xy === "..") return null;
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  if (y === "D") return { g: "D", t: "deleted" };
  if (x === "D") return { g: "D", t: "deleted" };
  if (y === "M" || y === "A" || y === "T") {
    // T rides the modified tone on either side (a type change is not an add).
    return { g: y, t: y === "A" ? "added" : "modified" };
  }
  if (x === "M") return { g: "M", t: "staged" };
  if (x === "A") return { g: "A", t: "added" };
  // T (type change) rides the modified tone.
  if (x === "T") return { g: "T", t: "modified" };
  return { g: y !== "." ? y : x, t: "modified" };
}

/** `N...` means not a submodule; `S<c><m><u>` claims the whole record:
 *  the S glyph + submodule tone, XY noise ignored. */
function isSubmodule(sub: string): boolean {
  return sub.startsWith("S");
}

/** Fixed-field record reader: everything after the Nth space boundary is the
 *  path (v2 guarantees the fixed fields contain no spaces). */
function pathAfter(rec: string, boundaries: number): { head: string[]; path: string } {
  let from = 0;
  for (let i = 0; i < boundaries; i++) {
    from = rec.indexOf(" ", from);
    if (from < 0) return { head: rec.split(" "), path: "" };
    from++;
  }
  const head = rec.slice(0, from - 1).split(" ");
  return { head, path: rec.slice(from) };
}

/**
 * Parse `git status --porcelain=v2 -z --untracked-files=all --no-renames`
 * output. `cap` bounds the data records kept (the huge-repo stop); on
 * overflow the first `cap` entries survive and truncated flips true.
 */
export function parsePorcelainV2(out: string, cap: number): PorcelainStatus {
  const segs = out.split("\u0000");
  const status: PorcelainStatus = { entries: [], truncated: false };
  for (const rec of segs) {
    if (!rec) continue; // trailing empty segment after the final NUL
    const kind = rec[0];
    if (kind === "#") continue; // headers (branch or otherwise): ignored
    if (status.entries.length >= cap) {
      status.truncated = true;
      continue; // keep scanning: # headers may trail the data (order undefined)
    }
    if (kind === "?") {
      // -uall: every untracked FILE is its own record; directories never
      // appear as entries (the client derives dir badges from descendants).
      status.entries.push({ p: rec.slice(2), g: "U", t: "untracked" });
      continue;
    }
    if (kind === "!") continue; // ignored entries: never requested (no --ignored)
    if (kind === "1") {
      const { head, path } = pathAfter(rec, 8); // 1 XY sub mH mI mW hH hI path
      if (!path) continue;
      status.entries.push(
        trackedEntry(head[1] ?? "..", head[2] ?? "N...", head[6] ?? ZERO_OID, path),
      );
    } else if (kind === "u") {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path -- no <hH> field, so conflicts
      // carry no gutter base by construction.
      const { path } = pathAfter(rec, 10);
      if (!path) continue;
      status.entries.push({ p: path, g: "!", t: "conflict" });
    }
    // unknown record kinds (incl. a type-2 rename, which --no-renames says
    // cannot appear): ignored, like unknown # headers
  }
  return status;
}

function trackedEntry(xy: string, sub: string, hH: string, path: string): StatusEntry {
  if (isSubmodule(sub)) return { p: path, g: "S", t: "submodule" };
  if (CONFLICT_CODES.has(xy)) return { p: path, g: "!", t: "conflict" };
  const fold = foldXy(xy) ?? { g: "M", t: "modified" as Tone };
  // h rides only when the file exists in HEAD (zero oid = no base, no gutter).
  const h = hH !== ZERO_OID ? hH : undefined;
  return { p: path, g: fold.g, t: fold.t, ...(h ? { h } : {}) };
}
