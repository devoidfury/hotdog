// codemode import gate: the pre-spawn scan in the bridge. `import`/`export`
// statements and dynamic `import(...)` are refused with an actionable error
// BEFORE anything spawns; lookalikes that are plain data (the word in a
// string, a variable named `imports`, a property access) run clean. The gate
// is syntax-level (Bun.Transpiler scan over the async-function-wrapped body,
// the exact wrapper the runner uses), never a string search.

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { CodemodeBridge } from "@experimental/codemode/bridge.ts";
import { mountCodemodeDataDir, makeSeam, freshState } from "../fixtures/codemode-bridge.ts";

mountCodemodeDataDir();

const bridge = new CodemodeBridge();
const dispatch = makeSeam(freshState());

const GATE = "imports are not available in codemode; use tools.read/tools.exec";

async function refuse(code: string): Promise<void> {
  const outcome = await bridge.run({ code, toolNames: ["echo"], timeoutMs: 10_000, dispatch });
  expect(outcome.ok).toBe(false);
  expect(String(outcome.error)).toContain(GATE);
  expect(outcome.fence).toBeNull(); // pre-spawn: no fence decision was reached
  expect(outcome.pid).toBeNull(); // nothing spawned
  expect(outcome.exitCode).toBeNull();
  // Refused before the run dir (journal) is even opened: no orphan dirs.
  expect(existsSync(outcome.runDir)).toBe(false);
}

async function clean(code: string): Promise<void> {
  const outcome = await bridge.run({ code, toolNames: ["echo"], timeoutMs: 20_000, dispatch });
  expect(outcome.error).toBeNull();
}

describe("codemode import gate (pre-spawn)", () => {
  it("refuses a static import", () => refuse(`import fs from "node:fs"; return fs;`));

  it("refuses a bare side-effect import", () => refuse('import "node:fs"; return 1;'));

  it("refuses dynamic import (await and .then forms)", async () => {
    await refuse('const m = await import("node:fs"); return typeof m;');
    await refuse('return import("node:os").then((m) => typeof m);');
  });

  it("refuses export statements", () => refuse("export const x = 1;"));

  it("refuses an import buried in a block, not at the top", () =>
    refuse('if (true) { const y = await import("node:fs"); return y; } return 1;'));

  it("accepts the word as data: strings, comments, identifiers, properties", async () => {
    await clean('const s = "import fs from node:fs; do not import(...) this"; return s.length > 0;');
    await clean("const imports = [1, 2, 3]; // import nothing here\nreturn imports.length;");
    await clean('const mod = { import: 1, export: 2 }; return mod.import + mod.export;');
    await clean("return await tools.echo({ msg: 'import(\"x\") is a call only outside a string' });");
  });

  it("a genuine syntax bug is NOT masked as an import error (runner reports it)", async () => {
    // `return 1+;` has no import at all -- it must reach the runner and fail
    // with the runner's own error, never the gate's phrase.
    const outcome = await bridge.run({
      code: "return 1+;",
      toolNames: [],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.ok).toBe(false);
    expect(String(outcome.error)).not.toContain(GATE);
  });

  it("the refusal arrives before any child exists (the gate is not the runner)", async () => {
    // A clean script DOES spawn (exit code recorded); a refused one never
    // reaches the spawn, proven by the null pid/exitCode above and by the
    // journal never being opened.
    const spawned = await bridge.run({
      code: "return 1;",
      toolNames: [],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(spawned.ok).toBe(true);
    expect(spawned.exitCode).toBe(0);
    await refuse('import { readFileSync } from "node:fs"; return 1;');
  });
});
