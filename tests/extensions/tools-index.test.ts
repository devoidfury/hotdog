import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import fsSync from "node:fs";
import path from "node:path";
import {
  CORE_TOOL_NAMES,
  createToolFactory,
  create as createCoreToolsExtension,
  WIRE_TOOL_FACTORIES,
} from "@extensions/core-tools/index.ts";
import { ToolRegistry, type ToolDef } from "@core/extensions/tool-registry.ts";
import type { ConfigStore } from "@core/config/store.ts";
import { bootLiveStore, publishLive, registerWithLiveStore } from "../mocks/config-live.ts";
import { resultStr, tmpDir, toolCtx, cleanupDir } from "../helpers.ts";

// Mirrors the configSchema defaults in core-tools/extension.json
const config = {
  readToolLimit: 500,
  maxImageSize: 10485760,
  maxEditInputSize: 16000,
  grepMaxResults: 100,
  findMaxResults: 200,
};

describe("CORE_TOOL_NAMES", () => {
  it("contains all expected core tools", () => {
    // project_info is included but disabled by default
    // load_skill is registered by the skills extension, not core-tools
    // review is registered by the session-review extension, not core-tools
    // bash is registered by the bash-tool extension, not core-tools
    // fetch is registered by the fetch-tool extension, not core-tools
    // question is registered by the question-tool extension, not core-tools
    const expected = [
      "overwrite",
      "append",
      "read",
      "explore",
      "find",
      "grep",
      "project_info",
      "edit",
    ];
    expect(CORE_TOOL_NAMES).toEqual(expected);
  });

  it("does not include subagent tools", () => {
    expect(CORE_TOOL_NAMES).not.toContain("delegate_task");
    expect(CORE_TOOL_NAMES).not.toContain("task_status");
  });
});

describe("createToolFactory", () => {
  it("creates all expected core tools", () => {
    const factory = createToolFactory(config);
    for (const name of ["overwrite", "append", "read", "edit", "grep", "find", "project_info"]) {
      const tool = factory.createTool(name);
      expect(tool, `${name} tool should be created`).not.toBeNull();
      expect(typeof tool!.execute, `${name}.execute should be a function`).toBe("function");
    }
  });

  it("returns null for tools registered by other extensions", () => {
    const factory = createToolFactory(config);
    // question → question-tool extension
    expect(factory.createTool("question")).toBeNull();
    // model → model-switch extension
    expect(factory.createTool("model")).toBeNull();
    // load_skill → skills extension
    expect(factory.createTool("load_skill")).toBeNull();
    // review → session-review extension
    expect(factory.createTool("review")).toBeNull();
    // nonexistent
    expect(factory.createTool("nonexistent-tool")).toBeNull();
  });

  it("returns null for disabled-by-default tools", () => {
    const factory = createToolFactory(config);
    // explore is disabled by default (descriptor.disabled = true)
    expect(factory.createTool("explore")).toBeNull();
  });

  it("respects whitelist", () => {
    const factory = createToolFactory(config);
    expect(factory.createTool("overwrite", ["overwrite", "read"])).not.toBeNull();
    expect(factory.createTool("edit", ["overwrite", "read"])).toBeNull();
  });

  it("enables disabled tools when in whitelist", () => {
    const factory = createToolFactory(config);
    expect(factory.createTool("explore", ["explore"])).not.toBeNull();
  });
});

describe("createToolFactory - createAndRegister", () => {
  it("registers tool in registry", () => {
    const factory = createToolFactory(config);
    const registry = new ToolRegistry();
    factory.createAndRegister("overwrite", registry);
    expect(registry.has("overwrite")).toBe(true);
  });

  it("skips tool when creation fails", () => {
    const factory = createToolFactory(config);
    const registry = new ToolRegistry();
    factory.createAndRegister("nonexistent-tool", registry);
    expect(registry.has("nonexistent-tool")).toBe(false);
  });

  it("respects whitelist in createAndRegister", () => {
    const factory = createToolFactory(config);
    const registry = new ToolRegistry();
    factory.createAndRegister("overwrite", registry, ["overwrite"]);
    expect(registry.has("overwrite")).toBe(true);
    expect(registry.has("read")).toBe(false);
  });

  it("skips disabled tools when not in whitelist or manager", () => {
    const factory = createToolFactory(config);
    const registry = new ToolRegistry();
    // explore is disabled by default
    factory.createAndRegister("explore", registry);
    expect(registry.has("explore")).toBe(false);
  });
});

describe("core tool display parts (ToolMetadata.display)", () => {
  // Rename guard: the declared *Arg values are ARG PARAMETER NAMES, so they
  // must keep matching the tools' real schema parameters. Sinks resolve the
  // names against the args JSON on the frame; a silent rename breaks the
  // webui diff/file views with no compile error anywhere else.
  const schemaProps = async (toolName: string): Promise<string[]> => {
    const tool = createToolFactory(config).createTool(toolName);
    const def = await tool!.toToolDef();
    return Object.keys((def!.function.parameters.properties ?? {}) as Record<string, unknown>);
  };

  it("read declares the file part with its real path/offset/limit params", async () => {
    const tool = createToolFactory(config).createTool("read")!;
    expect(tool.metadata.display).toEqual([
      { kind: "file", pathArg: "path", offsetArg: "offset", limitArg: "limit" },
    ]);
    const part = tool.metadata.display![0]!;
    const props = await schemaProps("read");
    expect(props).toContain(part.pathArg!);
    expect(props).toContain(part.offsetArg!);
    expect(props).toContain(part.limitArg!);
  });

  it("edit declares the diff part with its real oldString/newString/path params", async () => {
    const tool = createToolFactory(config).createTool("edit")!;
    // pathArg is the sink's path header (GitHub's file header on the diff):
    // the same rename guard covers it, so a silent path rename cannot strand
    // the header client-side.
    expect(tool.metadata.display).toEqual([
      { kind: "diff", oldArg: "oldString", newArg: "newString", pathArg: "path" },
    ]);
    const part = tool.metadata.display![0]!;
    const props = await schemaProps("edit");
    expect(props).toContain(part.oldArg!);
    expect(props).toContain(part.newArg!);
    expect(props).toContain(part.pathArg!);
  });

  it("overwrite and append declare the args-sourced all-add diff with their real params", async () => {
    // Owner ruling (run 20261105-0435): what an append/overwrite call wrote
    // IS the primary content, and it wears the same all-green add posture
    // the edit diff uses -- kind "diff", bytes from the `content`
    // arg at call time, header named by `path`, envelope demoted to a
    // footer. The asymmetry IS the ruling: overwrite replaces the whole
    // file so its add rail numbers from 1 (`addStart: 1` is the truth),
    // while append lands after unknown existing content and declares NO
    // addStart (blank rail, honest). toEqual alone cannot pin that --
    // undefined keys compare equal -- so the key-presence checks below are
    // the loud half of the pin. Supersedes the "args-sourced file part" pin.
    const base = { kind: "diff", source: "args", arg: "content", pathArg: "path" } as const;
    const overwrite = createToolFactory(config).createTool("overwrite")!;
    const append = createToolFactory(config).createTool("append")!;
    expect(overwrite.metadata.display).toEqual([{ ...base, addStart: 1 }]);
    expect(append.metadata.display).toEqual([base]);
    const overwritePart = overwrite.metadata.display![0]!;
    const appendPart = append.metadata.display![0]!;
    expect(overwritePart.addStart).toBe(1);
    expect("addStart" in appendPart).toBe(false); // append must NOT claim 1..N
    for (const [name, part] of [["overwrite", overwritePart], ["append", appendPart]] as const) {
      const props = await schemaProps(name);
      expect(props, `${name} content param`).toContain(part.arg!);
      expect(props, `${name} path param`).toContain(part.pathArg!);
    }
  });

  it("the rest of core-tools declares no display parts (no speculative decoration)", () => {
    const factory = createToolFactory(config);
    // grep/find/project_info return search listings; explore is free-form LLM
    // output -- none of them has a part a sink could draw better than the
    // generic posture. The whitelist only hands disabled-by-default `explore`
    // back; the pin reads its metadata.
    for (const name of ["grep", "find", "project_info", "explore"]) {
      const tool = factory.createTool(name, [name]);
      expect(tool!.metadata.display, `${name} must declare no display parts`).toBeUndefined();
    }
  });

  it("title-bar headerKeys pin to real schema params (read/edit/overwrite/append)", async () => {
    // Rename guard, same idiom as the display *Arg pins above: a silently
    // renamed param drops out of the title-bar fold with no compile error.
    // The five declaring tools keep only their non-path/non-command keys --
    // the body's declared parts carry the story the title bar repeats.
    const expectHeaderKeys = async (name: string, keys: string[]) => {
      const tool = createToolFactory(config).createTool(name)!;
      expect(tool.metadata.headerKeys, `${name} headerKeys`).toEqual(keys);
      const props = await schemaProps(name);
      for (const k of keys) expect(props, `${name} ${k} param`).toContain(k);
    };
    await expectHeaderKeys("read", ["offset", "limit"]);
    await expectHeaderKeys("edit", ["replace_all"]);
    await expectHeaderKeys("overwrite", ["content"]);
    await expectHeaderKeys("append", ["content"]);
  });

  it("the rest of core-tools declares no headerKeys (shared fold stays)", () => {
    const factory = createToolFactory(config);
    for (const name of ["grep", "find", "project_info", "explore"]) {
      const tool = factory.createTool(name, [name]);
      expect(tool!.metadata.headerKeys, `${name} must declare no headerKeys`).toBeUndefined();
    }
  });
});

describe("core tool domain tags (ToolMetadata.tags)", () => {
  // Tags are the author-declared domain claims feeding future profile
  // access rules and dynamic tool queries. Nothing enforces them at
  // runtime, so drift is silent -- the tree-wide sweep in
  // tool-tags-sweep.test.ts only proves "every tool resolves >=1 tag";
  // these exact pins are what catch a vocabulary typo like ["flies"].
  it("every core tool declares exactly one domain: files", () => {
    const factory = createToolFactory(config);
    for (const name of ["overwrite", "append", "read", "edit", "grep", "find", "project_info", "explore"]) {
      // The whitelist hands back the disabled-by-default `explore`; the
      // factory also re-spreads read/edit metadata (display annotations),
      // so pin the factory-produced object, not a hand-built instance.
      const tool = factory.createTool(name, [name]);
      expect(tool!.metadata.tags, `${name} tags`).toEqual(["files"]);
    }
  });
});

// ── WIRE_TOOL_FACTORIES (the pooled runner's build side) ─────────────────────
//
// The set is pinned against the tagged tools: a tag without a factory (or the
// reverse) is exactly the drift the runner would surface at runtime as
// "not registered", so it must not exist at boot.

describe("WIRE_TOOL_FACTORIES", () => {
  it("covers exactly the core-tools worker set: read, grep, find, project_info", () => {
    expect(Object.keys(WIRE_TOOL_FACTORIES).sort()).toEqual([
      "find",
      "grep",
      "project_info",
      "read",
    ]);
  });

  it("builds find/project_info from the frame scalars (E1: missing numeric is a ConfigError, never a second default)", () => {
    const full = { coreTools: { ...config, maxToolOutputLines: 600 } };
    const findDef = WIRE_TOOL_FACTORIES.find!(full).toToolDef() as ToolDef;
    expect(findDef.function.name).toBe("find");
    const infoDef = WIRE_TOOL_FACTORIES.project_info!(full).toToolDef() as ToolDef;
    expect(infoDef.function.name).toBe("project_info");
    expect(() =>
      WIRE_TOOL_FACTORIES.find!({ coreTools: { ...config } }), // no maxToolOutputLines
    ).toThrow(/maxToolOutputLines/);
    expect(() =>
      WIRE_TOOL_FACTORIES.project_info!({ coreTools: { maxImageSize: 1 } }), // no grepMaxResults
    ).toThrow(/grepMaxResults/);
  });
});

// ── B6a: the live coreTools block moves the NEXT execute (design §4.1) ──────
//
// Drives a REAL createConfigStore() through adopt+swap+commit (the same
// publish shape as config-store.test.ts / the B2-B5 live suites): the fake
// core answers config through store.current() exactly like the createCore
// accessors, tools are registered ONCE against it, and each migrated key must
// change the NEXT execute/read of the already-registered tool. The
// static-scalar twin at the top of this file is the pinned-host pin (the
// worker plane builds its tools from plain wire scalars the same way): those
// answer byte-identically forever and NEVER see a publish.

describe("B6a live coreTools block (store publishes, one registration)", () => {
  let dir: string;
  beforeAll(() => {
    dir = tmpDir();
  });
  afterAll(() => {
    cleanupDir(dir);
  });

  // The boot/publish/register trio lives in tests/mocks/config-live.ts
  // (shared with the bash-tool B6a suite and the B6b families). The whole
  // block is rebuilt per publish (re-resolve semantics: fresh object, only
  // the probed key differs).
  function bootStore(): ConfigStore {
    return bootLiveStore({ coreTools: { ...config } });
  }

  function publish(store: ConfigStore, overrides: Record<string, unknown> = {}): void {
    publishLive(store, { coreTools: { ...config, ...overrides } });
  }

  function registerAll(store: ConfigStore): Map<string, any> {
    return registerWithLiveStore(store, createCoreToolsExtension);
  }

  it("readToolLimit: the NEXT execute caps at the published value; prior use answered old", async () => {
    fsSync.writeFileSync(path.join(dir, "many.txt"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"));
    const store = bootStore();
    const tools = registerAll(store);
    const read = tools.get("read");

    // Prior use answers the boot value (all 30 lines under the 500 default).
    const before = await read.execute({ path: "many.txt" }, toolCtx({ workspaceRoots: [dir] }));
    expect(resultStr(before).split("\n")).toHaveLength(30);
    expect(before.metadata?.get("limit")).toBe("500");

    publish(store, { readToolLimit: 10 });

    const after = await read.execute({ path: "many.txt" }, toolCtx({ workspaceRoots: [dir] }));
    expect(resultStr(after).split("\n")).toHaveLength(10);
    expect(after.metadata?.get("limit")).toBe("10");
    // The advertised arg default follows the same read (toToolDef is a use site).
    const props = read.toToolDef().function.parameters.properties as Record<string, { default?: number }>;
    expect(props.limit!.default).toBe(10);
  });

  it("maxImageSize: the NEXT image read enforces the published cap", async () => {
    fsSync.writeFileSync(path.join(dir, "tiny.png"), Buffer.alloc(64, 7));
    const store = bootStore();
    const read = registerAll(store).get("read");

    const before = await read.execute({ path: "tiny.png" }, toolCtx({ workspaceRoots: [dir] }));
    expect(before.isOk(), resultStr(before)).toBe(true);

    publish(store, { maxImageSize: 10 });
    const after = await read.execute({ path: "tiny.png" }, toolCtx({ workspaceRoots: [dir] }));
    expect(after.isOk()).toBe(false);
    expect(resultStr(after)).toContain("Image file too large");
  });

  it("maxEditInputSize: the NEXT edit warns past the published cap instead of rejecting", async () => {
    fsSync.writeFileSync(path.join(dir, "editme.txt"), "alpha");
    const store = bootStore();
    const edit = registerAll(store).get("edit");

    // Prior use answers old: a 6-char total rides under the 16000 boot cap.
    const before = await edit.execute(
      { path: "editme.txt", oldString: "alpha", newString: "beta" },
      toolCtx({ workspaceRoots: [dir] }),
    );
    expect(before.isOk(), resultStr(before)).toBe(true);

    publish(store, { maxEditInputSize: 4 });
    const after = await edit.execute(
      { path: "editme.txt", oldString: "beta", newString: "gamma" },
      toolCtx({ workspaceRoots: [dir] }),
    );
    // The published cap is the warning threshold now: the edit executes, the
    // warning rides the result.
    expect(after.isOk(), resultStr(after)).toBe(true);
    expect(fsSync.readFileSync(path.join(dir, "editme.txt"), "utf-8")).toBe("gamma");
    expect(after.hint).toContain("9 characters");
    expect(after.hint).toContain("4");
  });

  it("grepMaxResults: the NEXT grep truncates at the published cap", async () => {
    fsSync.mkdirSync(path.join(dir, "grepdir"));
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      fsSync.writeFileSync(
        path.join(dir, "grepdir", name),
        ["needle one", "clean", "needle two", "needle three"].join("\n"),
      );
    }
    const store = bootStore();
    const grep = registerAll(store).get("grep");

    const before = await grep.execute({ pattern: "needle", path: "grepdir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(before.metadata?.get("truncated")).toBeUndefined();

    publish(store, { grepMaxResults: 2 });
    const after = await grep.execute({ pattern: "needle", path: "grepdir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(after.metadata?.get("truncated")).toBe("true");
    expect(after.metadata?.get("max_results")).toBe("2");
    // rg's JSON line text carries its trailing newline; count match lines, not blanks.
    expect(resultStr(after).split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("findMaxResults: the NEXT find truncates at the published cap", async () => {
    fsSync.mkdirSync(path.join(dir, "finddir"));
    for (const name of ["f1.txt", "f2.txt", "f3.txt", "f4.txt"]) {
      fsSync.writeFileSync(path.join(dir, "finddir", name), "x");
    }
    const store = bootStore();
    const find = registerAll(store).get("find");

    const before = await find.execute({ pattern: "*.txt", path: "finddir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(before.metadata?.get("truncated")).toBeUndefined();

    publish(store, { findMaxResults: 2 });
    const after = await find.execute({ pattern: "*.txt", path: "finddir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(after.metadata?.get("truncated")).toBe("true");
    expect(resultStr(after).trim().split("\n")).toHaveLength(2);
  });

  it("grepMaxResults feeds project_info's file ceiling (the shared knob, live)", async () => {
    fsSync.mkdirSync(path.join(dir, "infodir"));
    for (const name of ["p1.txt", "p2.txt", "p3.txt", "p4.txt"]) {
      fsSync.writeFileSync(path.join(dir, "infodir", name), "x");
    }
    const store = bootStore();
    const info = registerAll(store).get("project_info");

    const before = await info.execute({ path: "infodir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(before.metadata?.get("file_count")).toBe("4");

    publish(store, { grepMaxResults: 2 });
    const after = await info.execute({ path: "infodir" }, toolCtx({ workspaceRoots: [dir] }));
    expect(after.metadata?.get("file_count")).toBe("2");
  });

  it("static-scalar hosts (the worker-plane shape) stay pinned forever", () => {
    // The plain-scalar factory at the top of this file is what the pooled
    // runner mirrors (src/workers/tool-exec-dynamic.ts builds from wire scalars):
    // no store exists behind it, and the getters answer the same values a
    // byte-identical field would have.
    const store = bootStore();
    const staticTools = createToolFactory(config);
    const read = staticTools.createTool("read")! as any;
    const grep = staticTools.createTool("grep")! as any;

    expect(read.readLimit).toBe(500);
    expect(read.maxImageSize).toBe(10485760);
    expect(grep.maxResults).toBe(100);
    // A publish on an unrelated live store changes nothing for a scalar host.
    publish(store, { readToolLimit: 10, grepMaxResults: 2, maxImageSize: 1 });
    expect(read.readLimit).toBe(500);
    expect(read.maxImageSize).toBe(10485760);
    expect(grep.maxResults).toBe(100);
    const props = read.toToolDef().function.parameters.properties as Record<string, { default?: number }>;
    expect(props.limit!.default).toBe(500);
  });
});
