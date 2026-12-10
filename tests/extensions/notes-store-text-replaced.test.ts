// notes-store $N$ lever: the live text-correction emit conditions. The lever
// mutates response.fullText AFTER the stream emitted the raw markers, so the
// hook emits `assistant_text_replaced` (the final text) exactly when the
// scanner actually changed the text -- live UIs replace the streamed body,
// the copy source, with it. Same fixture discipline as notes-store-expand
// .test.ts: HOTDOG_DATA_DIR pinned to a fresh temp dir, the real PROVIDER
//_RESPONSE hook driven directly, no core double, no mock.module.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolContext } from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import { OUTPUT_EVENT, EVENT_NAME_MAP } from "@core/context/output.ts";
import type { StreamResult } from "@core/llm-client/stream-processor.ts";
import { create as createNotesStore } from "@experimental/notes-store/index.ts";
import { NotesStoreRegistry } from "@experimental/notes-store/store.ts";
import { NoteTool } from "@experimental/notes-store/tools.ts";

const savedDataDir = process.env.HOTDOG_DATA_DIR;
let dataRoot = "";

beforeAll(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "hotdog-notes-replaced-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

/** Build a marker literally: `$N$(key)$N$`. */
function marker(key: string): string {
  return "$N$(" + key + ")$N$";
}

function streamResult(opts: { fullText?: string; toolArgs?: string[] } = {}): StreamResult {
  return {
    fullText: opts.fullText ?? "",
    fullReasoning: null,
    finalToolCalls: (opts.toolArgs ?? []).map((args, i) => ({
      id: `call_${i}`,
      type: "function",
      function: { name: `tool_${i}`, arguments: args },
    })),
    usage: null,
    finishReason: "stop",
  };
}

interface Emitted {
  name: string;
  data: Record<string, unknown>;
}

/** A capturing agent: emitOutput records every event instead of emitting. */
function captureAgent(sessionId: string): { agent: Record<string, unknown>; emitted: Emitted[] } {
  const emitted: Emitted[] = [];
  return {
    emitted,
    agent: {
      sessionId,
      cancelled: false,
      emitOutput: (name: string, data: Record<string, unknown>) => {
        emitted.push({ name, data });
      },
    },
  };
}

async function runHandler(
  response: StreamResult,
  agent: Record<string, unknown>,
): Promise<unknown> {
  const inst = createNotesStore({} as never);
  const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
    HOOKS.PROVIDER_RESPONSE
  ]!;
  return handler({ response, modelConfig: {}, agent });
}

async function seed(sessionId: string, entries: Array<[string, string]>): Promise<void> {
  const note = new NoteTool(new NotesStoreRegistry());
  const ctx = new ToolContext();
  ctx.set("agent", { sessionId });
  for (const [key, value] of entries) {
    const stored = await note.execute(JSON.stringify({ key, value }), ctx);
    expect(stored.isOk()).toBe(true);
  }
}

describe("assistant_text_replaced -- the event name is registered", () => {
  it("EVENT_NAME_MAP maps assistant_text_replaced to the output event", () => {
    // emitOutput's sink leg dies silently on an unmapped name: the map entry
    // is load-bearing, pinned here so a rename cannot strand the emit.
    expect(EVENT_NAME_MAP.assistant_text_replaced).toBe(OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED);
  });
});

describe("notes-store lever -- correction emit conditions", () => {
  it("text changed: one event carrying the FINAL text (== response.fullText)", async () => {
    await seed("s-replaced-ok", [["greeting", "hello there"]]);
    const response = streamResult({ fullText: "Say " + marker("greeting") + " now." });
    const { agent, emitted } = captureAgent("s-replaced-ok");
    const verdict = await runHandler(response, agent);
    expect(verdict).toBeUndefined();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.name).toBe("assistant_text_replaced");
    expect(emitted[0]!.data.content).toBe("Say hello there now.");
    // The event carries the same bytes the log will hold.
    expect(emitted[0]!.data.content).toBe(response.fullText);
  });

  it("no markers: no event", async () => {
    const response = streamResult({ fullText: "plain text, " + "$N$" + " and $NX$(a)$N$" });
    const { agent, emitted } = captureAgent("s-replaced-none");
    await runHandler(response, agent);
    expect(emitted).toHaveLength(0);
  });

  it("markers with only undefined keys: text unchanged, no event", async () => {
    // Every span stays verbatim (the scanner changed nothing), so the live
    // row already shows the truth: no correction.
    const response = streamResult({ fullText: "use " + marker("ghost") + " now." });
    const { agent, emitted } = captureAgent("s-replaced-ghost");
    const verdict = (await runHandler(response, agent)) as {
      refuseToolCalls?: { reason: string };
    };
    expect(verdict!.refuseToolCalls).toBeDefined();
    expect(emitted).toHaveLength(0);
    expect(response.fullText).toBe("use " + marker("ghost") + " now.");
  });

  it("a consumed escape-hatch backslash IS a change: event fires", async () => {
    // `\$N$(a)$N$` outputs the literal marker, backslash consumed: the
    // streamed text differs from the final one, so the correction rides.
    await seed("s-replaced-esc", [["a", "unused"]]);
    const response = streamResult({ fullText: "\\$N$(a)$N$" });
    const { agent, emitted } = captureAgent("s-replaced-esc");
    await runHandler(response, agent);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.data.content).toBe("$N$(a)$N$");
    expect(response.fullText).toBe("$N$(a)$N$");
  });

  it("tool-arguments-only change (fullText untouched): no event", async () => {
    // The correction replaces the VISIBLE assistant body; argument JSON is
    // not the streamed text, so its expansion emits nothing.
    await seed("s-replaced-args", [["path", "/tmp/x"]]);
    const response = streamResult({
      fullText: "call the tool",
      toolArgs: ['{"path": "' + marker("path") + '"}'],
    });
    const { agent, emitted } = captureAgent("s-replaced-args");
    await runHandler(response, agent);
    expect(emitted).toHaveLength(0);
  });

  it("a refusal still emits the correction when defined keys expanded", async () => {
    // The refusal path only skips TOOL execution -- the (partly expanded)
    // text still becomes the assistant message, so the live correction
    // must fire before the refusal verdict is returned.
    await seed("s-replaced-mixed", [["known", "V"]]);
    const response = streamResult({
      fullText: "use " + marker("ghost") + " and " + marker("known"),
    });
    const { agent, emitted } = captureAgent("s-replaced-mixed");
    const verdict = (await runHandler(response, agent)) as {
      refuseToolCalls?: { reason: string };
    };
    expect(verdict!.refuseToolCalls).toBeDefined();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.data.content).toBe("use " + marker("ghost") + " and V");
  });

  it("an agent without emitOutput (hand-built stub) does not crash", async () => {
    // The user-gate guard idiom: the method's absence is tolerated -- the
    // expansion still lands, only the live correction cannot ride.
    await seed("s-replaced-stub", [["greeting", "hello there"]]);
    const response = streamResult({ fullText: "Say " + marker("greeting") + " now." });
    const verdict = await runHandler(response, { sessionId: "s-replaced-stub", cancelled: false });
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe("Say hello there now.");
  });
});