/// <reference lib="dom" />
// The render side of the chat message list: the markdown row-paint engine
// (streaming feed -> DOM updates, the lazy fence repaint), the ?debug=1
// instrumentation tap, and the cold-log entry helpers. Chat protocol state
// -- the wire-frame handlers, the streaming accumulators, the scroll/follow
// state -- stays in message-list.ts. Nothing here holds manager state: the
// container helpers take the container as a parameter.

import {
  type FeedResult,
  type MdDocument,
} from "@utils/md-parser.ts";
import { toolContentText } from "@utils/tool-content.ts";
import { renderSessionLinkedMd } from "./session-links.ts";
import { mdFenceLangs } from "./md-fences.ts";
import { mdTailFor } from "./md-tail.tsx";
import { kickLangs } from "../syntax-load.ts";
import type { ToolDisplayWire } from "./tool-block.tsx";
import type { UiImage } from "./message-list.ts";

export const DEBUG = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("debug");
let _debugSeq = 0;

export function dbg(label: string, data: Record<string, unknown>): void {
  if (!DEBUG) return;
  console.log(`[streaming #${_debugSeq++}] ${label}`, data);
}

function dbgTree(label: string, tree: MdDocument): void {
  if (!DEBUG) return;
  const summary = tree.children.map((b, i) => {
    if (b.type === "code_block") {
      const cb = b as { type: "code_block"; content: string };
      return `[${i}] ${b.type}(${cb.content.slice(0, 30).replace(/\n/g, "\\n")})`;
    }
    if (b.type === "paragraph") {
      const p = b as { type: "paragraph"; children: { type: string; content?: string }[] };
      const text = p.children
        .filter((c) => c.type === "text")
        .map((c) => (c as { content: string }).content)
        .join(" ")
        .slice(0, 40);
      return `[${i}] ${b.type}(${text})`;
    }
    return `[${i}] ${b.type}`;
  }).join(" | ");
  console.log(`[streaming #${_debugSeq++}] ${label}  blocks=${tree.children.length}  ${summary}`);
}

// Log entry as returned by the server's logViewed message.
// `content` may be raw content parts (harness messages); flatten via wrapperContentText().
export interface LogEntry {
  source: string;
  /** Owning session, present on durable rows and used to reject foreign markers. */
  session_id?: string;
  /** Entry timestamp (ISO). Legacy entries may lack it -- then no footer. */
  ts?: string;
  content: string | Array<Record<string, unknown>>;
  /** Full-log position when a page is non-contiguous (leading spawn marker). */
  entryIndex?: number;
  images?: UiImage[];
  reasoning_content?: string | null;
  /** llm records store the provider wire object ({function:{name,
   *  arguments}} with arguments as a JSON string); the older flattened
   *  {name, args} shape stays accepted. */
  tool_calls?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
    arguments?: string;
    function?: { name?: string; arguments?: string };
    /** Registry-resolved display parts the server annotated onto the raw
     *  entry (additive per-call field; cold logs then render exactly like
     *  live frames -- same specs, same posture code path). */
    display?: ToolDisplayWire[];
    /** Registry-resolved title-bar fold for tools declaring headerKeys
     *  (additive; "" is explicit -- it suppresses the client heuristic). */
    argsSummary?: string;
  }> | null;
  tool_call_id?: string | null;
  /** Provenance of the message content (durable logs write it on input/
   *  prompt entries): "model" for cron fires, "harness" for code-generated
   *  notices, "user" for human input. The cold render path drops "user"
   *  exactly like the live wire seam; anything else rides as attribution. */
  origin?: string;
  /** session_marker records (spawn-origin banner): kind, task name, fire
   *  slot ms, and the preformatted stamp. Absent on every other entry. */
  origin_kind?: string;
  task?: string;
  slot_ms?: number;
  slot?: string;
  /** token_usage records (ctx segment source for the cold-log footer): the
   *  server forwards raw entries, so the same ctxByIndex derivation the
   *  websocket replay runs can run here too. Absent on non-usage entries. */
  totalTokens?: number;
  contextWindow?: number;
  cachedTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  durationMs?: number;
}

// ── Lazy fence repaint (shared with the registry's lazy client posture) ────
// A rendered markdown div remembers the tree it shows; when a fence lang
// that rendered plain later lands (chunk fetch through ensureTokenizer),
// the div re-renders ONCE from its newest tree -- plain first, colored
// after, with byte-identical text (spans only, no layout jump). For
// streaming divs the re-render re-stamps data-block-index exactly as
// updateMdDom does, so the streaming diff keeps addressing rows after the
// repaint. A settled lang costs nothing: kickLangs checks the registry
// before any fetch, and a landing shares one re-render across every fence
// of the block.
export const mdTrees = new WeakMap<HTMLElement, MdDocument>();

function rerenderMdTree(div: HTMLElement): void {
  const tree = mdTrees.get(div);
  if (tree === undefined) return;
  div.innerHTML = renderSessionLinkedMd(tree);
  Array.from(div.children).forEach((el, i) => {
    (el as HTMLElement).dataset.blockIndex = String(i);
  });
  // The wipe took the streaming tail's wrapper with it: mark every block
  // engine-owned and tear down the mount the wipe stranded (its nodes died
  // with the innerHTML; the Mounted did not).
  mdTailFor(div).resetFullPaint(div, tree);
}

export function kickFences(tree: MdDocument, div: HTMLElement): void {
  mdTrees.set(div, tree);
  kickLangs(mdFenceLangs(tree), () => rerenderMdTree(div));
}

/**
 * Incrementally update a content div's DOM from a streaming feed result.
 * The per-host MdTail (md-tail.tsx) does the work: stable-prefix blocks
 * stay engine-owned (stamped, before the tail anchor), the unstable suffix
 * rides a keyed JSX mount -- a growing paragraph costs roughly one text
 * patch per frame instead of a wrapper-div innerHTML rebuild per block --
 * and regions JSX cannot mirror byte-exactly (tables, fences a loaded
 * tokenizer colors, file: link routing) fall back to the engine route.
 * finalizeAssistant canonicalizes through flushToEngine, so committed rows
 * wear the engine's stamped bytes exactly as before.
 *
 * @param blockCountRef — Vestigial mirror of tree.children.length for the
 *   dbg lines; real ownership state lives in MdTail.liveCount.
 */
export function updateMdDom(
  contentDiv: HTMLDivElement,
  result: FeedResult,
  blockCountRef: { count: number },
): void {
  const { tree, stableFrom } = result;
  const totalBlocks = tree.children.length;
  const tail = mdTailFor(contentDiv);
  if (DEBUG) dbg("updateMdDom", {
    stableFrom,
    prevLiveCount: tail.liveCount,
    totalBlocks,
  });
  dbgTree("updateMdDom tree", tree);

  tail.apply(contentDiv, result);
  blockCountRef.count = totalBlocks;

  // Lazy fences: remember the newest tree for this div and kick any fence
  // lang that just rendered plain; a landing repaints the whole div from
  // it (rerenderMdTree re-stamps and hands the tail its new ownership).
  kickFences(tree, contentDiv);
}

/** Best-effort tool name from a tool_result entry: stored part, then JSON "name", then "tool: ..." prefix. */
export function extractToolNameFromEntry(entry: LogEntry | string): string {
  if (typeof entry !== "string" && Array.isArray(entry.content)) {
    for (const part of entry.content) {
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "tool-result") {
        const tool = (part as Record<string, unknown>).tool;
        if (typeof tool === "string" && tool) return tool;
      }
    }
  }
  const content = typeof entry === "string" ? entry : toolContentText(entry.content);
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && "name" in parsed) {
      return String(parsed.name);
    }
  } catch {
  }
  const match = content.match(/^(\w+):\s/);
  if (match) return match[1] ?? "tool";
  return "tool";
}

/** The container's current child count (an opaque handle may not carry one;
 *  the stamping and the row sweeps both read it defensively). */
export function childCount(container: HTMLElement): number {
  const kids = (container as unknown as { children?: ArrayLike<HTMLElement> }).children;
  return kids ? kids.length : 0;
}

/** Stamp an entry's first row with its FULL-LOG index. Non-contiguous
 *  marker pages pass `all` so lazy history can move a whole entry as one
 *  ordered group; ordinary replay keeps the footer unstamped. */
export function stampEntryRow(container: HTMLElement, from: number, entryIndex: number, all = false): void {
  const kids = (container as unknown as { children?: ArrayLike<HTMLElement> }).children;
  if (!kids) return;
  for (let i = from; i < kids.length; i++) {
    kids[i]!.dataset.entryIndex = String(entryIndex);
    if (!all) return;
  }
}
