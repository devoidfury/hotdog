// notes-store config flags: `notesStore.enabled` (the whole extension) and
// `notesStore.expansionEnabled` (the expansion lever + its system-prompt
// guidance chunk), both owner-added (2026-12-10), both defaulting on --
// opt-outs under the @experimental tier. House pattern for config-gated
// extensions (the ./testing kit header): createTestCore with the config bag
// + the real ExtensionLoader; no mock.module. The command, lever and chunk
// hooks are driven directly the way notes-store-expand.test.ts drives them
// (the loader puts them on core.hooks; direct invocation keeps the
// assertions on the handler, not the bus). HOTDOG_DATA_DIR is pinned like
// the sibling files.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createTestCore,
  ExtensionLoader,
  getExtensionConfigDefaults,
  ToolContext,
} from "@read-receipt/hotdog/testing";
import { HOOKS } from "@core/hooks.ts";
import { createCommandRegistry } from "@core/extensions/registries.ts";
import type { ToolDef } from "@core/extensions/tool-registry.ts";
import type { StreamResult } from "@core/llm-client/stream-processor.ts";
import { NotesStoreRegistry } from "@experimental/notes-store/store.ts";
import { NoteTool } from "@experimental/notes-store/tools.ts";

const savedDataDir = process.env.HOTDOG_DATA_DIR;
let dataRoot = "";

beforeAll(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "hotdog-notes-config-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

const SURFACE = ["note", "notes", "recall"];

async function boot(config: Record<string, unknown> = {}) {
  const core = createTestCore({ config });
  const loader = new ExtensionLoader(core);
  const inst = await loader.load("notes-store", "@experimental/notes-store/index.ts");
  expect(inst).not.toBeNull();
  return { core, inst: inst! };
}

type Boot = Awaited<ReturnType<typeof boot>>;

function registeredTools(core: Boot["core"]): string[] {
  return [...core.toolRegistry.tools.keys()].filter((n) => SURFACE.includes(n)).sort();
}

function description(core: Boot["core"], name: string): string {
  // The three notes-store tools build their defs synchronously (toolDef());
  // the Tool union only widens to ToolDef | Promise<ToolDef> | null.
  const def = core.toolRegistry.get(name)!.toToolDef() as ToolDef;
  return def.function.description;
}

async function registerCommand(inst: Boot["inst"]): Promise<unknown> {
  const registry = createCommandRegistry();
  const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
    HOOKS.COMMANDS_REGISTER
  ]!;
  await handler!({ registry, agent: {} });
  return registry.get("notes");
}

async function runLever(
  inst: Boot["inst"],
  sessionId: string,
  response: StreamResult,
): Promise<unknown> {
  const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
    HOOKS.PROVIDER_RESPONSE
  ]!;
  return handler({ response, modelConfig: {}, agent: { sessionId, cancelled: false } });
}

/** Drive the SYSTEM_PROMPT_BUILD handler directly: the chunk or undefined. */
async function promptChunk(inst: Boot["inst"]): Promise<unknown> {
  const handler = (inst.hooks as Record<string, (p: unknown) => unknown>)[
    HOOKS.SYSTEM_PROMPT_BUILD
  ]!;
  return handler({ agent: {} });
}

function streamResult(fullText: string): StreamResult {
  return {
    fullText,
    fullReasoning: null,
    finalToolCalls: [],
    usage: null,
    finishReason: "stop",
  };
}

/** Seed one note through a throwaway registry + tool: the write lands in
 *  the session's sidecar, which the extension's own registry re-reads (the
 *  expand suite's seed). */
async function seed(sessionId: string, key: string, value: string): Promise<void> {
  const note = new NoteTool(new NotesStoreRegistry());
  const ctx = new ToolContext();
  ctx.set("agent", { sessionId });
  const stored = await note.execute(JSON.stringify({ key, value }), ctx);
  expect(stored.isOk()).toBe(true);
}

describe("notesStore.enabled -- the whole-extension flag (default on)", () => {
  it("default config registers the full surface: three tools + /notes", async () => {
    const { core, inst } = await boot();
    expect(registeredTools(core)).toEqual(SURFACE);
    expect(await registerCommand(inst)).toBeDefined();
  });

  it("enabled=false registers no note/recall/notes tools and no /notes command", async () => {
    const { core, inst } = await boot({ notesStore: { enabled: false } });
    expect(registeredTools(core)).toEqual([]);
    expect(await registerCommand(inst)).toBeUndefined();
    // A dead extension teaches nothing: the guidance chunk is omitted too.
    expect(await promptChunk(inst)).toBeUndefined();
  });

  it("enabled=false leaves the lever inert: a seeded marker stays literal, no refusal", async () => {
    const { inst } = await boot({ notesStore: { enabled: false } });
    await seed("s-flag-off", "greeting", "hello there");
    const response = streamResult("Say [-unpack-[greeting]-unpack-] now.");
    const verdict = await runLever(inst, "s-flag-off", response);
    expect(verdict).toBeUndefined();
    // If the gate leaked, the marker would have expanded to "hello there".
    expect(response.fullText).toBe("Say [-unpack-[greeting]-unpack-] now.");
  });
});

describe("notesStore.expansionEnabled -- the lever flag (default on)", () => {
  it("default config injects the guidance chunk: grammar, inertness, missing-key behavior, escape, when-to-use", async () => {
    const { inst } = await boot();
    const chunk = (await promptChunk(inst)) as {
      name: string;
      priority: number;
      content: string;
    };
    expect(chunk.name).toBe("notes-store");
    // The marker grammar, with exactly one example form.
    expect(chunk.content).toContain("[-unpack-[key]-unpack-]");
    // Values are inert, never re-scanned.
    expect(chunk.content).toContain("never re-scanned");
    // The CURRENT missing-key behavior: verbatim pass-through + a notice on
    // the next request (no refusal).
    expect(chunk.content).toContain("passes through verbatim");
    expect(chunk.content).toContain("notice names the missing keys on your next request");
    // The escape rule.
    expect(chunk.content).toContain("backslash before the opening outputs the marker literally");
    // The when-to-use rule.
    expect(chunk.content).toContain("~40+ token values you repeat");
  });

  it("expansionEnabled=false omits the chunk entirely -- no inertness sentence, no stub, no leak", async () => {
    const { core, inst } = await boot({ notesStore: { expansionEnabled: false } });
    expect(await promptChunk(inst)).toBeUndefined();
    // Nothing notes-specific leaks in through any other surface either.
    for (const name of SURFACE) {
      expect(description(core, name)).not.toContain("[-unpack-[");
      expect(description(core, name)).not.toContain("marker");
      expect(description(core, name)).not.toContain("lever");
    }
    expect(description(core, "notes")).toContain("List this session's notes store");
  });

  it("the note/recall/notes descriptions are single-version: byte-identical across flag states", async () => {
    const on = await boot();
    const off = await boot({ notesStore: { expansionEnabled: false } });
    for (const name of SURFACE) {
      expect(description(on.core, name)).toBe(description(off.core, name));
    }
    // Contract-only wording: what the tools do, the caps, verbatim storage.
    expect(description(on.core, "note")).toContain("Caps: value <= 65536 bytes");
    expect(description(on.core, "recall")).toContain("verbatim");
  });

  it("expansionEnabled=false passes markers through literally: no expansion, no refusal", async () => {
    const { inst } = await boot({ notesStore: { expansionEnabled: false } });
    await seed("s-expand-off", "greeting", "hello there");
    const response = streamResult("Say [-unpack-[greeting]-unpack-] now; check [-unpack-[ghost]-unpack-] later.");
    const verdict = await runLever(inst, "s-expand-off", response);
    // No refusal for the missing key, and the defined one stays literal.
    expect(verdict).toBeUndefined();
    expect(response.fullText).toBe("Say [-unpack-[greeting]-unpack-] now; check [-unpack-[ghost]-unpack-] later.");
  });
});

describe("notesStore configSchema", () => {
  it("the manifest declares the custom knob; core supplies the uniform enabled", async () => {
    const manifestPath = join(import.meta.dir, "../../src/experimental/notes-store/extension.json");
    const manifest = JSON.parse(await Bun.file(manifestPath).text()) as {
      configSchema?: Record<
        string,
        { properties?: Record<string, { type?: string; default?: unknown }> }
      >;
    };
    const schema = manifest.configSchema!.notesStore!;
    // expansionEnabled is the extension's own lever flag (custom logic beyond a
    // pure switch), so it stays hand-rolled. `enabled` is no longer declared
    // here: core injects the uniform switch, and a hand-rolled copy would be a
    // second home for the same knob.
    expect(Object.keys(schema.properties!)).toEqual(["expansionEnabled"]);
    expect(schema.properties!.expansionEnabled).toMatchObject({ type: "boolean", default: true });

    // Both knobs still arrive as registered defaults -- the injection rides the
    // same pipeline the manifest's own properties do (what rescue and the docs
    // lint key off).
    const params = await getExtensionConfigDefaults(["@experimental"]);
    const entry = params.find((p) => p.key === "notesStore");
    expect(entry).toBeDefined();
    expect(entry!.defaults).toEqual({ enabled: true, expansionEnabled: true });
    const injected = (entry!.schema as Record<string, any>).properties.enabled;
    expect(injected).toMatchObject({ type: "boolean", default: true });
  });
});