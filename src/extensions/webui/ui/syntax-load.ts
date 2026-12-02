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

import { reactiveState } from "@utils/reactive-state.ts";
import { ensureTokenizer, getTokenizer, resolveSyntaxLang } from "@utils/syntax/index.ts";

/** Bumped whenever a lang lands; subscribed into the app's render effect
 * (app.tsx) so the whole projection re-renders on an identity flip. */
export const syntaxEpoch = reactiveState(0);

/** Kick the registry loads for fence words / guessed lang names (raw words
 * are resolved through resolveSyntaxLang; unresolvable names are dropped --
 * plain forever, nothing to fetch). When any kicked lang actually loads,
 * onLanded fires ONCE (all pending share one Promise.all); if everything
 * asked for is already loaded (or nothing resolves), it never fires. */
export function kickLangs(words: Iterable<string | undefined>, onLanded: () => void): void {
  const pending: Promise<unknown>[] = [];
  for (const word of words) {
    if (word === undefined) continue;
    const lang = resolveSyntaxLang(word) ?? resolveSyntaxLang(word.toLowerCase());
    if (lang === undefined || getTokenizer(lang) !== undefined) continue;
    pending.push(ensureTokenizer(lang));
  }
  if (pending.length === 0) return;
  void Promise.all(pending).then((toks) => {
    if (toks.some((t) => t !== undefined)) onLanded();
  });
}

/** The viewer-side kick: bump the epoch when any of these langs lands, so
 * the app re-renders and the identity-keyed caches re-scan. */
export function kickLangsRerender(words: Iterable<string | undefined>): void {
  kickLangs(words, () => syntaxEpoch(syntaxEpoch() + 1));
}
