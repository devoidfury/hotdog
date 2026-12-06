import { cwd } from "node:process";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { Workspace } from "@utils/workspace.ts";
import {
  defaultTopIgnoreLayer,
  searchWorkspace,
  type FileSearchCaps,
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
  const currentWordText = currentWord(ctx);
  return currentWordText.startsWith("@") || isBarePath(currentWordText);
}

/** Walk budgets for one completion request; the provider picks its own
 *  numbers (the wire's MAX_SEARCH_FILES_* do not apply here). */
const SEARCH_CAPS: FileSearchCaps = { maxResults: 200, maxScanned: 20_000, maxDepth: 8 };
/** Rows one request may show. ONE budget for files AND dirs, so emit order
 *  is load-bearing: a deep tree's ancestor dirs outcount its files. */
const PROVIDER_RESULT_CAP = 50;

/** Split the word into query text plus the spelling the insertion must
 *  replay (a configured root's absolute prefix, or "./"). The walk answers
 *  root-relative text; this is string surgery, never path resolution. */
function splitWord(word: string, isAttachment: boolean, roots: string[]): { query: string; base: string } {
  let raw = isAttachment ? word.slice(1) : word;
  for (const root of roots) {
    if (raw === root) return { query: "", base: root + "/" };
    if (raw.startsWith(root + "/")) {
      return { query: raw.slice(root.length + 1), base: root + "/" };
    }
  }
  const dots = raw.match(/^(\.\/)+/);
  if (dots) return { query: raw.slice(dots[0].length), base: "./" };
  return { query: raw.replace(/^\/+/, ""), base: "" };
}

/**
 * Fuzzy path completion over the shared search seam (utils/file-search.ts):
 * the word is a query against root-relative path TEXT, never a path. A typed
 * query is a SEARCH: matching FILES lead in rankFiles order (a hit on the
 * file's own name outranks one that only turns up in a directory above it),
 * and the ancestor DIRECTORIES of those matches (deduped, ending in "/") fill
 * the rows the files leave. The empty query (the "@" posture) is a BROWSE: it
 * keeps walk order and leads with the dirs. Values replay the word's spelling
 * ("@", an absolute root prefix, or "./").
 *
 * Entries with a dot-prefixed segment are never suggested; an explicit @
 * reference in submitted text attaches regardless (the input hook never
 * consults this provider).
 */
export async function completion(ctx: CompletionContext) {
  const word = currentWord(ctx);
  const isAttachment = word.startsWith("@");
  if (!isAttachment && !isBarePath(word)) return [];

  const roots =
    (ctx.agent?.config?.workspaceRoots as string[] | undefined) ?? [cwd()];
  // null/undefined both mean "unconfigured" -- fall back to the defaults.
  const deny = ctx.agent?.config?.workspaceDeny as readonly string[] | null | undefined;
  const workspace = deny != null ? new Workspace(roots, deny) : new Workspace(roots);

  try {
    const { query, base } = splitWord(word, isAttachment, workspace.roots);
    const respectIgnores = ctx.respectIgnores !== false;
    const res = await searchWorkspace({
      workspace,
      query,
      respectIgnores,
      emptyQueryMatchesAll: true,
      topIgnoreLayer: respectIgnores ? await defaultTopIgnoreLayer() : undefined,
      caps: SEARCH_CAPS,
    });
    if (res.error !== undefined || !res.matches) return [];

    const at = isAttachment ? "@" : "";
    // Ranked BEFORE the dirs are synthesized (the ancestor rows inherit the
    // files' order), and only for a SEARCH: rankFiles("") re-sorts by depth.
    const matches = query === "" ? res.matches : rankFiles(res.matches, query);
    const files: string[] = [];
    const dirs: string[] = [];
    const seen = new Set<string>();
    for (const match of matches) {
      const rel = match.path;
      const comps = rel.split("/");
      if (comps.some((c) => c.startsWith("."))) continue;
      // An inserted value must resolve back to THIS match: bare ""/"./"
      // spellings resolve against roots[0] (Workspace.resolveSafe), an
      // absolute base names its own root. Anything else replays match.root's
      // prefix -- a bare value for a foreign-root match is dead, and with a
      // same-path twin it silently attaches the wrong root's file.
      const bare = base === "" || base === "./";
      const namesThisRoot = bare ? match.root === workspace.roots[0] : base === match.root + "/";
      const prefix = at + (namesThisRoot ? base : match.root + "/");
      for (let i = 1; i < comps.length; i++) {
        const dir = prefix + comps.slice(0, i).join("/") + "/";
        if (!seen.has(dir)) {
          seen.add(dir);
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
    for (const value of query === "" ? [...dirs, ...files] : [...files, ...dirs]) {
      out.push({ value });
      if (out.length >= PROVIDER_RESULT_CAP) break;
    }
    return out;
  } catch (e) {
    logger.debug(`file-attachment: completion error: ${formatError(e)}`);
    return [];
  }
}
