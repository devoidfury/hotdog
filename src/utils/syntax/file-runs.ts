/**
 * The FILE-BODY seam: one answer for every sink that highlights bytes a tool
 * read back (the terminal's result box, the webui tool block), so the two can
 * never disagree about what a `.md` or a `.py` read looks like.
 *
 * The lang comes from the registry's basename table (`guessLangForBase` --
 * metadata only, so it answers before any chunk loads); the runs come from
 * whichever scanner owns that lang:
 *
 *  - every manifest lang rides its line-scoped stateless tokenizer;
 *  - markdown is the one lang the registry deliberately leaves scannerless
 *    (its scanner carries fence/frontmatter state and lives in markdown.ts --
 *    see index.ts's header and the manifest drift pin), so it drives
 *    `tokenizeMarkdownDoc` across the whole body and that state stays honest.
 *
 * A throwing scanner degrades its own line to one plain run (the file
 * viewer's `tokenizeLine` posture): display candy never breaks a render.
 *
 * `undefined` means "no scanner to drive" and the sink renders plain text.
 * On the client that is also the NOT-YET-LOADED posture, which is what
 * `fileLangsToLoad` is for: it names exactly the langs a lazy sink must
 * `ensureTokenizer` before this body can color.
 *
 * Node entry points import `./all.ts` (eager registration), so their
 * `getTokenizer` answers are already complete; this module never does.
 */

import { getTokenizer, type SyntaxRun } from "./index.ts";
import { collectMdLangs, hasFrontmatter, tokenizeMarkdownDoc } from "./markdown.ts";

/** The lang markdown's doc scanner owns -- the one registry lang whose
 *  scanner is not a registry tokenizer. Named once, here. */
const MARKDOWN = "markdown";

/** Does this lang have a scanner a file sink can DRIVE (the registry's, or
 *  markdown's doc scanner)? A sink asks before offering the lang, so a
 *  guess-only name never advertises a plain render. */
export function hasFileScanner(lang: string): boolean {
  return lang === MARKDOWN || getTokenizer(lang) !== undefined;
}

/** One file body as per-line token runs (lines without terminators, in
 *  order); undefined means plain -- no lang, or a lang with no scanner. */
export function fileRuns(text: string, lang: string | undefined): SyntaxRun[][] | undefined {
  if (lang === undefined) return undefined;
  const lines = text.split("\n");
  if (lang === MARKDOWN) return tokenizeMarkdownDoc(lines, hasFrontmatter(lines));
  const tokenizer = getTokenizer(lang);
  if (tokenizer === undefined) return undefined;
  return lines.map((line) => {
    try {
      return tokenizer(line);
    } catch {
      return [{ type: "default", text: line }];
    }
  });
}

/** The langs a LAZY sink must load before this body colors: markdown pulls
 *  the fence langs its own scanner will route through (plus the frontmatter
 *  yaml), every other lang just itself. Markdown itself never appears -- its
 *  scanner is already in hand. */
export function fileLangsToLoad(text: string, lang: string | undefined): string[] {
  if (lang === undefined) return [];
  if (lang !== MARKDOWN) return [lang];
  const lines = text.split("\n");
  return collectMdLangs(lines, hasFrontmatter(lines));
}