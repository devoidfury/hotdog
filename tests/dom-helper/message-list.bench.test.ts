/// <reference lib="dom.iterable" />
// Mutation bench for webui/ui/chat/message-list.ts: drives scenarios through
// the public handlers and counts the DOM mutations per operation, as the
// reference the JSX conversion is measured against. Gated on BENCH=1 so a
// normal `bun run test` pays nothing (every test reports as skipped). Run:
//
//   BENCH=1 bun test tests/dom-helper/message-list.bench.test.ts
//   BENCH_OUT=<path> BENCH=1 ...   (override; the default writes
//   tmp/jsx-conversion/baseline.json)
//
// Writes machine-readable JSON plus a compact stdout summary. The counting
// layer, the op list, the unit of count, and the row-attribution rule all
// live in bench-instrument.ts -- read that header before interpreting any
// number here. Scenarios drive ONLY public MessageListManager handlers;
// message-list itself is untouched.
//
// Scenarios:
//   cold-render           replay ~94 log entries: every row shape the
//                         session log can hold, one shot; per-row splits
//                         show where the cost is (tool blocks vs prose vs
//                         chrome).
//   stream-rapid-fire     2,000 single-token frames on one growing
//                         paragraph. The per-frame CURVE is the gate:
//                         md-tail.tsx rides the unstable tail in a keyed
//                         JSX mount, so a steady frame is ONE dataWrite
//                         (the in-place text patch); a mutation regression
//                         (e.g. an engine fallback creeping back into the
//                         steady path) surfaces as a RISING perFrameOps.
//                         Flat ops with rising ms means the growth is
//                         string work (parser CPU), not mutation work.
//   tool-preview-storm    a streamingToolCall delta storm across two wire
//                         slots; one bubble per slot by contract (see
//                         StreamingToolCallMessage), so every mutation must
//                         stay confined to the two bubble subtrees -- the
//                         conversion must keep that confinement.
//   sibling-isolation     N committed rows, then streaming (chunks + a tool
//                         preview + reasoning) into the live tail. Every
//                         OTHER row must take zero mutations; the actual
//                         number is reported even when nonzero -- an
//                         imperative leak is a finding, not a flake.
//   commit-path           the finalize contract. W1: finalizeAssistant({ts,
//                         durationMs, ctx, callMs}) closes the streaming row
//                         and lands one fresh footer bar. W2: the lastBar
//                         path attaches the turn total to the PREVIOUS row's
//                         bar through that bar's own controller (setWorked,
//                         rows/footer-row.tsx) -- the one place cross-row
//                         state provably exists; the extras name the touched
//                         row (see driveCommit).

import { describe, it, expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createMessageList, type MessageListManager } from "@extensions/webui/ui/chat/message-list.ts";
import {
  BenchInstrument,
  NUM_OPS,
  opsObject,
  type BenchOp,
  type Report,
} from "./bench-instrument.ts";

const run = process.env.BENCH === "1" ? describe : describe.skip;

const OUT_PATH = resolve(
  process.cwd(),
  process.env.BENCH_OUT ?? "tmp/jsx-conversion/baseline.json",
);

// LogEntry is internal to message-list.ts and models the DECLARED fields; the
// real server forwards raw log records (wire tool_calls carry `type`, results
// carry `tool_name` -- message-list reads those through its own casts). The
// fixture therefore builds the raw wire shape and crosses the boundary once,
// cast at the renderLogEntries call -- same posture as the `as any` entry
// literals in message-list.test.ts, but in one place.
type LogEntries = Parameters<MessageListManager["renderLogEntries"]>[0];

interface Ctx {
  container: HTMLElement;
  ml: MessageListManager;
  /** null on uninstrumented (wall-time-only) runs; drive() must stay a no-op difference. */
  inst: BenchInstrument | null;
}

// ── shared scaffolding ──────────────────────────────────────────────────────

function fresh(): { container: HTMLElement; ml: MessageListManager } {
  const container = document.createElement("div");
  // Fixed viewport, same idiom as message-list.test.ts: the auto-scroll math
  // reads clientHeight/scrollHeight; deterministic values keep followBottom
  // behavior identical run to run (it writes scrollTop only -- never counted).
  (container as unknown as { clientHeight: number }).clientHeight = 500;
  return { container, ml: createMessageList(container) };
}

/** One measurement window when instrumented; plain execution otherwise. */
function win(ctx: Ctx, label: string, fn: () => void): void {
  ctx.inst?.beginWindow(label);
  fn();
  ctx.inst?.endWindow();
}

const TOTAL_RUNS = 5;
const INSTRUMENTED_RUNS = 2;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function sum(ops: number[]): number {
  return ops.reduce((a, b) => a + b, 0);
}

/** Determinism key: everything except wall clocks (windows ms). Counts, row
 *  identity, and per-window attribution must be bit-identical across the two
 *  instrumented runs; anything that differs is a measurement or code bug. */
function stableKey(rep: Report): string {
  return JSON.stringify({
    totals: rep.totals,
    containerOps: rep.containerOps,
    unresolvedOps: rep.unresolvedOps,
    unresolvedNodes: rep.unresolvedNodes,
    rows: rep.rows.map((r) => [r.index, r.label, r.labelsSeen, r.removed, r.ops]),
    windows: rep.windows.map((w) => [
      w.label,
      w.ops,
      w.rows.map((x) => [x.row, x.label, x.ops]),
    ]),
  });
}

interface BaseOut {
  notes: string[];
  runs: number;
  instrumentedRuns: number;
  deterministic: boolean;
  wallMs: { median: number; all: number[]; instrumented: number[] };
  ops: Record<BenchOp, number>;
  perRow: Array<{
    index: number;
    label: string;
    labelsSeen: string[];
    removed: boolean;
    ops: Record<BenchOp, number>;
  }>;
  outsideRows: {
    container: { ops: Record<BenchOp, number> };
    detachedUnresolved: { ops: Record<BenchOp, number>; nodes: Record<string, number> };
  };
  rowsAtEnd: number;
}

function runScenario<T>(
  name: string,
  notes: string[],
  drive: (ctx: Ctx) => T,
  probe: (rep: Report, ctx: { container: HTMLElement; inst: BenchInstrument; out: T }) => Record<string, unknown>,
): BaseOut & { extras: unknown } {
  const walls: number[] = [];
  const wallsInstrumented: number[] = [];
  const reports: Report[] = [];
  const extraList: Record<string, unknown>[] = [];
  let lastRowsAtEnd = 0;
  for (let i = 0; i < TOTAL_RUNS; i++) {
    const { container, ml } = fresh();
    const counted = i < INSTRUMENTED_RUNS;
    const inst = counted ? new BenchInstrument(container) : null;
    inst?.start();
    const t0 = performance.now();
    let out: T;
    let dt: number;
    try {
      out = drive({ container, ml, inst });
      dt = performance.now() - t0;
    } finally {
      // A throw inside drive() must never leave the prototypes patched (every
      // later scenario would die on "already patched").
      inst?.stop();
    }
    walls.push(Math.round(dt * 100) / 100);
    if (inst) {
      const rep = inst.report();
      wallsInstrumented.push(Math.round(dt * 100) / 100);
      reports.push(rep);
      extraList.push(probe(rep, { container, inst, out }));
    }
    lastRowsAtEnd = container.children.length;
    ml.destroy();
  }
  const [r0, r1] = reports as [Report, Report];
  const det = stableKey(r0) === stableKey(r1);
  if (!det) {
    // Loud on purpose: mutation counts are deterministic-by-construction
    // here; a diff means the bench or a fixture drifted.
    throw new Error(`${name}: instrumented runs disagree -- mutation counts are not deterministic`);
  }
  const rowsWithOps = r0.rows.filter((r) => sum(r.ops) > 0);
  return {
    notes,
    runs: TOTAL_RUNS,
    instrumentedRuns: INSTRUMENTED_RUNS,
    deterministic: det,
    wallMs: { median: Math.round(median(walls) * 100) / 100, all: walls, instrumented: wallsInstrumented },
    ops: opsObject(r0.totals),
    // Rows with zero total ops are omitted (they say nothing the container
    // child count plus rowsAtEnd does not); every touched row is present.
    perRow: rowsWithOps.map((r) => ({
      index: r.index,
      label: r.label,
      labelsSeen: r.labelsSeen,
      removed: r.removed,
      ops: opsObject(r.ops),
    })),
    outsideRows: {
      container: { ops: opsObject(r0.containerOps) },
      detachedUnresolved: {
        ops: opsObject(r0.unresolvedOps),
        nodes: r0.unresolvedNodes,
      },
    },
    rowsAtEnd: lastRowsAtEnd,
    extras: extraList[0],
  };
}

function winOut(rep: Report, label: string): unknown {
  const w = rep.windows.find((x) => x.label === label);
  if (!w) throw new Error(`bench: window "${label}" missing`);
  return {
    ms: w.ms,
    ops: opsObject(w.ops),
    rowsTouched: w.rows.map((r) => ({ row: r.row, label: r.label, ops: opsObject(r.ops) })),
  };
}

const TS_BASE = Date.parse("2026-11-20T09:15:00.000Z");
const iso = (offsetMs: number): string => new Date(TS_BASE + offsetMs).toISOString();

// ── cold-render fixture ─────────────────────────────────────────────────────
// ~100 entries cycling the shapes the real session log carries: turn brackets
// (turn_started/turn_end, no rows of their own -- footer duration derivation),
// token_usage records (ctx/call segments for the footer), wire-shaped
// tool_calls ({function:{name,arguments}}), annotated display parts (diff /
// file), stored tool-result parts (failure envelope, start_line meta), user
// content parts with file-include attachments and an OMITTED history image,
// reasoning_content, compaction, and bookkeeping/unknown entries the flattener
// must swallow. 94 entries = turn bracket + 6 cycles x 15 + turn end + two
// odd-source entries.
function coldEntries(): Record<string, unknown>[] {
  const longOut = Array.from({ length: 60 }, (_, i) => `line ${i + 1}: const value${i} = compute(${i});`).join("\n");
  const md = (n: number): string =>
    `## Status ${n}\n\nSome **bold** prose with \`inline\` code and a list:\n\n- first item\n- second item\n\n\`\`\`ts\nconst cycle = ${n};\nexport default cycle;\n\`\`\`\n\nDone.`;
  const out: Record<string, unknown>[] = [];
  const cycles = 6;
  let k = 0;
  out.push({ source: "turn_started", content: "", ts: iso(k++ * 1500) });
  for (let c = 0; c < cycles; c++) {
    out.push({
      source: "input",
      content: [
        { type: "text", text: `inspect the repo, cycle ${c}` },
        { type: "file-include", path: "docs/plan.md", content: "# Plan\n\n```md\nstep one\n```" },
      ],
      images: [{ mimeType: "image/png", omitted: true, bytes: 48 * 1024, entryIndex: k, imageIndex: 0 }],
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "llm",
      content: md(c),
      reasoning_content: `**Planning** cycle ${c}: read, then edit the target file.`,
      tool_calls: [
        {
          id: `bash-${c}`,
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: `ls -la cycle${c}` }) },
        },
      ],
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "token_usage",
      content: "",
      ts: iso(k++ * 1500),
      totalTokens: 14000 + c * 137,
      contextWindow: 200000,
      cachedTokens: 8000 + c,
      promptTokens: 6000 + c,
      completionTokens: 240 + c,
      durationMs: 3900 + c * 13,
    });
    out.push({
      source: "tool_result",
      content: `file-${c}.ts\nnotes-${c}.md\n`,
      tool_call_id: `bash-${c}`,
      tool_name: "bash",
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "llm",
      content: `Listed cycle ${c}; now editing the **target** file.`,
      ts: iso(k++ * 1500),
    });
    out.push({ source: "input", content: `a long multi-line prompt\nline two\nline three\nline four\nline five\nline six cycle ${c}`, ts: iso(k++ * 1500) });
    out.push({
      source: "llm",
      content: "",
      tool_calls: [
        {
          id: `edit-${c}`,
          type: "function",
          function: {
            name: "edit",
            arguments: JSON.stringify({ path: "/srv/x.ts", oldString: "one\ntwo\nthree", newString: "one\nTWO\nthree" }),
          },
          display: [{ kind: "diff", oldArg: "oldString", newArg: "newString" }],
        },
      ],
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "tool_result",
      content: [
        {
          type: "tool-result",
          tool: "edit",
          status: "success",
          meta: [["start_line", "2"], ["path", "/srv/x.ts"]],
          output: "edited 1 line",
        },
      ],
      tool_call_id: `edit-${c}`,
      tool_name: "edit",
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "llm",
      content: `Reading the big file in cycle ${c}.`,
      tool_calls: [
        {
          id: `read-${c}`,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "/a/b/big.txt" }) },
          display: [{ kind: "file", pathArg: "path" }],
        },
      ],
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "token_usage",
      content: "",
      ts: iso(k++ * 1500),
      totalTokens: 15000 + c * 91,
      contextWindow: 200000,
      durationMs: 2400 + c * 7,
    });
    out.push({
      source: "tool_result",
      content: longOut,
      images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" }],
      tool_call_id: `read-${c}`,
      tool_name: "read",
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "llm",
      content: "",
      tool_calls: [
        {
          id: `readfail-${c}`,
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "missing.ts" }) },
        },
      ],
      ts: iso(k++ * 1500),
    });
    out.push({
      source: "tool_result",
      content: [
        { type: "tool-result", tool: "read", status: "failure", error: "boom", hint: "check the path", output: "partial" },
      ],
      tool_call_id: `readfail-${c}`,
      tool_name: "read",
      ts: iso(k++ * 1500),
    });
    out.push({ source: "compaction", content: `compressed ${10 + c} messages`, ts: iso(k++ * 1500) });
    out.push({ source: "llm", content: `Wrap-up **paragraph** ${c} with \`code\` and a list:\n\n- a\n- b\n`, ts: iso(k++ * 1500) });
  }
  out.push({ source: "turn_end", content: "", ts: iso(k++ * 1500) });
  // The shapes the cold switch must swallow without a row (unknown source;
  // bookkeeping record with plain-object content).
  out.push({ source: "unknown_kind", content: "ignored", ts: iso(k++ * 1500) });
  out.push({ source: "session_start", content: { sessionId: "abc", profile: "default" } as unknown as string, ts: iso(k++ * 1500) });
  return out;
}

function driveCold(ctx: Ctx): void {
  win(ctx, "renderLogEntries", () => ctx.ml.renderLogEntries(coldEntries() as unknown as LogEntries));
  // The log-replay switch (renderLogEntries) knows only input/prompt/llm/
  // tool_result/compaction -- command results, task progress, errors and
  // system notices have NO cold-log source (unknown sources fall through),
  // so these live-only kinds ride the public handlers directly at the tail:
  // still public handlers only, and their mutation profile is what the live
  // wire will exercise.
  win(ctx, "live-shapes-tail", () => {
    ctx.ml.handleCommandResult({ content: "ok: 3 files matched" });
    ctx.ml.handleCommandResult({ content: "command failed: exit 1", isRunError: true });
    ctx.ml.handleTaskProgress({ taskId: "t1", status: "running", message: "scanning" });
    ctx.ml.handleTaskProgress({ taskId: "t1", status: "done", message: "42 hits" }); // in-place update mutates its row
    ctx.ml.handleError({ message: "provider timeout" });
    ctx.ml.handleSystemMessage({ content: "profile switched to task-default" });
    ctx.ml.addSystemMessage("coder");
  });
}

// ── stream-rapid-fire ───────────────────────────────────────────────────────

const FRAMES = 2000;
const STREAM_WORDS = ["the", "quick", "brown", "fox", "jumps", "over", "lazy", "dogs", "while", "watching", "streams", "flow"];

function driveStream(ctx: Ctx): void {
  // One growing paragraph: no "\n\n" ever lands, so the single block never
  // stabilizes and updateMdDom re-renders the whole tail per frame -- the
  // curve is where a length-dependent regression would surface.
  for (let i = 0; i < FRAMES; i++) {
    win(ctx, `frame-${String(i).padStart(4, "0")}`, () =>
      ctx.ml.handleStreamingChunk({ content: STREAM_WORDS[i % STREAM_WORDS.length] + " " }),
    );
  }
  win(ctx, "finalizeAssistant", () =>
    ctx.ml.finalizeAssistant({
      ts: TS_BASE,
      durationMs: 42_000,
      ctx: { used: 15000, total: 200000, cached: 9000, prompt: 5000, completion: 1000 },
      callMs: 3100,
    }),
  );
  win(ctx, "post-finalize-chunks", () => {
    ctx.ml.handleStreamingChunk({ content: "retry " });
    ctx.ml.handleStreamingChunk({ content: "stream" });
  });
  win(ctx, "streamReset", () => ctx.ml.handleStreamReset());
}

const CURVE_CHECKPOINTS = [25, 100, 250, 500, 1000, 1500, 2000];

// ── tool-preview-storm ──────────────────────────────────────────────────────

const STORM_FRAMES = 2000; // 1,000 deltas per slot

function drivePreviewStorm(ctx: Ctx): void {
  win(ctx, "storm", () => {
    for (let i = 0; i < STORM_FRAMES; i++) {
      if (i % 2 === 0) {
        ctx.ml.handleStreamingToolCall({
          index: 0,
          name: i === 0 ? "write" : "",
          delta: `line ${i / 2} of the new file content\n`,
        });
      } else {
        ctx.ml.handleStreamingToolCall({
          index: 1,
          name: i === 1 ? "edit" : "",
          delta: `{"old": "a${i}", "new": "b${i}"}`,
        });
      }
    }
  });
}

// ── sibling-isolation ───────────────────────────────────────────────────────

function driveSiblings(ctx: Ctx): { committed: Element[] } {
  let committed: Element[] = [];
  win(ctx, "committed-setup", () => {
    ctx.ml.handleUserMessage({ content: "do the thing", clientMessageId: "m1" });
    ctx.ml.handleAssistantMessage({
      content: "## Plan\n\n- inspect\n\n```ts\nconst a = 1;\n```",
      ts: TS_BASE,
      durationMs: 5200,
      ctx: { used: 12000, total: 200000 },
      callMs: 1200,
    });
    ctx.ml.handleToolCall({ name: "bash", args: '{"command":"ls"}', toolCallId: "s1" });
    ctx.ml.handleToolResult({ name: "bash", output: "a.ts\nb.ts", toolCallId: "s1" });
    ctx.ml.handleThinking({ content: "**pondering** the matter" });
    ctx.ml.handleAssistantMessage({ content: "done **really**", ts: TS_BASE + 5000 });
    ctx.ml.handleCompacting({ message: "summarizing 12 messages" });
    ctx.ml.handleCommandResult({ content: "ok" });
    committed = [...ctx.container.children];
  });
  win(ctx, "stream-chunks", () => {
    for (let i = 0; i < 40; i++) ctx.ml.handleStreamingChunk({ content: `tok${i} ` });
  });
  win(ctx, "tool-preview", () => {
    for (let i = 0; i < 20; i++) {
      ctx.ml.handleStreamingToolCall({ index: 0, name: i === 0 ? "bash" : "", delta: `cmd part ${i} ` });
    }
  });
  win(ctx, "reasoning", () => {
    for (let i = 0; i < 10; i++) ctx.ml.handleStreamingReasoningChunk({ content: `hmm${i} ` });
  });
  return { committed };
}

// ── commit-path ─────────────────────────────────────────────────────────────

function driveCommit(ctx: Ctx): { footerABar: HTMLElement | null } {
  // W1: the spec shape -- streaming row -> finalizeAssistant({ts, durationMs,
  // ctx, callMs}). Expect: closing row (streaming class off) + one fresh
  // footer bar row; nothing else touched.
  win(ctx, "commit-with-meta", () => {
    ctx.ml.handleStreamingChunk({ content: "final **answer** with " });
    ctx.ml.handleStreamingChunk({ content: "several tokens " });
    ctx.ml.handleStreamingChunk({ content: "of prose." });
    ctx.ml.finalizeAssistant({
      ts: TS_BASE,
      durationMs: 4200,
      ctx: { used: 15000, total: 200000, cached: 9000, prompt: 5000, completion: 1000 },
      callMs: 3100,
    });
  });
  // W2: the lastBar smell. Turn A establishes the working baseline (first
  // noteWorking(true) never clocks; the SECOND edge does). Turn B: usage
  // lands, prose streams, a TOOL_CALL commits the row mid-turn -- its footer
  // bar has no duration (unknown yet) and lands in lastBar (the FooterBar
  // controller; the old lastBarWorked flag is `workedMs !== undefined` in
  // rows/footer-row.tsx). The result answers. noteWorking(false) closes the
  // turn: the row is already committed, so the turn total attaches to the
  // PREVIOUS bar -- that bar's own mount re-renders, in another row's
  // subtree, by design.
  win(ctx, "ws-idle-baseline", () => ctx.ml.noteWorking(true));
  win(ctx, "ws-idle-close", () => ctx.ml.noteWorking(false));
  win(ctx, "ws-turn-open", () => ctx.ml.noteWorking(true));
  win(ctx, "ws-usage", () =>
    ctx.ml.handleTokenUsage({
      promptTokens: 5000,
      cachedTokens: 9000,
      completionTokens: 1000,
      totalTokens: 16000,
      contextWindow: 200000,
      ctxUsed: 16000,
      ctxTotal: 200000,
      durationMs: 3100,
    }),
  );
  win(ctx, "ws-plan-stream", () => ctx.ml.handleStreamingChunk({ content: "planning the **edit**" }));
  win(ctx, "ws-tool-boundary", () =>
    ctx.ml.handleToolCall({
      name: "edit",
      args: '{"path":"/a/b.ts","oldString":"one\\ntwo","newString":"one\\nTWO"}',
      toolCallId: "x1",
    }),
  );
  let footerABar: HTMLElement | null = null;
  win(ctx, "ws-tool-result", () => {
    ctx.ml.handleToolResult({ name: "edit", output: "edited 1 line", toolCallId: "x1" });
    const bars = ctx.container.querySelectorAll(".message-assistant-footer");
    // The mid-turn bar host -- the element lastBar's controller renders into.
    footerABar = (bars[bars.length - 1] ?? null) as HTMLElement | null;
  });
  win(ctx, "ws-turn-end", () => ctx.ml.noteWorking(false));
  return { footerABar };
}

// ── the suite ───────────────────────────────────────────────────────────────

const results: Record<string, unknown> = {};

function gitHead(): string {
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
    return r.stdout.toString().trim();
  } catch {
    return "unknown";
  }
}

run("message-list conversion bench (BENCH=1)", () => {
  it("cold-render", () => {
    results["cold-render"] = runScenario(
      "cold-render",
      [
      "renderLogEntries drives input/prompt/llm/tool_result/compaction only; command-result, task-progress, error and system-notice kinds have no cold-log source and ride the public handlers in the live-shapes-tail window (public handlers only, still).",
        "Row add/remove mutations land in outsideRows.container BY RULE (they mutate the container); each row's build + content ops are attributed to it, including builds that start detached (chains resolve at window end).",
        "detachedUnresolved is ZERO here: the cold path writes innerHTML directly onto row-owned content divs (attached later, so they resolve to their rows). The streaming path's wrapper-div parse scaffold now exists only in md-tail engine-FALLBACK regions (tables, loaded-lang fences, file: routing) and in the one commit flush -- see stream-rapid-fire.",
      ],
      driveCold,
      (rep) => ({
        windows: {
          renderLogEntries: winOut(rep, "renderLogEntries"),
          liveShapesTail: winOut(rep, "live-shapes-tail"),
        },
      }),
    );
  });

  it("stream-rapid-fire", () => {
    results["stream-rapid-fire"] = runScenario(
      "stream-rapid-fire",
      [
        "Single growing paragraph: md-tail.tsx rides the unstable tail in a keyed JSX mount. CURRENT (md-tail run): perFrameOps is FLAT AT 1 from frame 2 onward -- the steady frame is a single dataWrite, the in-place DomText.data patch of the growing paragraph; frame 1 carries row + wrapper creation (15 ops). A mutation regression (an engine fallback creeping into the steady path, a rebuild per frame) surfaces as a RISING or >1 perFrameOps.",
        "HISTORY (HEAD baseline): 12,006 of 20,090 mutations (~6 of the ~10 ops per frame) sat in outsideRows.detachedUnresolved -- every frame rebuilt the block in a fresh wrapper div and removed the previous frame's before the run ended, so its build ops never anchored. The tail mount deleted that churn: detachedUnresolved is now the 17-op TAIL residue (the commit flush's single innerHTML parse + the finalize/reset churn), per-frame detached cost 0.",
        "finalizeAssistant (full end meta: ts/durationMs/ctx/callMs) and streamReset run AFTER the frames and are reported in tail, separate from the curve. finalize now carries the flush-to-engine rebuild (~67 ops here): the tail's range parsed once and swapped for stamped engine nodes, so a committed row wears canonical bytes and no .md-tail wrapper. post-finalize-chunks exists so streamReset is measured against a row that has content (the reset drops it uncommitted: 1 container-level remove).",
        "curve.frames[i] covers window frame-i (i = 0-based). sampled carries the per-op breakdown at frames 25/100/250/500/1000/1500/2000; firstFrame carries the row-creation spike.",
        "OPS-LEDGER NOTE: the dataWrite slot (index 7) now IS the streaming path -- the flat 1/frame is the tail mount's in-place text patch (client.ts DomText.data write). HEAD's innerHTML-rebuild route never touched data (the fake-DOM parser tallied its text as the parse's removals/appendChild instead), which is exactly why this ledger slot was added and why comparisons across the conversion read by op NAME, never by total.",
      ],
      driveStream,
      (rep) => {
        const frameWins = rep.windows.slice(0, FRAMES);
        if (frameWins.length !== FRAMES || frameWins[0]!.label !== "frame-0000") {
          throw new Error("stream-rapid-fire: window layout drifted");
        }
        return {
          curve: {
            frames: FRAMES,
            perFrameOps: frameWins.map((w) => sum(w.ops)),
            perFrameMs: frameWins.map((w) => w.ms),
            firstFrame: { ops: opsObject(frameWins[0]!.ops), ms: frameWins[0]!.ms },
            sampled: CURVE_CHECKPOINTS.map((n) => {
              const w = frameWins[n - 1]!;
              return { frame: n, ops: opsObject(w.ops), ms: w.ms };
            }),
          },
          tail: {
            finalizeAssistant: winOut(rep, "finalizeAssistant"),
            postFinalizeChunks: winOut(rep, "post-finalize-chunks"),
            streamReset: winOut(rep, "streamReset"),
          },
        };
      },
    );
  });

  it("tool-preview-storm", () => {
    results["tool-preview-storm"] = runScenario(
      "tool-preview-storm",
      [
        "2 slots x 1,000 delta frames. Contract: one bubble per wire slot; every mutation must be confined to the two preview-bubble subtrees (plus the two container row-adds and the bubbles' detached build ops, which resolve INTO those rows).",
        "containment.confinedToPreviewRows is the pass condition of the conversion for this path: no other row may gain a single op.",
        "OPS-LEDGER NOTE (8-op run): the 7-op artifact reported this scenario at 40 total, which flattered slice 4 badly. A steady-state frame patches the bubble's text node through DomText.data (client.ts:336), invisible until dataWrite existed. All 8 ops: 2,042 -- 2,000 patches (1 per frame per slot) + 2 text-node births + the 40 ops that were already visible. The cut vs the 6,044 baseline is real (66%), just not the 99.3% the 7-op view implied.",
      ],
      drivePreviewStorm,
      (rep) => {
        const touched = rep.rows.filter((r) => sum(r.ops) > 0);
        const isPreview = (label: string) => label.includes("tool-call-streaming");
        const otherRows = touched.filter((r) => !isPreview(r.label));
        return {
          containment: {
            previewRows: touched.filter((r) => isPreview(r.label)).map((r) => ({
              index: r.index,
              label: r.label,
              ops: opsObject(r.ops),
            })),
            confinedToPreviewRows: otherRows.length === 0,
            otherRowsTouched: otherRows.map((r) => ({ index: r.index, label: r.label, ops: opsObject(r.ops) })),
          },
          storm: winOut(rep, "storm"),
        };
      },
    );
  });

  it("sibling-isolation", () => {
    results["sibling-isolation"] = runScenario(
      "sibling-isolation",
      [
        "The committed rows are snapshotted after committed-setup; leak = any mutation attributed to one of their subtrees during the stream-chunks / tool-preview / reasoning windows. Expected baseline: zero; the actual number is reported either way (an imperative leak is a finding, not a flake). HISTORY: HEAD carried 294 detachedUnresolved ops in this scenario (per-frame wrapper scaffold builds dropped before the window closed); the md-tail mount makes detachedUnresolved AND the during-stream leak zero -- the stream windows touch only the live row.",
        "perRow shows every row INCLUDING the committed ones with their setup-time ops; extras.leak isolates the stream-window attribution, which is the number that must stay zero.",
      ],
      driveSiblings,
      (rep, { inst, out }) => {
        const committed = out.committed;
        const ids = new Set<number>();
        for (const node of committed) {
          const id = inst.rowIdOf(node);
          if (id !== null) ids.add(id);
        }
        const streamLabels = ["stream-chunks", "tool-preview", "reasoning"];
        const perWindow: Array<{ label: string; leakOps: Record<BenchOp, number>; rowsTouched: unknown[] }> = [];
        let leakTotal = 0;
        for (const label of streamLabels) {
          const w = rep.windows.find((x) => x.label === label);
          if (!w) throw new Error(`sibling-isolation: window ${label} missing`);
          const leakOps = new Array<number>(NUM_OPS).fill(0);
          for (const r of w.rows) {
            if (ids.has(r.row)) r.ops.forEach((n, i) => (leakOps[i] = (leakOps[i] ?? 0) + n));
          }
          leakTotal += sum(leakOps);
          perWindow.push({
            label,
            leakOps: opsObject(leakOps),
            rowsTouched: w.rows.map((r) => ({ row: r.row, label: r.label, ops: opsObject(r.ops) })),
          });
        }
        return {
          committedRowCount: committed.length,
          leak: { duringStreamOpsTotal: leakTotal, windows: perWindow },
        };
      },
    );
  });

  it("commit-path", () => {
    results["commit-path"] = runScenario(
      "commit-path",
      [
        "commit-with-meta: streaming row -> finalizeAssistant({ts,durationMs,ctx,callMs}); expect the closing row (streaming class off) + one fresh footer bar + the container row-adds, nothing else -- plus, since md-tail, the flush-to-engine rebuild of the streamed range (one innerHTML parse + node swap: the price of a committed row wearing canonical engine bytes with no .md-tail wrapper).",
        "ws-turn-end: the lastBar path (message-list.ts:688, :741) attaches the turn total to the PREVIOUS row's bar through that bar's own controller re-render (setWorked, rows/footer-row.tsx) -- cross-row state the conversion had to model explicitly.",
        "The ws-turn-end container op is NOT a row touch: the transient Thinking row legitimately re-appears when the tool round closes (handleToolResult drops streamedVisible while the turn is still working) and is removed on the turn's idle edge; the three thinking-live buckets in perRow are that lifecycle, recorded honestly.",
      ],
      driveCommit,
      (rep, { inst, out }) => {
        const bar = out.footerABar;
        const footerId = bar ? inst.rowIdOf(bar) : null;
        const endWin = rep.windows.find((w) => w.label === "ws-turn-end");
        if (!endWin) throw new Error("commit-path: ws-turn-end window missing");
        const hit = endWin.rows.find((r) => r.row === footerId) ?? null;
        const footerRow = footerId !== null ? rep.rows.find((r) => r.id === footerId) : undefined;
        return {
          crossRow: {
            // The known smell: does the turn-close mutate the PREVIOUS row's
            // footer bar (lastBar -> setWorked, rows/footer-row.tsx)?
            prevBarMutatedAtTurnEnd: hit !== null && sum(hit.ops) > 0,
            prevBarRow: footerRow
              ? { index: footerRow.index, label: footerRow.label }
              : null,
            opsOnPrevBarAtTurnEnd: opsObject(hit?.ops ?? new Array<number>(NUM_OPS).fill(0)),
          },
          windows: {
            commitWithMeta: winOut(rep, "commit-with-meta"),
            wsUsage: winOut(rep, "ws-usage"),
            wsToolBoundary: winOut(rep, "ws-tool-boundary"),
            wsTurnEnd: winOut(rep, "ws-turn-end"),
          },
          allWindows: rep.windows.map((w) => ({ label: w.label, ms: w.ms, ops: opsObject(w.ops) })),
        };
      },
    );
  });

  it("writes baseline.json + prints summary", () => {
    const doc = {
      benchVersion: 1,
      generatedAt: new Date().toISOString(),
      gitHead: gitHead(),
      command: "BENCH=1 bun test tests/dom-helper/message-list.bench.test.ts",
      outputPath: OUT_PATH,
      opsLegend: {
        unit: "one public fake-DOM mutator call (MutationObserver granularity); see tests/dom-helper/bench-instrument.ts header for delegations, foldings and blind spots",
        ops: [
          "createElement (incl. createElementNS)",
          "appendChild",
          "insertBefore",
          "remove (removeChild, incl. via remove(); textContent/innerHTML detach old children via removeChild)",
          "setAttribute (classList/className/dataset funnel here; removeAttribute not counted)",
          "textContent (write; its removals + DText appendChild tally alongside)",
          "innerHTML (set; parse internals tally alongside)",
          "dataWrite (op index 7, added AFTER baseline.json: a text node's data write (the mount's in-place text patch) + one per document.createTextNode (its birth). Artifacts cut before it carry 7 keys: an absent key means NOT MEASURED, never 0, so compare ops by name.",
        ],
        preDataWrite:
          "artifacts cut before this op exist (baseline.json, slice1..slice4, and the noise-*/armB-* runs alongside them) hold 7 keys; reference-slice4.json is the first all-8-ops artifact. Absent key = NOT MEASURED.",
      },
      attribution: {
        rule: "for the mutated node (insert/remove: the target parent), walk parentNode to the container's direct child = the row",
        perRow: "one counter set per row identity; index = container child order; label = class-derived (creation label first)",
        outsideRows:
          "container = mutations of the container itself (row add/remove; chrome); detachedUnresolved = never anchored under this container by window end (detached parse scaffold, orphan builds)",
      },
      scenarios: results,
    };
    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, JSON.stringify(doc, null, 1) + "\n");
    const parsed = JSON.parse(readFileSync(OUT_PATH, "utf8")) as { scenarios: Record<string, unknown> };
    expect(Object.keys(parsed.scenarios)).toEqual(Object.keys(results));
    // bun test buffers console.log/process.stdout.write in passing tests, so
    // the human summary is written straight to fd 1 (writeSync) to survive.
    let out = `\nmessage-list JSX-conversion baseline -> ${OUT_PATH}\n`;
    out += `${"scenario".padEnd(20)} ${"ops".padStart(6)} ${"rows".padStart(4)} ${"cont".padStart(4)} ${"det".padStart(5)}  ${"medMs".padStart(7)}  det? \n`;
    for (const [name, sc] of Object.entries(results)) {
      const s = sc as BaseOut;
      out +=
        `${name.padEnd(20)} ${String(sum(Object.values(s.ops))).padStart(6)} ${String(s.rowsAtEnd).padStart(4)} ` +
        `${String(sum(Object.values(s.outsideRows.container.ops))).padStart(4)} ` +
        `${String(sum(Object.values(s.outsideRows.detachedUnresolved.ops))).padStart(5)}  ` +
        `${String(s.wallMs.median).padStart(7)}  ${s.deterministic ? "yes" : "NO"}\n`;
    }
    out += "\n";
    writeSync(1, out);
  });
});
