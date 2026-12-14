import type { SyntaxDef, SyntaxRun } from "./index.ts";
import { tokenizeCssWith } from "./css.ts";

/**
 * SCSS tokenizer: the css scan (css.ts) in sass mode.
 *
 * Adds `$sass-vars` as variables (also inside paren groups) and swallows
 * `#{…}` interpolation holes whole in selectors, the statement peek and
 * value material. An unterminated hole runs to the end.
 */
export function tokenizeScss(text: string): SyntaxRun[] {
  return tokenizeCssWith(text, true);
}

/** Registry entry. */
export const SCSS_SYNTAX: SyntaxDef = {
  lang: "scss",
  tokenize: tokenizeScss,
  extensions: ["scss"],
};
