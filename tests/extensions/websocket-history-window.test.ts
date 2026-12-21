// Lazy history windowing: the pure window seam (history-window.ts) and the
// wire pair it powers -- viewLog now ships the trailing window with the
// additive oldestIndex/hasOlder/epochToken meta, and loadOlder pages
// backwards through the SAME message-count grammar (requestId-correlated,
// LIST_DIR_RESULT-style honest refusals, epochToken staleness guard).
// Handler-level driving is the message-routing harness (stub registry, mock
// socket, real temp-dir logs).
//
// The unit is a MESSAGE: one user input/prompt entry or one model response
// (llm) entry -- a response counts 1 whether it stopped, called tools, or
// continued. tool_result / system_prompt / compaction / token_usage /
// tool_started / question_asked are NON-message baggage riding inside
// whatever page their index falls in. Alignment is per-message, not per
// turn: a window MAY start at an llm entry mid-turn.
//
// The search deep-link decision rides these pins: a search hit only OPENS a
// log (never positions to a match), so the window can never "miss" a match
// on open -- and the loop-to-the-top test below proves every match is
// REACHABLE through the loadOlder seam (window + all pages == the full
// epoch, entry for entry, nothing shipped twice).

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { routeMessage } from "@extensions/websocket/message-routing.ts";
import { attachResumedSession } from "@extensions/websocket/attach.ts";
import { SessionRegistry } from "@extensions/websocket/session-registry.ts";
import { C2S, S2C } from "@extensions/websocket/protocol.ts";
import {
  HISTORY_WINDOW_MESSAGES,
  MAX_HISTORY_PAGE_MESSAGES,
  windowOlderThan,
} from "@extensions/websocket/history-window.ts";
import { LOG_SOURCE, type LogEntry } from "@core/session/session-log.ts";
import type { WebSocketQuestionBridge } from "@extensions/websocket/question-input.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { createWsMockWs, makeWsMockAgent } from "../mocks/websocket.ts";

// ── pure windowOlderThan: the message table ─────────────────────────────────

type Seed = { source: string; content?: string; tool_call_id?: string };
const input = (c: string): Seed => ({ source: LOG_SOURCE.INPUT, content: c });
const prompt = (c: string): Seed => ({ source: LOG_SOURCE.PROMPT, content: c });
const llm = (c: string): Seed => ({ source: LOG_SOURCE.LLM, content: c });
const tool = (c = "out"): Seed => ({ source: LOG_SOURCE.TOOL_RESULT, content: c });
const toolStarted = (id: string): Seed => ({ source: LOG_SOURCE.TOOL_STARTED, content: "{}", tool_call_id: id });
const usage = (): Seed => ({ source: LOG_SOURCE.TOKEN_USAGE, content: "" });
const bookkeeping = (): Seed => ({ source: LOG_SOURCE.SESSION_START, content: "" });
const sysPrompt = (): Seed => ({ source: LOG_SOURCE.SYSTEM_PROMPT, content: "" });

/** `k` complete stopped turns: input + llm (+ token_usage baggage). 2
 *  countable messages per turn. */
function turns(k: number): Seed[] {
  const out: Seed[] = [];
  for (let i = 0; i < k; i++) out.push(input(`Q${i}`), llm(`A${i}`), usage());
  return out;
}

const isCountable = (s: Seed): boolean =>
  s.source === LOG_SOURCE.INPUT || s.source === LOG_SOURCE.PROMPT || s.source === LOG_SOURCE.LLM;
const countCountable = (seeds: Seed[]): number => seeds.filter(isCountable).length;

function win(seeds: Seed[], k = HISTORY_WINDOW_MESSAGES) {
  return windowOlderThan(seeds as unknown as LogEntry[], seeds.length, k);
}

describe("windowOlderThan message table", () => {
  it("the window is FIVE messages", () => {
    expect(HISTORY_WINDOW_MESSAGES).toBe(5);
  });

  it("empty log ships everything", () => {
    expect(win([])).toEqual({ start: 0, hasOlder: false });
  });

  it("<= K countable messages ship everything (hasOlder false)", () => {
    expect(win(turns(2))).toEqual({ start: 0, hasOlder: false }); // 4 messages
    // Exactly K, mixed sources: still nothing older to page for.
    expect(win([input("a"), llm("b"), prompt("c"), llm("d"), input("e")])).toEqual({
      start: 0,
      hasOlder: false,
    });
  });

  it("K+1 messages: start is the SECOND message (llm entries count), hasOlder true", () => {
    const seeds = [input("u1"), llm("r1"), input("u2"), llm("r2"), input("u3"), llm("r3")];
    const r = win(seeds);
    expect(r).toEqual({ start: 1, hasOlder: true });
    expect(countCountable(seeds.slice(r.start))).toBe(HISTORY_WINDOW_MESSAGES);
  });

  it("a single-prompt worker log (ONE prompt + hundreds of llm/tool_result rounds) PAGES", () => {
    const seeds: Seed[] = [prompt("the delegated task")];
    for (let i = 0; i < 60; i++) seeds.push(llm(""), toolStarted(`c${i}`), tool(`out ${i}`));
    seeds.push(llm("final answer"));
    const r = win(seeds);
    expect(r.start).toBeGreaterThan(0);
    expect(r.hasOlder).toBe(true);
    const shipped = seeds.slice(r.start);
    // Exactly K countable messages (+ their riding tool_started/tool_result
    // baggage), NOT the whole log.
    expect(countCountable(shipped)).toBe(HISTORY_WINDOW_MESSAGES);
    expect(shipped.length).toBeLessThan(seeds.length);
    // The seam starts AT a countable message (an llm response here).
    expect(isCountable(shipped[0]!)).toBe(true);
    // The trailing stopped response rides too.
    expect(shipped[shipped.length - 1]!.content).toBe("final answer");
  });

  it("window counts BOTH input and llm entries; a tool-calling response counts 1", () => {
    const seeds = [
      input("in0"), llm("llm0"),
      input("in1"), llm("llm1"), tool("r1"),
      input("in2"), llm("llm2"), tool("r2a"), tool("r2b"),
      input("in3"), llm("llm3"),
    ];
    const r = win(seeds);
    // The 5th-from-last message is llm1 itself (index 3): had a tool-calling
    // response counted as anything other than 1, the cut would land elsewhere.
    expect(r).toEqual({ start: 3, hasOlder: true });
    const shipped = seeds.slice(r.start);
    expect(shipped[0]!.content).toBe("llm1");
    expect(countCountable(shipped)).toBe(HISTORY_WINDOW_MESSAGES);
    expect(shipped.filter((s) => s.source === LOG_SOURCE.INPUT)).toHaveLength(2);
    expect(shipped.filter((s) => s.source === LOG_SOURCE.LLM)).toHaveLength(3);
    // The results of the shipped calls ride inside the page.
    expect(shipped.filter((s) => s.source === LOG_SOURCE.TOOL_RESULT)).toHaveLength(3);
  });

  it("non-message baggage never counts: 100 tool_results + 5 messages ships whole", () => {
    const msgs = [input("i0"), llm("a0"), input("i1"), llm("a1"), input("i2")];
    const seeds = [...msgs, ...Array.from({ length: 100 }, (_, i) => tool(`t${i}`))];
    expect(win(seeds)).toEqual({ start: 0, hasOlder: false }); // whole-log page
  });

  it("...and 100 tool_results + 7 messages PAGES with all 100 results riding", () => {
    const msgs = [input("i0"), llm("a0"), input("i1"), llm("a1"), input("i2"), llm("a2"), llm("a3")];
    const seeds = [...msgs, ...Array.from({ length: 100 }, (_, i) => tool(`t${i}`))];
    const r = win(seeds);
    expect(r).toEqual({ start: 2, hasOlder: true });
    const shipped = seeds.slice(r.start);
    expect(countCountable(shipped)).toBe(HISTORY_WINDOW_MESSAGES);
    expect(shipped).toHaveLength(HISTORY_WINDOW_MESSAGES + 100); // trailing baggage rides whole
  });

  it("system_prompt / bookkeeping / usage / tool_started / question_asked never count", () => {
    const seeds = [
      sysPrompt(), bookkeeping(),
      ...turns(3),
      { source: LOG_SOURCE.QUESTION_ASKED, content: "q", tool_call_id: "x" },
    ];
    // 6 countable -> the SECOND one (llm A0) opens the window.
    const r = win(seeds);
    expect(r.hasOlder).toBe(true);
    expect(seeds[r.start]!.source).toBe(LOG_SOURCE.LLM);
    expect(countCountable(seeds.slice(r.start))).toBe(HISTORY_WINDOW_MESSAGES);
  });

  it("consecutive prompts each count as a message", () => {
    const seeds: Seed[] = [];
    for (let i = 0; i < HISTORY_WINDOW_MESSAGES + 2; i++) seeds.push(prompt(`p${i}`));
    const r = win(seeds);
    expect(r.start).toBe(2); // all but the last K prompts fall out
    expect(r.hasOlder).toBe(true);
  });

  it("a log with NO countable message ships everything (nothing to align to)", () => {
    const seeds = [bookkeeping(), sysPrompt(), tool("orphan-ish"), usage()];
    expect(win(seeds)).toEqual({ start: 0, hasOlder: false });
  });

  it("leading bookkeeping under the first message ships with the last page (hasOlder false)", () => {
    // 2 bookkeeping rows + 6 countable messages.
    const seeds = [bookkeeping(), bookkeeping(), ...turns(3)];
    const firstPage = win(seeds);
    const older = windowOlderThan(seeds as unknown as LogEntry[], firstPage.start, HISTORY_WINDOW_MESSAGES);
    // Only 1 countable message remains below -> there is nothing countable
    // older to page to: the whole remainder ships from 0, the two
    // bookkeeping rows included (they render nothing; paging for them would
    // buy nothing).
    expect(older.start).toBe(0);
    expect(older.hasOlder).toBe(false);
  });

  it("a log ending mid-tool-run ships the trailing run whole", () => {
    const seeds: Seed[] = [
      ...turns(3), // 6 countable
      input("run opener"), llm("calling"), toolStarted("c1"), tool("r1"), tool("r2"),
    ];
    const r = win(seeds);
    expect(r.hasOlder).toBe(true);
    const shipped = seeds.slice(r.start);
    // The window holds its K messages AND everything after them; the slice
    // just ENDS at the last tool_result (it may cut right after an llm entry
    // the same way -- the client renders what it holds).
    expect(countCountable(shipped)).toBe(HISTORY_WINDOW_MESSAGES);
    expect(shipped[shipped.length - 1]!.source).toBe(LOG_SOURCE.TOOL_RESULT);
    expect(shipped[shipped.length - 2]!.source).toBe(LOG_SOURCE.TOOL_RESULT);
  });

  it("CJK/unicode content shifts no index (alignment is source-based)", () => {
    const seeds: Seed[] = [];
    for (let i = 0; i < 4; i++) {
      seeds.push(input(`问题 ${i} 🚀 café`), llm(`回答 ${i} -- ok`));
    }
    const r = win(seeds); // 8 countable -> the 5th-from-last is index 3
    expect(countCountable(seeds)).toBe(8);
    expect(r.start).toBe(3); // the 5th-from-last message: llm answer 1
    expect(seeds[r.start]!.content).toBe("回答 1 -- ok");
  });

  it("untrusted k is sanitized into [1, MAX_HISTORY_PAGE_MESSAGES]", () => {
    const seeds = turns(3);
    // k=0 / NaN / k<0 clamp to 1: the LAST countable message only, older
    // history honestly flagged.
    expect(win(seeds, 0)).toMatchObject({ start: 7, hasOlder: true });
    expect(win(seeds, NaN)).toMatchObject({ start: 7, hasOlder: true });
    expect(win(seeds, -5)).toMatchObject({ start: 7, hasOlder: true });
    // k beyond the cap collapses to the cap: 100 turns (200 messages) still
    // page at MAX -- the window opens at A87, the 25th-from-last message.
    const big = turns(100);
    const r = windowOlderThan(big as unknown as LogEntry[], big.length, 10_000);
    expect(r.start).toBe(262);
    expect(big[r.start]!.content).toBe("A87");
    expect(r.hasOlder).toBe(true);
    expect(countCountable(big.slice(r.start))).toBe(MAX_HISTORY_PAGE_MESSAGES);
  });

  it("upper is clamped into range", () => {
    const seeds = turns(4);
    expect(windowOlderThan(seeds as unknown as LogEntry[], seeds.length + 50, HISTORY_WINDOW_MESSAGES))
      .toEqual(win(seeds));
    expect(windowOlderThan(seeds as unknown as LogEntry[], 0, HISTORY_WINDOW_MESSAGES))
      .toEqual({ start: 0, hasOlder: false });
  });

  it("loadOlder paging uses the same seam below olderThan", () => {
    const seeds = turns(8); // 16 countable
    const first = win(seeds);
    expect(first.start).toBe(16); // the 5th-from-last message (llm A5)
    const p1 = windowOlderThan(seeds as unknown as LogEntry[], first.start, HISTORY_WINDOW_MESSAGES);
    expect(p1).toEqual({ start: 9, hasOlder: true }); // 11 remain below -> input Q3 opens
    const p2 = windowOlderThan(seeds as unknown as LogEntry[], p1.start, HISTORY_WINDOW_MESSAGES);
    expect(p2).toEqual({ start: 1, hasOlder: true }); // 6 remain -> llm A0
    // 1 countable remains below 1 -> <= K: the whole head ships, hasOlder false.
    const p3 = windowOlderThan(seeds as unknown as LogEntry[], p2.start, HISTORY_WINDOW_MESSAGES);
    expect(p3).toEqual({ start: 0, hasOlder: false });
  });

  it("walking the pages concatenates back to the full epoch view, entry for entry", () => {
    // A mixed log: prompts, stopped responses, tool runs, trailing baggage,
    // and leading bookkeeping -- 14 turns plus odds and ends.
    const seeds: Seed[] = [bookkeeping(), sysPrompt()];
    for (let i = 0; i < 14; i++) {
      seeds.push(i % 3 === 0 ? prompt(`p${i}`) : input(`q${i}`));
      seeds.push(llm(`a${i}`));
      if (i % 2 === 0) seeds.push(toolStarted(`c${i}`), tool(`r${i}`));
      seeds.push(usage());
    }
    seeds.push(llm("tail after everything"));
    const asEntries = seeds as unknown as LogEntry[];
    let upper = seeds.length;
    const collected: Seed[] = [];
    let guard = 0;
    for (;;) {
      const p = windowOlderThan(asEntries, upper, HISTORY_WINDOW_MESSAGES);
      collected.unshift(...(seeds.slice(p.start, upper) as Seed[]));
      if (!p.hasOlder) {
        expect(p.start).toBe(0);
        break;
      }
      expect(p.start).toBeGreaterThan(0); // a countable message opens every continuing page
      expect(p.start).toBeLessThan(upper); // strictly progressing
      upper = p.start;
      expect(guard++).toBeLessThan(50);
    }
    // No gaps, no overlaps: the concatenation IS the epoch view.
    expect(JSON.stringify(collected)).toBe(JSON.stringify(seeds));
  });
});

// ── handler level: viewLog windows, loadOlder pages ─────────────────────────

const SESSIONS_DIR = mkdtempSync(join(TMP_PARENT, "hotdog-history-win-"));
const bridgeStub = {
  peek: () => null,
  cancel: () => {},
  answer: () => false,
  clear: () => {},
} as unknown as WebSocketQuestionBridge;
const coreStub = { completion: undefined } as unknown as CoreContext;

function stubRegistry(): any {
  return {
    get: () => undefined,
    list: () => [],
    size: 0,
    createChannel: () => ({}),
    removeChannel: () => {},
    sendTaskSnapshot: () => {},
    broadcast: () => {},
    broadcastExcept: () => {},
    getSessionManager: () => ({ isSessionRunning: () => false }),
    getTaskManager: () => null,
    sttEnabled: false,
    toolExecLabel: () => "inline",
  } as unknown as any;
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

async function send(msg: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  const ws = createWsMockWs();
  await routeMessage(ws, msg as any, stubRegistry(), undefined, bridgeStub, coreStub);
  await flush();
  return ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
}

/** Write an N-turn log: per turn input, llm (+ one bookkeeping row). Two
 *  countable messages per turn: [session_start, (input, llm, session_start)*N]. */
function writeTurnLog(logId: string, n: number, contentTag = "q"): void {
  const lines: string[] = [];
  let t = 0;
  const ts = () => new Date(Date.parse("2024-01-01T00:00:00Z") + t++ * 1000).toISOString();
  lines.push(JSON.stringify({ ts: ts(), session_id: logId, source: LOG_SOURCE.SESSION_START, content: "" }));
  for (let i = 0; i < n; i++) {
    lines.push(JSON.stringify({ ts: ts(), session_id: logId, source: LOG_SOURCE.INPUT, content: `${contentTag}${i}` }));
    lines.push(JSON.stringify({ ts: ts(), session_id: logId, source: LOG_SOURCE.LLM, content: `a${i}` }));
    lines.push(JSON.stringify({ ts: ts(), session_id: logId, source: LOG_SOURCE.SESSION_START, content: "" }));
  }
  writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");
}

const wireCountable = (entries: Array<Record<string, unknown>>): number =>
  entries.filter((e) => e.source === "input" || e.source === "prompt" || e.source === "llm").length;

beforeAll(() => {
  process.env.HOTDOG_SESSIONS_DIR = SESSIONS_DIR;
});

afterAll(() => {
  delete process.env.HOTDOG_SESSIONS_DIR;
  try { rmSync(SESSIONS_DIR, { recursive: true, force: true }); } catch {}
});

describe("viewLog ships the trailing window", () => {
  it("a log that fits the window ships everything with NEITHER additive field", async () => {
    // 4 countable messages: well inside the K=5 window.
    writeTurnLog("fits", 2);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "fits" });
    expect(viewed!.type).toBe(S2C.LOG_VIEWED);
    expect(viewed!.hasOlder).toBeUndefined();
    expect(viewed!.oldestIndex).toBeUndefined();
    // Everything ships: the only INPUT entries are all present.
    const inputs = (viewed!.entries as Array<Record<string, unknown>>).filter((e) => e.source === "input");
    expect(inputs).toHaveLength(2);
  });

  it("a bigger log ships the last K MESSAGES with oldestIndex/hasOlder", async () => {
    // [session_start, (input, llm, session_start)*10]: 20 countable. The
    // 5th-from-last message is llm a7 at index 23: the window opens
    // MID-TURN (a7 rides with its trailing turns).
    writeTurnLog("big", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "big" });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    expect(viewed!.hasOlder).toBe(true);
    expect(viewed!.oldestIndex).toBe(23);
    expect(entries[0]!.source).toBe("llm");
    expect(entries[0]!.content).toBe("a7");
    expect(wireCountable(entries)).toBe(HISTORY_WINDOW_MESSAGES);
    // a7, q8, a8, q9, a9 (+ the bookkeeping rows between them ride).
    const users = entries.filter((e) => e.source === "input").map((e) => e.content);
    expect(users).toEqual(["q8", "q9"]);
    // oldestIndex is the index in the (epoch) log read, and the entry there
    // is exactly the first shipped one: a page ending at oldestIndex+1
    // lands its LAST entry right on the window head.
    const oldestIndex = viewed!.oldestIndex as number;
    const all = await send({ type: C2S.LOAD_OLDER, requestId: 1, logId: "big", olderThan: oldestIndex + 1 });
    const page = all[0]!;
    expect((page.entries as Array<Record<string, unknown>>).pop()).toEqual(entries[0]);
  });

  it("keeps a leading spawn marker without repeating it on older pages", async () => {
    const logId = "spawn-window";
    const lines = [
      JSON.stringify({
        ts: "2024-01-01T00:00:00Z",
        session_id: logId,
        source: LOG_SOURCE.SESSION_MARKER,
        content: "",
        origin_kind: "cron",
        task: "nightly",
        slot_ms: 1,
        slot: "2024-01-01 00:00",
      }),
      ...Array.from({ length: 6 }, (_, i) =>
        JSON.stringify({
          ts: `2024-01-01T00:00:0${i + 1}Z`,
          session_id: logId,
          source: LOG_SOURCE.INPUT,
          content: `message ${i}`,
        }),
      ),
    ];
    writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");

    const [viewed] = await send({ type: C2S.VIEW_LOG, logId });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    expect(entries[0]).toMatchObject({ source: LOG_SOURCE.SESSION_MARKER, entryIndex: 0 });
    expect(entries[1]).toMatchObject({ entryIndex: 2 });
    expect(wireCountable(entries)).toBe(HISTORY_WINDOW_MESSAGES);

    const [page] = await send({
      type: C2S.LOAD_OLDER,
      requestId: 991,
      logId,
      olderThan: viewed!.oldestIndex,
    });
    const older = page!.entries as Array<Record<string, unknown>>;
    expect(older.some((entry) => entry.source === LOG_SOURCE.SESSION_MARKER)).toBe(false);
    expect(older[0]).toMatchObject({ source: LOG_SOURCE.INPUT, entryIndex: 1 });
  });

  it("windowed pages carry no image payloads (ruling C: honest stub, zero base64)", async () => {
    // Every history image ships a stub (over-cap or not): the page is
    // byte-honest and the fetch path answers the cap
    // (websocket-log-image-stubs.test.ts).
    const lines = [
      JSON.stringify({ ts: "2024-01-01T00:00:00Z", session_id: "caps", source: LOG_SOURCE.INPUT, content: "look" }),
      JSON.stringify({
        ts: "2024-01-01T00:00:01Z",
        session_id: "caps",
        source: LOG_SOURCE.INPUT,
        content: "pic",
        images: [{ mimeType: "image/png", data: "A".repeat(9 * 1024 * 1024) }],
      }),
    ];
    writeFileSync(join(SESSIONS_DIR, "caps.jsonl"), lines.join("\n") + "\n");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "caps" });
    const withImg = (viewed!.entries as Array<Record<string, unknown>>).find((e) => e.images);
    const img = (withImg!.images as Array<Record<string, unknown>>)[0]!;
    expect(img.omitted).toBe(true);
    expect(img.bytes).toBe(9 * 1024 * 1024);
    expect(img.data).toBeUndefined();
    // The serialized page never grows near the payload size.
    expect(JSON.stringify(viewed!).length).toBeLessThan(2_000);
  });
});

describe("loadOlder pages backwards through the same seam", () => {
  it("round trip: requestId-correlated page, then hasOlder flips false at the beginning", async () => {
    writeTurnLog("page", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "page" });
    const oldest = viewed!.oldestIndex as number; // 23
    const replies = await send({
      type: C2S.LOAD_OLDER, requestId: 77, logId: "page", olderThan: oldest, pageSize: MAX_HISTORY_PAGE_MESSAGES,
    });
    const result = replies.find((m) => m.type === S2C.LOAD_OLDER_RESULT)!;
    expect(result.requestId).toBe(77);
    expect(result.logId).toBe("page");
    const entries = result.entries as Array<Record<string, unknown>>;
    // The 15 remaining messages (<= MAX) ride, whole, ending right above the
    // held window head -- leading session_start bookkeeping included (the
    // page is the raw epoch slice [start, olderThan); start is 0 because
    // nothing countable sits below the K-th-from-last message of the range).
    expect(entries[0]!.source).toBe("session_start");
    expect(entries[entries.length - 1]!.content).toBe("q7");
    expect(result.oldestIndex).toBe(0);
    expect(result.hasOlder).toBe(false);
    // The epoch truth: a second page cannot exist (olderThan 0 refuses).
    const refusals = await send({ type: C2S.LOAD_OLDER, requestId: 78, logId: "page", olderThan: result.oldestIndex });
    const refusal = refusals.find((m) => m.type === S2C.LOAD_OLDER_RESULT)!;
    expect(refusal.requestId).toBe(78);
    expect(refusal.entries).toBeUndefined();
  });

  it("window + every page == the full epoch, entry for entry (a search match is always reachable)", async () => {
    writeTurnLog("deep-link", 20);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "deep-link" });
    let cursor = viewed!.oldestIndex as number;
    let hasOlder = viewed!.hasOlder === true;
    const collected = [...(viewed!.entries as Array<Record<string, unknown>>)];
    let guard = 0;
    while (hasOlder && guard++ < 50) {
      const [result] = await send({ type: C2S.LOAD_OLDER, requestId: 100 + guard, logId: "deep-link", olderThan: cursor });
      expect(result!.type).toBe(S2C.LOAD_OLDER_RESULT);
      expect(result!.error).toBeUndefined();
      // Every page carries at most K countable messages; a hasOlder-true
      // page carries exactly K (the seam cuts at the K-th-from-last one).
      const pageCount = wireCountable(result!.entries as Array<Record<string, unknown>>);
      expect(pageCount).toBeLessThanOrEqual(HISTORY_WINDOW_MESSAGES);
      if (result!.hasOlder === true) expect(pageCount).toBe(HISTORY_WINDOW_MESSAGES);
      expect(result!.oldestIndex as number).toBeLessThan(cursor); // strictly progressing
      collected.unshift(...(result!.entries as Array<Record<string, unknown>>));
      cursor = result!.oldestIndex as number;
      hasOlder = result!.hasOlder === true;
    }
    expect(hasOlder).toBe(false);
    // No gaps, no overlaps, log order: the loop delivers EVERY epoch entry
    // byte-for-byte (deep-linked search matches page into view through this
    // same seam).
    const raw = readFileSync(join(SESSIONS_DIR, "deep-link.jsonl"), "utf-8")
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(JSON.stringify(collected)).toBe(JSON.stringify(raw));
    const inputs = collected.filter((e) => e.source === "input").map((e) => e.content);
    expect(inputs).toEqual(Array.from({ length: 20 }, (_, i) => `q${i}`));
  });

  it("pageSize is honored (and clamped)", async () => {
    writeTurnLog("sizes", 40);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sizes" });
    const [result] = await send({
      type: C2S.LOAD_OLDER, requestId: 5, logId: "sizes", olderThan: viewed!.oldestIndex, pageSize: 2,
    });
    const entries = result!.entries as Array<Record<string, unknown>>;
    // 2 countable messages per page (baggage rides: a session_start row sits
    // between the two).
    expect(wireCountable(entries)).toBe(2);
    expect(result!.hasOlder).toBe(true);
    // Beyond the cap: the request clamps to MAX_HISTORY_PAGE_MESSAGES, and
    // the older history is STILL there below (hasOlder stays honest).
    const [clamped] = await send({
      type: C2S.LOAD_OLDER, requestId: 6, logId: "sizes", olderThan: viewed!.oldestIndex, pageSize: 10_000,
    });
    expect(wireCountable(clamped!.entries as Array<Record<string, unknown>>)).toBe(MAX_HISTORY_PAGE_MESSAGES);
    expect(clamped!.hasOlder).toBe(true);
  });

  it("honest refusals ride the correlated reply: bad index, unknown log, missing fields", async () => {
    writeTurnLog("refuse", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "refuse" });
    const oldest = viewed!.oldestIndex as number;

    const beyond = await send({ type: C2S.LOAD_OLDER, requestId: 1, logId: "refuse", olderThan: 99999 });
    expect(beyond[0]!.type).toBe(S2C.LOAD_OLDER_RESULT);
    expect(beyond[0]!.requestId).toBe(1);
    expect(typeof beyond[0]!.error).toBe("string");
    expect(beyond[0]!.entries).toBeUndefined();

    const zero = await send({ type: C2S.LOAD_OLDER, requestId: 2, logId: "refuse", olderThan: 0 });
    expect(zero[0]!.requestId).toBe(2);
    expect(zero[0]!.error).toBeDefined();

    const notIndex = await send({ type: C2S.LOAD_OLDER, requestId: 3, logId: "refuse", olderThan: "5" });
    expect(notIndex[0]!.requestId).toBe(3);
    expect(notIndex[0]!.error).toBeDefined();

    const unknown = await send({ type: C2S.LOAD_OLDER, requestId: 4, logId: "no-such-log", olderThan: 3 });
    expect(unknown[0]!.requestId).toBe(4);
    expect(unknown[0]!.error).toBeDefined();

    const noId = await send({ type: C2S.LOAD_OLDER, requestId: 5, olderThan: 3 });
    expect(noId[0]!.requestId).toBe(5);
    expect(noId[0]!.error).toBeDefined();

    // The valid page still works next to the garbage.
    const ok = await send({ type: C2S.LOAD_OLDER, requestId: 6, logId: "refuse", olderThan: oldest });
    expect(ok[0]!.error).toBeUndefined();
    expect(ok[0]!.entries).toBeDefined();
  });

  it("sessionId names a live-ish log through the same seam (one id space)", async () => {
    writeTurnLog("via-session", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "via-session" });
    const [result] = await send({
      type: C2S.LOAD_OLDER, requestId: 9, sessionId: "via-session", olderThan: viewed!.oldestIndex,
    });
    expect(result!.error).toBeUndefined();
    expect(result!.logId).toBe("via-session");
    expect((result!.entries as unknown[]).length).toBeGreaterThan(0);
  });
});

describe("windowing never moves the sidebar counts", () => {
  it("listLogs reports the durable count for a log whose VIEW was windowed", async () => {
    writeTurnLog("counts", 20);
    await send({ type: C2S.VIEW_LOG, logId: "counts" }); // window the view
    const [listed] = await send({ type: C2S.LIST_LOGS });
    const row = (listed!.logs as Array<Record<string, unknown>>).find((l) => l.id === "counts");
    // The durable truth: 20 inputs + 20 llm records count; the window is a
    // view, not a count (webui-count-parity doctrine). Same unit -- the
    // window pages over these very messages.
    expect(row!.messageCount).toBe(40);
  });
});

// ── epoch token: a mid-socket RESET must not page a stale index ─────────────
// /rewind, /undo and /clear are dispatched to the LIVE agent (only /fork is
// intercepted): they append RESET + re-emitted history and send the attached
// socket nothing that re-attaches or re-attests. Once the epoch regrows past
// the held oldestIndex, the old coordinate means a DIFFERENT entry -- the
// attestation's epochToken (full-log epochStartIndex) is echoed on loadOlder
// and a mismatch refuses with code "epoch_moved" instead of serving a page
// that duplicates the on-screen head. The token machinery is ORTHOGONAL to
// the window grammar: it guards index validity, not where the cut lands.

describe("epoch token guards stale indexes", () => {
  it("windowed logViewed attests epochToken = the epoch start (0 with no RESET)", async () => {
    writeTurnLog("tok-attest", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "tok-attest" });
    expect(viewed!.oldestIndex).toBe(23); // the held window head (llm a7)
    expect(viewed!.epochToken).toBe(0);
  });

  it("RESET + kept history + regrowth past the head: stale token refuses, fresh attestation pages on", async () => {
    writeTurnLog("tok-undo", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "tok-undo" });
    const oldest = viewed!.oldestIndex as number; // 23
    const token = viewed!.epochToken as number; // 0
    expect(oldest).toBe(23);

    // Emulate a live /undo: the log APPENDS a RESET, the kept turns (q0..q8)
    // re-appear below the marker, and two fresh turns regrow the epoch past
    // the held index (epoch-relative 23 lands INSIDE the re-emitted kept
    // history -- a row the client already shows -- while the true older
    // history sits at different coordinates).
    const kept = [
      { source: LOG_SOURCE.SESSION_START, content: "" },
      ...[...Array(9).keys()].flatMap((i) => [
        { source: LOG_SOURCE.INPUT, content: `q${i}` },
        { source: LOG_SOURCE.LLM, content: `a${i}` },
        { source: LOG_SOURCE.SESSION_START, content: "" },
      ]),
    ];
    const appended = [
      { source: LOG_SOURCE.RESET, content: "" },
      ...kept.slice(1), // re-emitted kept history (input/llm/bookkeeping)
      { source: LOG_SOURCE.INPUT, content: "new1" },
      { source: LOG_SOURCE.LLM, content: "n1" },
      { source: LOG_SOURCE.INPUT, content: "new2" },
      { source: LOG_SOURCE.LLM, content: "n2" },
    ];
    const path = join(SESSIONS_DIR, "tok-undo.jsonl");
    const original = readFileSync(path, "utf-8").trimEnd().split("\n");
    const lines = [...original, ...appended.map((e) => JSON.stringify({ ts: "2024-02-01T00:00:00Z", session_id: "tok-undo", ...e }))];
    writeFileSync(path, lines.join("\n") + "\n");
    // Sanity: the epoch really moved (original 31 lines + the RESET line =
    // 32) and really regrew past the held index (epoch 31 long).
    expect(lines.length).toBe(31 + 1 + 27 + 4);

    // The held window's request: REFUSED, correlated, no entries.
    const stale = await send({
      type: C2S.LOAD_OLDER, requestId: 11, logId: "tok-undo", olderThan: oldest, epochToken: token,
    });
    const refusal = stale.find((m) => m.type === S2C.LOAD_OLDER_RESULT)!;
    expect(refusal.requestId).toBe(11);
    expect(refusal.code).toBe("epoch_moved");
    expect(typeof refusal.error).toBe("string");
    expect(refusal.entries).toBeUndefined();

    // A fresh attestation after the rewrite: new token, paging resumes.
    const [viewed2] = await send({ type: C2S.VIEW_LOG, logId: "tok-undo" });
    expect(viewed2!.epochToken).toBe(32);
    expect(viewed2!.hasOlder).toBe(true);
    const ok = await send({
      type: C2S.LOAD_OLDER,
      requestId: 12,
      logId: "tok-undo",
      olderThan: viewed2!.oldestIndex,
      epochToken: viewed2!.epochToken,
    });
    expect(ok[0]!.error).toBeUndefined();
    expect(ok[0]!.code).toBeUndefined();
    expect(ok[0]!.epochToken).toBe(32);
    // The fresh page is aligned in the NEW epoch (a countable message first).
    const entries = ok[0]!.entries as Array<Record<string, unknown>>;
    expect(["input", "prompt", "llm"]).toContain(entries[0]!.source as string);
    expect(wireCountable(entries)).toBe(HISTORY_WINDOW_MESSAGES);
  });

  it("pure appends never move the token (paging keeps working across new turns)", async () => {
    writeTurnLog("tok-append", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "tok-append" });
    const path = join(SESSIONS_DIR, "tok-append.jsonl");
    const append = (e: Record<string, unknown>) =>
      appendFileSync(path, JSON.stringify({ ts: "2024-02-01T00:00:00Z", session_id: "tok-append", ...e }) + "\n");
    append({ source: LOG_SOURCE.INPUT, content: "q10" });
    append({ source: LOG_SOURCE.LLM, content: "a10" });
    const res = await send({
      type: C2S.LOAD_OLDER,
      requestId: 21,
      logId: "tok-append",
      olderThan: viewed!.oldestIndex,
      epochToken: viewed!.epochToken,
    });
    expect(res[0]!.error).toBeUndefined();
    expect(res[0]!.epochToken).toBe(0);
  });

  it("a tokenless request (pre-token client) keeps the pre-token behavior", async () => {
    writeTurnLog("tok-none", 10);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "tok-none" });
    const res = await send({ type: C2S.LOAD_OLDER, requestId: 31, logId: "tok-none", olderThan: viewed!.oldestIndex });
    expect(res[0]!.error).toBeUndefined();
    expect(res[0]!.entries).toBeDefined();
  });
});
// ── Sub-sessions: a view addressed by FULL-LOG index ────────────────────────
// A session is not one flat conversation: RESET entries and compaction
// checkpoints cut it into sub-sessions, and the default read hides every one
// but the last. `viewLog`'s additive `atIndex` addresses a FULL-LOG entry --
// the coordinate the image stubs and the replay cursor already use -- so a
// link can name a message inside a PRIOR sub-session, and the page it gets is
// that sub-session's window ENDING at the named entry. `loadOlder`'s additive
// `atIndex` pages the same space; the epoch-relative `olderThan` path above is
// untouched for every view that did not ask for a position.

/** The owner's fixture, with countable messages so the window seam has work:
 *  [session_start, a-0, b-0, CHECKPOINT, audit-compaction, a-1, b-1, RESET,
 *  a-2, b-2]. Sub-sessions start at 0, 3 and 8 (full-log). */
function writeSubSessionLog(logId: string): void {
  const lines: string[] = [];
  let t = 0;
  const ts = () => new Date(Date.parse("2024-01-01T00:00:00Z") + t++ * 1000).toISOString();
  const row = (source: string, content: string, extra: Record<string, unknown> = {}) =>
    lines.push(JSON.stringify({ ts: ts(), session_id: logId, source, content, ...extra }));
  row(LOG_SOURCE.SESSION_START, ""); // 0
  row(LOG_SOURCE.INPUT, "a-0"); // 1
  row(LOG_SOURCE.LLM, "b-0"); // 2
  row(LOG_SOURCE.COMPACTION, "", { checkpoint: true }); // 3  boundary
  row(LOG_SOURCE.COMPACTION, "audit only", {}); // 4  NOT a boundary
  row(LOG_SOURCE.INPUT, "a-1"); // 5
  row(LOG_SOURCE.LLM, "b-1"); // 6
  row(LOG_SOURCE.RESET, ""); // 7  boundary
  row(LOG_SOURCE.INPUT, "a-2"); // 8
  row(LOG_SOURCE.LLM, "b-2"); // 9
  writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");
}

const contents = (entries: Array<Record<string, unknown>>): unknown[] => entries.map((e) => e.content);

describe("viewLog atIndex: a sub-session view", () => {
  it("the default view still hides every prior sub-session (no regression)", async () => {
    writeSubSessionLog("sub-default");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sub-default" });
    // The epoch view: everything AFTER the RESET (the marker delimits).
    expect(contents(viewed!.entries as Array<Record<string, unknown>>)).toEqual(["a-2", "b-2"]);
  });

  it("a link into the middle sub-session resolves to THAT sub-session's entries", async () => {
    writeSubSessionLog("sub-mid");
    // Entry 6 lives in the sub-session that starts at the checkpoint (3).
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sub-mid", atIndex: 6 });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    // The checkpoint marker leads its sub-session; the audit-only compaction
    // below it is NOT a boundary, so it rides with its neighbours.
    expect(contents(entries)).toEqual(["", "audit only", "a-1", "b-1"]);
    // Full-log coordinate: the page's oldest entry is line 3 of the file.
    expect(viewed!.oldestIndex).toBe(3);
    // The anchored entry is ON the page (the page ENDS at it).
    expect(entries[entries.length - 1]!.content).toBe("b-1");
    expect(viewed!.hasOlder).toBe(false); // attested either way; nothing older here
  });

  it("a link into the FIRST sub-session works, and the last one still does", async () => {
    writeSubSessionLog("sub-ends");
    const [first] = await send({ type: C2S.VIEW_LOG, logId: "sub-ends", atIndex: 2 });
    expect(contents(first!.entries as Array<Record<string, unknown>>)).toEqual(["", "a-0", "b-0"]);
    expect(first!.oldestIndex).toBe(0);
    const [last] = await send({ type: C2S.VIEW_LOG, logId: "sub-ends", atIndex: 9 });
    expect(contents(last!.entries as Array<Record<string, unknown>>)).toEqual(["a-2", "b-2"]);
    expect(last!.oldestIndex).toBe(8);
  });

  it("a view never crosses a boundary: paging older stops at the sub-session head", async () => {
    writeSubSessionLog("sub-paging");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sub-paging", atIndex: 6 });
    const [page] = await send({ type: C2S.LOAD_OLDER, requestId: 1, logId: "sub-paging", atIndex: viewed!.oldestIndex as number });
    expect(page!.type).toBe(S2C.LOAD_OLDER_RESULT);
    expect(typeof page!.error).toBe("string"); // nothing older inside this sub-session
  });

  it("a big sub-session pages backwards in FULL-LOG space, entry for entry", async () => {
    const logId = "sub-deep";
    const lines: string[] = [];
    const ts = (i: number) => new Date(Date.parse("2024-01-01T00:00:00Z") + i * 1000).toISOString();
    lines.push(JSON.stringify({ ts: ts(0), session_id: logId, source: LOG_SOURCE.RESET, content: "" }));
    for (let i = 0; i < 12; i++) {
      lines.push(JSON.stringify({ ts: ts(i + 1), session_id: logId, source: LOG_SOURCE.INPUT, content: `q${i}` }));
      lines.push(JSON.stringify({ ts: ts(i + 1), session_id: logId, source: LOG_SOURCE.LLM, content: `a${i}` }));
    }
    // A second era on top, so the deep sub-session is a PRIOR one.
    lines.push(JSON.stringify({ ts: ts(40), session_id: logId, source: LOG_SOURCE.RESET, content: "" }));
    lines.push(JSON.stringify({ ts: ts(41), session_id: logId, source: LOG_SOURCE.INPUT, content: "now" }));
    writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");

    const [viewed] = await send({ type: C2S.VIEW_LOG, logId, atIndex: 25 });
    const collected = [...(viewed!.entries as Array<Record<string, unknown>>)];
    let cursor = viewed!.oldestIndex as number;
    let hasOlder = viewed!.hasOlder === true;
    let guard = 0;
    while (hasOlder && guard++ < 20) {
      const [page] = await send({ type: C2S.LOAD_OLDER, requestId: 100 + guard, logId, atIndex: cursor });
      expect(page!.error).toBeUndefined();
      expect(page!.oldestIndex as number).toBeLessThan(cursor);
      collected.unshift(...(page!.entries as Array<Record<string, unknown>>));
      cursor = page!.oldestIndex as number;
      hasOlder = page!.hasOlder === true;
    }
    expect(hasOlder).toBe(false);
    // The walk landed exactly on the sub-session's own entries: it starts at
    // line 1 (below the leading RESET) and never reaches the RESET at line 25.
    expect((collected[0]!.content as string)).toBe("q0");
    expect(collected.filter((e) => e.source === "input").map((e) => e.content)).toContain("q0");
    expect(collected.some((e) => e.content === "now")).toBe(false);
  });

  it("a hostile or stale index refuses honestly, and the log still opens", async () => {
    writeSubSessionLog("sub-bad");
    const beyond = await send({ type: C2S.VIEW_LOG, logId: "sub-bad", atIndex: 99 });
    expect(beyond[0]!.type).toBe(S2C.ERROR);
    expect(typeof beyond[0]!.message).toBe("string");
    const negative = await send({ type: C2S.VIEW_LOG, logId: "sub-bad", atIndex: -1 });
    expect(negative[0]!.type).toBe(S2C.ERROR);
    const fractional = await send({ type: C2S.VIEW_LOG, logId: "sub-bad", atIndex: 1.5 });
    expect(fractional[0]!.type).toBe(S2C.ERROR);
    // Garbage costs the request, not the log.
    const ok = await send({ type: C2S.VIEW_LOG, logId: "sub-bad" });
    expect(ok[0]!.type).toBe(S2C.LOG_VIEWED);
  });

  it("loadOlder atIndex refuses what olderThan would (an untrusted number)", async () => {
    writeSubSessionLog("sub-bad2");
    const beyond = await send({ type: C2S.LOAD_OLDER, requestId: 3, logId: "sub-bad2", atIndex: 99 });
    expect(beyond[0]!.error).toBeDefined();
    const zero = await send({ type: C2S.LOAD_OLDER, requestId: 4, logId: "sub-bad2", atIndex: 0 });
    expect(zero[0]!.error).toBeDefined();
    const text = await send({ type: C2S.LOAD_OLDER, requestId: 5, logId: "sub-bad2", atIndex: "6" });
    expect(text[0]!.error).toBeDefined();
  });
});

describe("spawn markers in position views", () => {
  const marker = (logId: string, ts: string, sessionId = logId) => JSON.stringify({
    ts,
    session_id: sessionId,
    source: LOG_SOURCE.SESSION_MARKER,
    content: "",
    origin_kind: "cron",
    task: "nightly",
    slot_ms: 1,
    slot: "2024-01-01 00:00",
  });
  const input = (logId: string, content: string, i: number) => JSON.stringify({
    ts: new Date(Date.parse("2024-01-01T00:00:00Z") + i * 1000).toISOString(),
    session_id: logId,
    source: LOG_SOURCE.INPUT,
    content,
  });

  it("finds an earlier valid marker across a checkpoint compaction boundary", async () => {
    const logId = "spawn-checkpoint";
    const lines = [
      marker(logId, "2024-01-01T00:00:00Z"),
      input(logId, "before", 1),
      JSON.stringify({ ts: "2024-01-01T00:00:02Z", session_id: logId, source: LOG_SOURCE.COMPACTION, content: "", checkpoint: true }),
      ...Array.from({ length: 7 }, (_, i) => input(logId, `m${i}`, i + 3)),
    ];
    writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId, atIndex: 9 });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    expect(entries[0]).toMatchObject({ source: LOG_SOURCE.SESSION_MARKER, entryIndex: 0 });
    expect(entries.filter((entry) => entry.source === LOG_SOURCE.SESSION_MARKER)).toHaveLength(1);
    expect(entries[entries.length - 1]!.content).toBe("m6");
  });

  it("does not carry a marker across a RESET epoch boundary", async () => {
    const logId = "spawn-reset-position";
    const lines = [
      marker(logId, "2024-01-01T00:00:00Z"),
      input(logId, "before", 1),
      JSON.stringify({ ts: "2024-01-01T00:00:02Z", session_id: logId, source: LOG_SOURCE.RESET, content: "" }),
      marker(logId, "2024-01-01T00:00:03Z"),
      ...Array.from({ length: 6 }, (_, i) => input(logId, `m${i}`, i + 4)),
    ];
    writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId, atIndex: 9 });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    expect(entries[0]).toMatchObject({ source: LOG_SOURCE.SESSION_MARKER, entryIndex: 3 });
    expect(entries.some((entry) => entry.entryIndex === 0)).toBe(false);
  });

  it("filters a marker whose session id does not match the viewed log", async () => {
    const logId = "spawn-wrong-view";
    const lines = [
      marker(logId, "2024-01-01T00:00:00Z", "another-session"),
      ...Array.from({ length: 6 }, (_, i) => input(logId, `m${i}`, i + 1)),
    ];
    writeFileSync(join(SESSIONS_DIR, `${logId}.jsonl`), lines.join("\n") + "\n");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId });
    const entries = viewed!.entries as Array<Record<string, unknown>>;
    expect(entries.some((entry) => entry.source === LOG_SOURCE.SESSION_MARKER)).toBe(false);
    expect(entries.length).toBeGreaterThan(0);
  });
});

describe("sub-session attestation", () => {
  it("logViewed names the sub-sessions when there is more than one", async () => {
    writeSubSessionLog("sub-attest");
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sub-attest" });
    expect(viewed!.subSessions).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 8 },
      { start: 8, end: 10 },
    ]);
  });

  it("a single-sub-session log attests nothing (the wire stays byte-identical)", async () => {
    writeTurnLog("sub-flat", 2);
    const [viewed] = await send({ type: C2S.VIEW_LOG, logId: "sub-flat" });
    expect(viewed!.subSessions).toBeUndefined();
  });

  // The client-side suites EMIT `subSessions` by hand, so they pin the
  // handling and never the producer. This drives the real attach path and
  // reads the frame a live session actually puts on the wire.
  it("the live attach's sessionCreated carries the eras", async () => {
    writeSubSessionLog("sub-live");
    const registry = new SessionRegistry({
      buildAgent: async (config: { sessionId?: string }) =>
        makeWsMockAgent({ sessionId: config.sessionId || "sub-live" }),
      toolExecResolved: { toolExec: "inline", execFence: "probe" },
    });
    const ws = createWsMockWs();
    await attachResumedSession(ws, registry, bridgeStub, "sub-live", 0, false);
    const frames = ws.messages.map((m) => JSON.parse(m) as Record<string, unknown>);
    const created = frames.find((f) => f.type === S2C.SESSION_CREATED)!;
    expect(created.sessionId).toBe("sub-live");
    // The same FULL-LOG ranges viewLog attests for this log.
    expect(created.subSessions).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 8 },
      { start: 8, end: 10 },
    ]);
  });
});