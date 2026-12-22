import { describe, expect, it } from "bun:test";

import {
  discoverExtensions,
  discoverExtensionsInDir,
  getExtensionsToLoad,
  resolveExtensionPath,
} from "@core/extensions/extensions.ts";

const EXT_NAME = "secret-scrub";

describe("secret-scrub experimental gating", () => {
  it("is discovered only in the opt-in tier", async () => {
    const defaults = await discoverExtensionsInDir(resolveExtensionPath("@extensions"));
    const experimental = await discoverExtensionsInDir(resolveExtensionPath("@experimental"));

    expect(defaults.map((e) => e.name)).not.toContain(EXT_NAME);
    const ext = experimental.find((e) => e.name === EXT_NAME);
    expect(ext).toBeDefined();
    expect(ext!.manifestError).toBeUndefined();
  });

  it("is excluded from the default load list and included when opted in", async () => {
    const defaults = await getExtensionsToLoad(["@extensions"], true, [], undefined);
    const optedIn = await getExtensionsToLoad(["@experimental"], true, [], undefined);

    expect(defaults.map((e) => e.name)).not.toContain(EXT_NAME);
    expect(optedIn.map((e) => e.name)).toContain(EXT_NAME);
  });

  it("emits the experimental alias entry point", async () => {
    const loaded = await discoverExtensions(["@experimental"]);
    const ext = loaded.find((e) => e.name === EXT_NAME);

    expect(ext).toBeDefined();
    expect(ext!.path).toBe(`@experimental/${EXT_NAME}/index.ts`);
  });
});
