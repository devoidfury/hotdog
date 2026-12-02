// Registry-backed fence highlighter for the markdown surfaces (chat bodies,
// tool prose). Fences render PLAIN until a lang's chunk lands: this module
// only ever colors with a LOADED tokenizer (getTokenizer), never waits.
// The sink owns the lazy half -- collect the doc's fence langs
// (mdFenceLangs), ensureTokenizer them (kickLangs in ../syntax-load.ts),
// re-render the block when they land; the tok- classes are the same ones
// tool code blocks and attachments already style.

import { getTokenizer, resolveSyntaxLang } from "@utils/syntax/index.ts";
import type { MdBlock, MdDocument, MdFenceHtml } from "@utils/md-parser.ts";
import { sanitize } from "../utils.ts";

/** The canonical registry lang a fence info word resolves to, undefined =
 * plain. The first word of the info string, lowercased (md-parser keeps it
 * raw; markdown.ts lowercases the same way before resolving). */
export function mdFenceLang(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const word = language.trim().split(/\s+/)[0]?.toLowerCase();
  return word !== undefined && word !== "" ? resolveSyntaxLang(word) : undefined;
}

/** The registry langs every code block in the tree resolves to (fence info
 * through mdFenceLang; blockquotes included). Duplicates collapsed -- the
 * ensure seam dedupes anyway, the set just keeps kickLangs cheap. */
export function mdFenceLangs(tree: MdDocument): string[] {
  const found = new Set<string>();
  const walk = (blocks: MdBlock[]): void => {
    for (const block of blocks) {
      if (block.type === "code_block") {
        const lang = mdFenceLang(block.language);
        if (lang !== undefined) found.add(lang);
      } else if (block.type === "blockquote") walk(block.children);
    }
  };
  walk(tree.children);
  return [...found];
}

/**
 * md-parser fence highlighter: tok-<type> spans through the shared
 * sanitizer when the registry has a LOADED scanner for the info word, null
 * (plain escape) for everything else -- unknown word, no word, and the
 * not-yet-landed chunk. A throwing scanner degrades to plain for its
 * block (the file viewer's tokenizeLine posture), never a broken render.
 */
export const registryFenceHtml: MdFenceHtml = (content, language) => {
  const lang = mdFenceLang(language);
  if (lang === undefined) return null;
  const tokenizer = getTokenizer(lang);
  if (tokenizer === undefined) return null;
  let runs;
  try {
    runs = tokenizer(content);
  } catch {
    return null;
  }
  // Coalesce adjacent same-class runs (the tool-block codeRuns rule): one
  // span per class change, plain text unspanned. Runs are split at class
  // boundaries before sanitizing, so an escape never spans two classes.
  const out: string[] = [];
  const emit = (cls: string | null, text: string): void => {
    if (text === "") return;
    out.push(cls === null ? sanitize(text) : `<span class="tok-${cls}">${sanitize(text)}</span>`);
  };
  let curCls: string | null = null;
  let curText = "";
  for (const run of runs) {
    const cls = run.type === "default" ? null : run.type;
    if (curText !== "" && cls !== curCls) {
      emit(curCls, curText);
      curText = "";
    }
    curCls = cls;
    curText += run.text;
  }
  emit(curCls, curText);
  return out.join("");
};
