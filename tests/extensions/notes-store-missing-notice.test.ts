// notes-store missing-key notice: a marker whose key holds no value is
// neither a refusal nor a log line. PROVIDER_RESPONSE parks the keys and the
// CONTEXT hook spends them as a harness system-notice on the model's next
// request -- the loop-detect deferral, because a harness message appended at
// response time would land between an assistant tool_calls block and its
// results, which 400s strict backends. Same fixture discipline as the sibling
// notes-store files: HOTDOG_DATA_DIR pinned to a fresh temp dir, the real
// hooks driven directly, no mock.module.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestCore, ToolContext } from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import type { StreamResult } from "@core/llm-client/stream-processor.ts";
import { create as createNotesStore } from "@experimental/notes-store/index.ts";
import { NotesStoreRegistry } from "@experimental/notes-store/store.ts";
import { NoteTool } from "@experimental/notes-store/tools.ts";

const savedDataDir = process.env.HOTDOG_DATA_DIR;
let dataRoot = "";

beforeAll(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "hotdog-notes-notice-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

/** Build a marker literally: `[-unpack-[key]-unpack-]`. */
function marker(key: string): string {
  return "[-unpack-[" + key + "]-unpack-]";
}

function response(fullText: string, toolArgs: string[] = []): StreamResult {
  return {
    fullText,
    fullReasoning: null,
    finalToolCalls: toolArgs.map((args, i) => ({
      id: `call_${i}`,
      type: "function",
      function: { name: `tool_${i}`, arguments: args },
    })),
    usage: null,
    finishReason: "stop",
  };
}

/** One instance per test: the parked keys live on the instance, and the
 *  CONTEXT pass has to be driven by the same one that parked them. */
function rig(sessionId: string, core: unknown = {}) {
  const inst = createNotesStore(core as never);
  const hooks = inst.hooks as Record<string, (p: never) => unknown>;
  const added: Array<Record<string, unknown>> = [];
  const agent = {
    sessionId,
    cancelled: false,
    emitOutput: () => {},
    addMessage: (msg: Record<string, unknown>) => {
      added.push(msg);
    },
  };
  return {
    added,
    respond: (res: StreamResult) =>
      (hooks[HOOKS.PROVIDER_RESPONSE] as (p: unknown) => Promise<unknown>)({
        response: res,
        modelConfig: {},
        agent,
      }),
    context: (messages: Array<Record<string, unknown>> = []) =>
      (hooks[HOOKS.CONTEXT] as (p: unknown) => { messages: Array<Record<string, unknown>> } | undefined)({
        messages,
        agent,
      }),
    replaced: () =>
      (hooks[HOOKS.CONTEXT_REPLACED] as (p: unknown) => unknown)({ agent, oldContext: [], newContext: [] }),
    ended: () => (hooks[HOOKS.SESSION_END] as (p: unknown) => unknown)({ sessionId }),
  };
}

async function seed(sessionId: string, entries: Array<[string, string]>): Promise<void> {
  const note = new NoteTool(new NotesStoreRegistry());
  const ctx = new ToolContext();
  ctx.set("agent", { sessionId });
  for (const [key, value] of entries) {
    expect((await note.execute(JSON.stringify({ key, value }), ctx)).isOk()).toBe(true);
  }
}

describe("missing-key notice -- delivery", () => {
  it("a response with an unstored key parks it; CONTEXT delivers a system-notice", async () => {
    const r = rig("s-notice-1");
    await r.respond(response("use " + marker("ghost") + " now."));
    // Nothing is appended at response time: that is the whole point of the
    // deferral (a message there wedges between tool calls and their results).
    expect(r.added).toHaveLength(0);

    const patched = r.context([{ role: "user", content: "hi" }]);
    expect(patched).toBeDefined();
    expect(patched!.messages).toHaveLength(2);
    const notice = patched!.messages[1]!;
    expect(notice.role).toBe("harness");
    expect(notice.source).toBe("harness");
    const part = (notice.content as Array<Record<string, string>>)[0]!;
    expect(part.type).toBe("system-notice");
    expect(part.text).toContain('"ghost"');
    expect(part.text).toContain("note(key, value)");
    // Persisted, so it rides later requests and reaches the session log.
    expect(r.added).toHaveLength(1);
  });

  it("one shot: the next CONTEXT pass carries nothing", async () => {
    const r = rig("s-notice-2");
    await r.respond(response("use " + marker("ghost") + "."));
    expect(r.context([])).toBeDefined();
    expect(r.context([])).toBeUndefined();
    expect(r.added).toHaveLength(1);
  });

  it("a response with no missing keys parks nothing", async () => {
    await seed("s-notice-3", [["greeting", "hello there"]]);
    const r = rig("s-notice-3");
    await r.respond(response("say " + marker("greeting")));
    expect(r.context([])).toBeUndefined();
    expect(r.added).toHaveLength(0);
  });

  it("no markers at all: nothing parked", async () => {
    const r = rig("s-notice-4");
    await r.respond(response("plain prose, [-unpack-] and [-unpackX[a"));
    expect(r.context([])).toBeUndefined();
  });

  it("a tool-call argument missing key parks too", async () => {
    const r = rig("s-notice-5");
    await r.respond(response("calling", ['{"path": "' + marker("ghost") + '"}']));
    const patched = r.context([]);
    expect((patched!.messages[0] as { content?: Array<Record<string, string>> }).content?.[0]?.text).toContain(
      '"ghost"',
    );
  });

  it("both prose and arguments report every missing key once", async () => {
    const r = rig("s-notice-6");
    await r.respond(
      response("use " + marker("a") + " and " + marker("ghost"), ['{"k": "' + marker("ghost") + '"}']),
    );
    const patched = r.context([]);
    const part = (patched!.messages[0] as { content?: Array<Record<string, string>> }).content?.[0]!;
    expect(part.text).toContain('"ghost"');
    expect(part.text).toContain('"a"');
  });
});

describe("missing-key notice -- lifecycle and gates", () => {
  it("pending keys are per session", async () => {
    const one = rig("s-notice-a");
    const two = rig("s-notice-b");
    await one.respond(response(marker("ghost")));
    expect(two.context([])).toBeUndefined();
    expect(one.context([])).toBeDefined();
  });

  it("a context replacement drops the parked keys (the response is gone)", async () => {
    const r = rig("s-notice-c");
    await r.respond(response(marker("ghost")));
    r.replaced();
    expect(r.context([])).toBeUndefined();
    expect(r.added).toHaveLength(0);
  });

  it("session end drops the parked keys", async () => {
    const r = rig("s-notice-d");
    await r.respond(response(marker("ghost")));
    r.ended();
    expect(r.context([])).toBeUndefined();
  });

  it("expansionEnabled=false leaves the lever (and the notice) inert", async () => {
    const core = createTestCore({ config: { notesStore: { expansionEnabled: false } } });
    const r = rig("s-notice-e", core);
    await r.respond(response("use " + marker("ghost") + "."));
    expect(r.context([])).toBeUndefined();
    expect(r.added).toHaveLength(0);
  });

  it("a lever pulled between park and delivery spends the entry instead of stale-firing later", async () => {
    // createTestCore shallow-copies the bag, so this nested object is the one
    // the extension re-reads (the documented knob-flip pattern).
    const notesStore = { expansionEnabled: true };
    const core = createTestCore({ config: { notesStore } });
    const r = rig("s-notice-f", core);
    await r.respond(response("use " + marker("ghost") + "."));
    notesStore.expansionEnabled = false;
    expect(r.context([])).toBeUndefined();
    notesStore.expansionEnabled = true;
    expect(r.context([])).toBeUndefined();
    expect(r.added).toHaveLength(0);
  });
});
