// Measures a string in six units. The length units matter: they diverge for
// emoji (surrogate pairs), CJK, and combining sequences. Words and lines have
// their own definitions (see countWords / countLines) because "how many" is
// ambiguous without them.
// Models are unreliable at counting characters, give them the option for deterministic measurements removing unit ambiguity.

import {
  toolDef,
  param,
  ToolResult,
  parseToolInput,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { HOOKS } from "@core/hooks.ts";
import type { CoreContext, ExtensionInstance, ToolContext } from "@core/extensions/types.ts";

export interface StringLengthResult {
  /** JS `.length` — UTF-16 code units (emoji count as 2). */
  utf16: number;
  /** Unicode code points (what most people mean by "characters"). */
  codepoints: number;
  /** UTF-8 encoded byte length. */
  bytes: number;
  /** Visually distinct characters (emoji ZWJ sequences count as 1). */
  graphemes: number;
  /** Maximal runs of non-whitespace; Unicode whitespace separates, punctuation-only tokens count. */
  words: number;
  /** LF-terminated lines: a trailing newline adds none; "" is 0. */
  lines: number;
}

const encoder = new TextEncoder();

let segmenter: Intl.Segmenter | null | undefined;
function getSegmenter(): Intl.Segmenter | null {
  if (segmenter === undefined) {
    const Ctor = Intl.Segmenter;
    segmenter = typeof Ctor === "function" ? new Ctor(undefined, { granularity: "grapheme" }) : null;
  }
  return segmenter;
}

export function measureString(s: string): StringLengthResult {
  const codepoints = [...s].length;
  let graphemes = codepoints;
  const seg = getSegmenter();
  if (seg) {
    graphemes = 0;
    for (const _ of seg.segment(s)) graphemes++;
  }
  return {
    utf16: s.length,
    codepoints,
    bytes: encoder.encode(s).length,
    graphemes,
    words: countWords(s),
    lines: countLines(s),
  };
}

/** Words are maximal runs of non-whitespace (\S+). JS \s covers Unicode
 *  whitespace (NBSP, ideographic space, ...), so any space-like character
 *  separates. Punctuation-only tokens like "..." count as words: filtering
 *  them would need an arbitrary line drawn around "punctuation", and wc -w
 *  counts them too. */
function countWords(s: string): number {
  return s.match(/\S+/g)?.length ?? 0;
}

/** Lines are LF-terminated: the count of "\n" plus one when content follows
 *  the last newline. split("\n").length overcounts "a\nb\n" as 3 (the trailing
 *  empty segment is not a line); a bare wc -l undercounts "a\nb" as 1 (the
 *  unterminated final line is a line by any reading). "" is 0 lines, "\n"
 *  alone is 1. CR is not a terminator: "a\rb" is one line. */
function countLines(s: string): number {
  if (s === "") return 0;
  return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

export class StringLengthTool {
  static readonly TOOL_NAME = "string_length";
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, tags: ["utility"] };

  toToolDef() {
    return toolDef(
      StringLengthTool.TOOL_NAME,
      "Use to measure a string, returns six units: utf16, codepoints, bytes (UTF-8), graphemes, words (runs of non-whitespace), and lines (LF-terminated; a trailing newline adds none) -- the length units differ for emoji, CJK, and combining marks. Prefer this over counting in your head.",
      {
        properties: { string: param("string", "The string to measure.") },
        required: ["string"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, _ctx?: ToolContext): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err("Error parsing string_length arguments");
    }
    const s = args.string;
    if (typeof s !== "string") {
      return ToolResult.err("'string' is required and must be a string");
    }

    const result = measureString(s);
    return ToolResult.ok(JSON.stringify(result)).withEntries({
      utf16: String(result.utf16),
      codepoints: String(result.codepoints),
      bytes: String(result.bytes),
      graphemes: String(result.graphemes),
      words: String(result.words),
      lines: String(result.lines),
    });
  }
}

// ── Extension Entry Point ───────────────────────────────────────────────────

export function create(_core: CoreContext): ExtensionInstance {
  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        const tool = new StringLengthTool();
        registry.register(StringLengthTool.TOOL_NAME, tool);
      },
    },
  };
}
