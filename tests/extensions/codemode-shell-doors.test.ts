// Structural pin on the "two-door rule": no shell door is ever shadow-exempt.
//
// The shadow is a NAME-based subtraction (keep everything on the keep-direct
// table, everything `pinned`, and codemode itself). The two-door claim -- "the
// model never sees bash and exec on the wire together, only codemode" -- is
// therefore only true because NO tool carrying a `shellCall` descriptor is on
// the keep-direct table or `pinned`. Nothing in the type system enforces that;
// a future `pinned: true` on a shell tool (or adding one to KEEP_DIRECT) would
// silently let both text and argv doors reach the model at once. This boots the
// REAL shipped fleet (@extensions + codemode), not a hand-built registry, so it
// fails on any such tool wherever it is added.
//
// @see CHANGELOG "two-door rule", SECURITY.md "the bash target vocabulary",
// src/experimental/codemode/shadow.ts isShadowExempt().

import { describe, it, expect, beforeAll } from "bun:test";
import {
  ExtensionLoader,
  getExtensionsToLoad,
  type LoaderCore,
} from "@core/extensions/extensions.ts";
import { createHooks } from "@core/hooks.ts";
import { createToolRegistry } from "@core/extensions/tool-registry.ts";
import { createServiceRegistry } from "@core/extensions/service-registry.ts";
import { ConfigRegistry } from "@core/extensions/config.ts";
import { createSubcommandRegistry } from "@core/extensions/registries.ts";
import { createCompletionService } from "@core/completion.ts";
import { createShadowHandler } from "@experimental/codemode/shadow.ts";
import { callableInfos } from "@experimental/codemode/bridge.ts";
import {
  isShellSuperseded,
  KEEP_DIRECT_TOOL_NAMES,
  SCRIPT_SHELL_EXEMPT,
} from "@experimental/codemode/catalog.ts";
import { EXEC_TOOL_NAME } from "@experimental/codemode/exec-tool.ts";

async function bootShippedFleet(): Promise<LoaderCore> {
  const core = {
    hooks: createHooks(),
    toolRegistry: createToolRegistry(),
    services: createServiceRegistry(),
    configRegistry: new ConfigRegistry(),
    cliSubcommandRegistry: createSubcommandRegistry(),
    completion: createCompletionService(),
    config: { codeMode: { enabled: true } },
  } as unknown as LoaderCore;
  // The built-in set registers `bash` (text shape); codemode registers `exec`
  // (argv shape). Load failures are skipped so an unrelated extension's drift
  // never masks this invariant -- the assertions below name what they expect.
  const metas = await getExtensionsToLoad(["@extensions"], true, []);
  const loader = new ExtensionLoader(core);
  for (const m of metas) {
    try {
      await loader.load(m.name!, m.path!);
    } catch {
      /* a failing sibling must not hide the shell-door scan */
    }
  }
  await loader.load("codemode", "@experimental/codemode/index.ts");
  return core;
}

function def(name: string) {
  return {
    type: "function" as const,
    function: { name, description: "", parameters: { type: "object", properties: {} } },
  };
}

describe("two-door rule (shipped fleet): no shell door is shadow-exempt", () => {
  let core: LoaderCore;
  let shellNames: string[];

  beforeAll(async () => {
    core = await bootShippedFleet();
    shellNames = core.toolRegistry
      .getAllWithMetadata()
      .filter((t) => t.metadata.shellCall)
      .map((t) => t.name)
      .sort();
  });

  it("the fleet carries both shell doors (guard: the scan is not looking at nothing)", () => {
    expect(shellNames).toContain("bash");
    expect(shellNames).toContain(EXEC_TOOL_NAME);
  });

  it("no shell tool is keep-direct or pinned (a pinned shell tool breaks the rule)", () => {
    const keep = new Set(KEEP_DIRECT_TOOL_NAMES);
    const exempt = shellNames.filter(
      (n) => keep.has(n) || core.toolRegistry.getMetadata(n)?.pinned === true,
    );
    expect(exempt).toEqual([]);
  });

  it("with codemode on the defs, the shadow drops every shell door together", () => {
    // codemode is enabled by default, so the defs carrying codemode trigger the
    // shadow. Drop must be total over the shell set -- neither the text door
    // (bash) nor the argv door (exec) may stay.
    const defs = [...shellNames, "codemode", "read", "edit", "question"].map(def);
    const out = createShadowHandler(core as never)({ toolDefs: defs, agent: {} } as never);
    const wire = new Set((out?.toolDefs ?? defs).map((d) => d.function.name));
    for (const n of shellNames) expect(wire.has(n), `shell door '${n}' reached the wire`).toBe(false);
    // Guard the guard: a keep-direct survivor proves the shadow ran rather than
    // dropped everything (an empty wire would pass the loop for the wrong reason).
    expect(wire.has("codemode")).toBe(true);
    expect(wire.has("question")).toBe(true);
  });

  it("script surface: callableInfos drops every shell door except exec", () => {
    // codemode supersedes bash INSIDE scripts: the run's callable table (and
    // with it the tools object, searchTools, describeTool) never carries a
    // shell door other than exec, the exempt argv route.
    const infos = callableInfos(shellNames.map(def), (n) => core.toolRegistry.getMetadata(n));
    const table = infos.map((i) => i.name);
    expect(table).toContain(EXEC_TOOL_NAME);
    for (const n of shellNames) {
      if (n === EXEC_TOOL_NAME) continue;
      expect(table, `superseded shell door '${n}' reached the script table`).not.toContain(n);
    }
  });

  it("the exempt-door mirror cannot drift from EXEC_TOOL_NAME", () => {
    // catalog.ts mirrors the name to stay out of exec-tool.ts's import chain;
    // if the tool renames, the exemption would silently guard nothing.
    expect(SCRIPT_SHELL_EXEMPT).toBe(EXEC_TOOL_NAME);
  });

  it("supersession: overlay globs supersede without registry metadata; exec stays exempt", () => {
    expect(isShellSuperseded("srv__run", undefined, ["srv__*"])).toBe(true);
    expect(isShellSuperseded("srv__run", undefined, [])).toBe(false);
    expect(isShellSuperseded(EXEC_TOOL_NAME, undefined, ["*"])).toBe(false);
  });
});
