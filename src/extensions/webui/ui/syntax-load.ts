// The lazy-registry kick seam shared by every webui sink (file viewer,
// editor, tool blocks, chat). A sink renders PLAIN first (the registry
// contract: getTokenizer answers only what is loaded), kicks the langs its
// next paint would color, and re-renders when they land.
//
// Re-render mechanics: the viewer/editor ride the syntaxEpoch atom added to
// the app's render subscriptions -- a landing flips the tokenizer identity
// and the fileRuns/runCache identity rule (files/view.tsx) misses, so the
// lines re-scan and the row vnodes rebuild. Class-only change: the DOM
// grows tok- spans inside the same text, no layout jump. Sinks with their
// own mount (a tool block, one chat row) pass a direct callback instead.
//
// Refetch doctrine: kickLangs consults getTokenizer before ensureTokenizer,
// and ensureTokenizer dedupes in-flight per lang and caches failures
// permanently -- a lang costs at most one HTTP chunk per page, and a
// settled lang costs zero.
//
// Test seam: reg is a plain-DI registry trio (never module mocking). Every
// sink calls without it, so production always reads the base registry
// module; a test hands in a fresh @utils/syntax/index.ts instance (the
// ?query import idiom, md-fences.test.ts) to drive the plain-then-landed
// tail in-process -- the base registry is fully loaded under the test
// preload and can never answer unloaded.

import { reactiveState } from "@utils/reactive-state.ts";
import { ensureTokenizer, getTokenizer, resolveSyntaxLang, type SyntaxTokenizer } from "@utils/syntax/index.ts";

/** Bumped whenever a lang lands; subscribed into the app's render effect
 * (app.tsx) so the whole projection re-renders on an identity flip. */
export const syntaxEpoch = reactiveState(0);

/** The three registry reads a kick performs; the real value is the
 * @utils/syntax module itself (see the test seam above). */
interface KickRegistry {
  resolveSyntaxLang(word: string): string | undefined;
  getTokenizer(lang: string): SyntaxTokenizer | undefined;
  ensureTokenizer(lang: string): Promise<SyntaxTokenizer | undefined>;
}

const baseRegistry = { resolveSyntaxLang, getTokenizer, ensureTokenizer };

/** Kick the registry loads for fence words / guessed lang names (raw words
 * are resolved through resolveSyntaxLang; unresolvable names are dropped --
 * plain forever, nothing to fetch). When any kicked lang actually loads,
 * onLanded fires ONCE (all pending share one Promise.all); if everything
 * asked for is already loaded (or nothing resolves), it never fires. */
export function kickLangs(
  words: Iterable<string | undefined>,
  onLanded: () => void,
  reg: KickRegistry = baseRegistry,
): void {
  const pending: Promise<unknown>[] = [];
  for (const word of words) {
    if (word === undefined) continue;
    const lang = reg.resolveSyntaxLang(word) ?? reg.resolveSyntaxLang(word.toLowerCase());
    if (lang === undefined || reg.getTokenizer(lang) !== undefined) continue;
    pending.push(reg.ensureTokenizer(lang));
  }
  if (pending.length === 0) return;
  void Promise.all(pending).then((toks) => {
    if (toks.some((t) => t !== undefined)) onLanded();
  });
}

/** The viewer-side kick: bump the epoch when any of these langs lands, so
 * the app re-renders and the identity-keyed caches re-scan. */
export function kickLangsRerender(words: Iterable<string | undefined>, reg: KickRegistry = baseRegistry): void {
  kickLangs(words, () => syntaxEpoch(syntaxEpoch() + 1), reg);
}
