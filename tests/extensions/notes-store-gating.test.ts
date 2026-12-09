// notes-store experimental gating: the tier contract from AGENTS.md --
// src/experimental extensions load ONLY when the user's config adds
// @experimental to extensionPaths (which replaces, not appends to, the
// @extensions default). Mirrors tests/core/extensions-discovery.test.ts:
// real discovery + the real ExtensionLoader on the testing-kit double, no
// mock.module.

import { describe, expect, it } from "bun:test";

import { createTestCore, ExtensionLoader, discoverExtensions } from "@read-receipt/hotdog/testing";
import {
  discoverExtensionsInDir,
  getExtensionsToLoad,
  resolveExtensionPath,
} from "@core/extensions/extensions.ts";

const EXT_NAME = "notes-store";

describe("notes-store experimental gating", () => {
  it("is discovered in the bundled @experimental tier with a valid manifest", async () => {
    const result = await discoverExtensionsInDir(resolveExtensionPath("@experimental"));
    const ext = result.find((e) => e.name === EXT_NAME);
    expect(ext).toBeDefined();
    expect(ext!.manifestError).toBeUndefined();
    expect(typeof ext!.loadOrder).toBe("number");
    expect(ext!.description.length).toBeGreaterThan(0);
  });

  it("is NOT in the default @extensions set", async () => {
    const result = await discoverExtensionsInDir(resolveExtensionPath("@extensions"));
    expect(result.map((e) => e.name)).not.toContain(EXT_NAME);
  });

  it("the default load list never contains it; @experimental does", async () => {
    const defaults = await getExtensionsToLoad(["@extensions"], true, [], undefined);
    expect(defaults.map((e) => e.name)).not.toContain(EXT_NAME);
    const optedIn = await getExtensionsToLoad(["@experimental"], true, [], undefined);
    expect(optedIn.map((e) => e.name)).toContain(EXT_NAME);
  });

  it("discovery emits the alias specifier so Bun resolves it via tsconfig paths", async () => {
    const loaded = await discoverExtensions(["@experimental"]);
    const ext = loaded.find((e) => e.name === EXT_NAME);
    expect(ext).toBeDefined();
    expect(ext!.path).toBe(`@experimental/${EXT_NAME}/index.ts`);
  });

  it("the real loader boots it and its TOOLS_REGISTER lands the three tools", async () => {
    const core = createTestCore({ config: {} });
    const loader = new ExtensionLoader(core);
    const inst = await loader.load(EXT_NAME, `@experimental/${EXT_NAME}/index.ts`);
    expect(inst).not.toBeNull();
    // The loader fires TOOLS_REGISTER into the core registry itself.
    expect([...core.toolRegistry.tools.keys()].sort()).toEqual(["note", "notes", "recall"]);
  });

  it("explicit selection cannot resurrect it from the default tier", async () => {
    // autoload=false selects by name from what discovery SAW: asking for
    // notes-store off @extensions finds nothing (the tier never scanned it);
    // off @experimental it is there to be selected.
    const fromDefaults = await getExtensionsToLoad(["@extensions"], false, [EXT_NAME], undefined);
    expect(fromDefaults.map((e) => e.name)).not.toContain(EXT_NAME);
    const fromTier = await getExtensionsToLoad(["@experimental"], false, [EXT_NAME], undefined);
    expect(fromTier.map((e) => e.name)).toContain(EXT_NAME);
  });
});
