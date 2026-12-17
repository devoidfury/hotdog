import path from "node:path";
import fsPromises from "node:fs/promises";
import type { Dirent } from "node:fs";
import { cwd } from "node:process";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { Workspace } from "@utils/workspace.ts";
import {
  defaultTopIgnoreLayer,
  searchWorkspace,
  type FileSearchCaps,
  type FileSearchMatch,
  type FileSearchResult,
} from "@utils/file-search.ts";
import { rankFiles } from "@utils/file-rank.ts";
import type { CompletionContext } from "@core/completion.ts";

function currentWord(ctx: CompletionContext): string {
  const text = ctx.line.slice(0, ctx.cursorPos);
  const lastSpace = text.lastIndexOf(" ");
  return text.slice(lastSpace + 1);
}

// Bare-path trigger: words that unambiguously look like a path ("./x", "/x",
// "dir/x") so plain prose like "test.txt" never triggers file completion.
function isBarePath(word: string): boolean {
  return word.startsWith(".") || word.startsWith("/") || word.includes("/");
}

export function matcher(ctx: CompletionContext) {
  // A LINE-INITIAL "/" is the command-name position: slash commands own it
  // (core's registerSlashCommandNameCompletion), so this provider stands down
  // rather than answering twice. A "/"-prefixed word anywhere ELSE in the line
  // is still a path and still completes (see splitWord's absolute branch).
  if (ctx.line.slice(0, ctx.cursorPos).trimStart().startsWith("/")) return false;
  const currentWordText = currentWord(ctx);
  return currentWordText.startsWith("@") || isBarePath(currentWordText);
}

/** Walk budgets for one completion request; the provider picks its own
 *  numbers (the wire's MAX_SEARCH_FILES_* do not apply here). */
const SEARCH_CAPS: FileSearchCaps = { maxResults: 200, maxScanned: 20_000, maxDepth: 8 };
/** Rows one request may show. ONE budget for files AND dirs, so emit order
 *  is load-bearing: a deep tree's ancestor dirs outcount its files. */
const PROVIDER_RESULT_CAP = 50;
/** Directory rows carried AHEAD of the files: only those whose own name is a
 *  clean prefix of the word being typed ("@hot" -> "@hotdog/"). A bare word
 *  that names a folder is a narrowing intent, and behind a file-heavy match
 *  list the dir rows never surface at all -- but files still lead the first
 *  screenful (pinned), so the block stays small. */
const NAMED_DIR_ROWS = 3;
/** Wall-clock budget for the walk, under the CompletionService's 200ms drop
 *  timer with room for its own dispatch, ranking and reply: an over-budget
 *  query returns a partial popup instead of the empty one a dropped handler
 *  leaves. The root-basename retry shares this deadline, so the pair still fits
 *  the service's budget. */
const SEARCH_BUDGET_MS = 150;

/** Split the word into query text plus the spelling the insertion must
 *  replay (a configured root's absolute prefix, "./", or "/" for a word that
 *  is absolute on its own terms). The walk answers root-relative text; this is
 *  string surgery, never path resolution. */
function splitWord(word: string, isAttachment: boolean, roots: string[]): { query: string; base: string; absolute: boolean } {
  let raw = isAttachment ? word.slice(1) : word;
  for (const root of roots) {
    if (raw === root) return { query: "", base: root + "/", absolute: false };
    if (raw.startsWith(root + "/")) {
      return { query: raw.slice(root.length + 1), base: root + "/", absolute: false };
    }
  }
  const dots = raw.match(/^(\.\/)+/);
  if (dots) return { query: raw.slice(dots[0].length), base: "./", absolute: false };
  // A word whose path part starts with "/" is ABSOLUTE, "@" word or not: it
  // is searched from the filesystem root and answered with its own spelling,
  // never re-rooted onto the workspace ("cd /ho" means /home, not hotdog/;
  // "@/ho" means "@/home/"). An "@" word WITHOUT the leading slash stays
  // workspace-relative with base "".
  if (raw.startsWith("/")) {
    return { query: raw.replace(/^\/+/, ""), base: "/", absolute: true };
  }
  return { query: raw, base: "", absolute: false };
}

/** One bounded walk. Hidden entries are excluded here rather than filtered
 *  afterwards: a match the popup would drop must not spend the walk's
 *  maxResults, and a lifted "@.hotdog" has to be reachable at all. */
async function search(query: string, workspace: Workspace, respectIgnores: boolean, deadline: number) {
  return searchWorkspace({
    workspace,
    query,
    respectIgnores,
    emptyQueryMatchesAll: true,
    skipHidden: true,
    topIgnoreLayer: respectIgnores ? await defaultTopIgnoreLayer() : undefined,
    caps: { ...SEARCH_CAPS, deadline },
  });
}

/** The ABSOLUTE word's answer, without the sweep: an absolute query is a
 *  path FROM "/", so its search is a descent, not a walk -- one readdir per
 *  segment from the root, keeping entries whose name starts with the next
 *  segment (case-insensitive; hidden entries stay excluded like the walk's).
 *  The final segment emits matching dirs (trailing "/") AND files; an empty
 *  query is the "@"-root browse and lists "/" whole. Same deadline and cap
 *  as the walk it replaces. */
async function descendAbsolute(query: string, deadline: number): Promise<FileSearchMatch[]> {
  const segs = query.split("/").filter((s) => s !== "");
  if (segs.length === 0) segs.push(""); // the bare "@/" browse: every child of "/"
  const out: FileSearchMatch[] = [];
  let dirs = ["/"];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const lower = seg.toLowerCase();
    const last = i === segs.length - 1;
    const next: string[] = [];
    for (const dir of dirs) {
      if (Date.now() > deadline || out.length >= SEARCH_CAPS.maxResults) return out;
      let entries: Dirent[];
      try {
        entries = await fsPromises.readdir(dir, { withFileTypes: true });
      } catch {
        continue; // an unreadable dir just answers nothing
      }
      for (const e of entries) {
        if (out.length >= SEARCH_CAPS.maxResults) return out;
        if (e.name.startsWith(".") && !seg.startsWith(".")) continue;
        if (!e.name.toLowerCase().startsWith(lower)) continue;
        const rel = dir === "/" ? e.name : `${dir.slice(1)}/${e.name}`;
        if (e.isDirectory()) {
          if (last) out.push({ root: "/", path: `${rel}/` });
          next.push(dir === "/" ? `/${e.name}` : `${dir}/${e.name}`);
        } else if (last) {
          out.push({ root: "/", path: rel });
        }
      }
    }
    dirs = next;
  }
  return out;
}

/**
 * Fuzzy path completion over the shared search seam (utils/file-search.ts):
 * the word is a query against root-relative path TEXT, never a path. A typed
 * query is a SEARCH: matching FILES lead in rankFiles order (a hit on the
 * file's own name outranks one that only turns up in a directory above it),
 * the ancestor DIRECTORIES of those matches (deduped, ending in "/") fill the
 * rows the files leave, and a directory the word itself names rides in front
 * of them. The empty query (the "@" posture) is a BROWSE: it keeps walk order
 * and leads with the dirs. Values replay the word's spelling: a bare "@" word
 * stays relative ("@src/x"), a slash spelling ("@/", "@/ho") walks from the
 * filesystem root and answers absolute ("@/home/x/y"); a bare-path word replays
 * "", "./", or "/" for an absolute word, which is walked from the filesystem
 * root rather than re-rooted onto the workspace.
 *
 * Hidden entries are the walk's to exclude (skipHidden): "@hotdog" never
 * suggests ".hotdog", "@.hotdog" does. An explicit @ reference in submitted
 * text attaches regardless (the input hook never consults this provider).
 */
export async function completion(ctx: CompletionContext) {
  const word = currentWord(ctx);
  const isAttachment = word.startsWith("@");
  if (!isAttachment && !isBarePath(word)) return [];

  const roots =
    (ctx.agent?.config?.workspaceRoots as string[] | undefined) ?? [cwd()];
  // null/undefined both mean "unconfigured" -- fall back to the defaults.
  const deny = ctx.agent?.config?.workspaceDeny as readonly string[] | null | undefined;

  try {
    let { base, query, absolute } = splitWord(word, isAttachment, roots);
    // An absolute word walks from the filesystem root, so its root IS "/" and
    // its values replay that spelling; the configured roots never enter it.
    const workspace = absolute
      ? new Workspace(["/"], deny ?? undefined)
      : deny != null
        ? new Workspace(roots, deny)
        : new Workspace(roots);
    const respectIgnores = ctx.respectIgnores !== false;
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    // An absolute word descends from "/" (see descendAbsolute); the walk is
    // the relative/bare-path answer and keeps its own posture. The descent
    // never touches the ignore layer; a cap cut still attests truncated.
    let res: FileSearchResult;
    if (absolute) {
      const matches = await descendAbsolute(query, deadline);
      res = { matches, truncated: matches.length >= SEARCH_CAPS.maxResults, ignored: false };
    } else {
      res = await search(query, workspace, respectIgnores, deadline);
    }
    // A configured root's own basename is not part of the root-relative paths
    // the walk answers, so "@hotdog/A" over the repo as the only root matches
    // nothing at all -- the word names a directory that IS the root. Only when
    // the literal search came up empty: answer the remainder instead of an
    // empty popup, and only for a multi-segment word (a lone "@hotdog" would
    // degenerate into the browse query). An absolute word is already answered
    // from "/", so it has no root basename to shed.
    if (res.error === undefined && (res.matches?.length ?? 0) === 0) {
      const segs = query.split("/").filter((s) => s !== "");
      if (!absolute && segs.length > 1 && workspace.roots.some((r) => path.basename(r).toLowerCase() === segs[0]!.toLowerCase())) {
        query = segs.slice(1).join("/");
        res = await search(query, workspace, respectIgnores, deadline);
      }
    }
    if (res.error !== undefined || !res.matches) return [];

    const at = isAttachment ? "@" : "";
    const typed = query !== "";
    // Ranked BEFORE the dirs are synthesized (the ancestor rows inherit the
    // files' order), and only for a SEARCH: rankFiles("") re-sorts by depth.
    const matches = typed ? rankFiles(res.matches, query) : res.matches;
    const last = typed ? (query.split("/").filter((s) => s !== "").pop() ?? "") : "";
    const files: string[] = [];
    const dirs: string[] = [];
    const named: string[] = [];
    const seen = new Set<string>();
    for (const match of matches) {
      const rel = match.path;
      const comps = rel.split("/");
      // An inserted value must resolve back to THIS match: bare ""/"./"
      // spellings resolve against roots[0] (Workspace.resolveSafe), an
      // absolute base names its own root. Anything else replays match.root's
      // prefix -- a bare value for a foreign-root match is dead, and with a
      // same-path twin it silently attaches the wrong root's file.
      const bare = base === "" || base === "./";
      const namesThisRoot = absolute || (bare ? match.root === workspace.roots[0] : base === match.root + "/");
      const prefix = at + (namesThisRoot ? base : match.root + "/");
      for (let i = 1; i < comps.length; i++) {
        const dir = prefix + comps.slice(0, i).join("/") + "/";
        if (seen.has(dir)) continue;
        seen.add(dir);
        // A directory the word itself names ("@hot" over hotdog/) is a
        // narrowing answer, not just plumbing for the files under it. The
        // name is read off the RELATIVE segments: the value carries the "@"
        // and the root prefix the word never typed.
        if (last !== "" && named.length < NAMED_DIR_ROWS && comps[i - 1]!.toLowerCase().startsWith(last)) {
          named.push(dir);
        } else {
          dirs.push(dir);
        }
      }
      const value = prefix + rel;
      if (!seen.has(value)) {
        seen.add(value);
        files.push(value);
      }
    }
    const out: { value: string }[] = [];
    for (const value of typed ? [...named, ...files, ...dirs] : [...dirs, ...files]) {
      out.push({ value });
      if (out.length >= PROVIDER_RESULT_CAP) break;
    }
    return out;
  } catch (e) {
    logger.debug(`file-attachment: completion error: ${formatError(e)}`);
    return [];
  }
}
