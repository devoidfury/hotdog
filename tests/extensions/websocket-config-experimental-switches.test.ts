// Regression: the webui config snapshot must recognize the built-in
// <camelCase(name)>.enabled switches for extensions selected through
// extensionPaths, including @experimental extensions that declare no
// configSchema (sauce) and ones that do (secret-scrub), even when they are
// disabled or absent from the running registry. The same extensionPaths
// selection governs recognition: without @experimental the keys stay unknown.

import { describe, it, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TMP_PARENT } from "../mocks/io.ts";
import { buildConfigSnapshot, applyConfigKeyEdit } from "@extensions/websocket/handlers-config.ts";
import type { CoreContext } from "@core/extensions/types.ts";

let dirCounter = 0;
const tempDirs: string[] = [];
function tempDir(): string {
  dirCounter++;
  const dir = mkdtempSync(join(TMP_PARENT, `hotdog-exp-switches-${dirCounter}-`));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeCore(configDir: string): CoreContext {
  return {
    config: {},
    configRegistry: { getConfigParams: () => [], getCliFlags: () => [] },
    resolved: { configDir },
  } as unknown as CoreContext;
}

const cfgFile = (dir: string) => join(dir, "defaults.json");
function dirWith(text: string): string {
  const dir = tempDir();
  writeFileSync(cfgFile(dir), text);
  return dir;
}
const allRows = (payload: Awaited<ReturnType<typeof buildConfigSnapshot>>) =>
  payload.sections.flatMap((s) => s.rows);

const EXPERIMENTAL_SWITCHES = `{
  "extensionPaths": ["@extensions", "@experimental"],
  "sauce": { "enabled": false },
  "secretScrub": { "enabled": true }
}
`;

describe("configSnapshot experimental extension enable switches", () => {
  it("recognizes sauce.enabled and secretScrub.enabled with no unknown-key findings", async () => {
    const payload = await buildConfigSnapshot(fakeCore(dirWith(EXPERIMENTAL_SWITCHES)), { argv: [] });
    const unknown = payload.findings.filter(
      (f) => f.type === "unknown-key" && (f.key === "sauce" || f.key === "secretScrub"),
    );
    expect(unknown).toEqual([]);
  });

  it("ships editable boolean rows for both switches (no configSchema and with configSchema)", async () => {
    const payload = await buildConfigSnapshot(fakeCore(dirWith(EXPERIMENTAL_SWITCHES)), { argv: [] });
    const rows = allRows(payload);
    for (const [key, file] of [
      ["sauce.enabled", false],
      ["secretScrub.enabled", true],
    ] as const) {
      const row = rows.find((r) => r.key === key);
      expect(row, `missing row ${key}`).toBeDefined();
      expect(row!.default).toBe(true);
      expect(row!.file).toBe(file);
      expect(row!.edit).toEqual({ type: "boolean" });
    }
  });

  it("keeps @experimental keys unknown when the tier is not selected", async () => {
    const text = `{
  "extensionPaths": ["@extensions"],
  "sauce": { "enabled": false },
  "secretScrub": { "enabled": true }
}
`;
    const payload = await buildConfigSnapshot(fakeCore(dirWith(text)), { argv: [] });
    const unknown = payload.findings
      .filter((f) => f.type === "unknown-key")
      .map((f) => f.key)
      .sort();
    expect(unknown).toEqual(["sauce", "secretScrub"]);
  });

  it("does not whitelist arbitrary keys when @experimental is selected", async () => {
    const text = `{
  "extensionPaths": ["@extensions", "@experimental"],
  "sauce": { "enabled": false },
  "notAnExtensionKey": true
}
`;
    const payload = await buildConfigSnapshot(fakeCore(dirWith(text)), { argv: [] });
    const unknown = payload.findings.filter((f) => f.type === "unknown-key").map((f) => f.key);
    expect(unknown).toEqual(["notAnExtensionKey"]);
  });

  it("allows editing the uniform switch from a discovered extension schema", async () => {
    // The switch row is offered even before the block exists in the file;
    // the write gate must agree and create the block the enabled switch owns.
    const dir = dirWith(`{
  "extensionPaths": ["@extensions", "@experimental"]
}
`);
    const payload = await buildConfigSnapshot(fakeCore(dir), { argv: [] });
    const rows = allRows(payload);
    expect(rows.find((r) => r.key === "sauce.enabled")?.edit).toEqual({ type: "boolean" });
    expect(rows.find((r) => r.key === "secretScrub.enabled")?.edit).toEqual({ type: "boolean" });

    const res = await applyConfigKeyEdit(fakeCore(dir), "sauce.enabled", { value: false });
    expect(res.ok).toBe(true);
    expect(JSON.parse(readFileSync(cfgFile(dir), "utf-8")).sauce).toEqual({ enabled: false });
  });
});
