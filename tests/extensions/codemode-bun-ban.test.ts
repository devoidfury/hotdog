// The runtime-access bans: Bun, Worker, and the node-builtin loader. Three
// names, two layers each, one phrase apiece.
//
// Layer 1 (static): the bridge's pre-spawn scan refuses a script that
// references a reserved runtime global -- Bun.foo, Bun["foo"], Bun?.foo,
// destructuring, globalThis.Bun / this.Bun, computed globalThis["Bun"], and
// the same forms of Worker -- before any child exists. The word in a string
// or comment is data (the import gate's doctrine), and a property of another
// object (mod.Bun) is not a runtime reference. The bare identifier counts as
// a reference everywhere it appears: inside a script the name is effectively
// reserved.
// Layer 2 (runtime fence, the guarantee): the runner binds the name in the
// script's scope to an inert fence and swaps the writable surface the
// global-scope paths reach (Bun's writable own properties, globalThis.Worker)
// for it, so indirect eval, the Function constructor, and computed
// globalThis["B"+"un"] / globalThis["W"+"orker"] lookups fail with the same
// phrase. The Worker fence is the one that matters for realms: a
// script-spawned Worker gets a fresh realm with a fresh, REAL Bun namespace
// -- the Bun fence does not cross realms -- so realms must not exist at all.
// The fence legs below run the REAL bridge/child; the host's own Bun use (the
// Transpiler behind the import gate, spawn) lives in the parent process --
// every clean run in this file exercises it.
//
// The third ban is the member one: `process.getBuiltinModule` is the loader
// for every node builtin -- worker_threads, child_process, vm -- and it needs
// no import syntax, so the import gate never sees it. Its static layer is a
// receiver test (`process.getBuiltinModule`, `process?.[...]`,
// `globalThis.process.getBuiltinModule`, the destructuring source, and the
// reserved-name over-block) rather than a global one; its runtime leg is a
// swap of the process object's own writable property, which is the whole
// door: the member read, indirect eval, the Function constructor, and a
// computed lookup all land on it.
//
// @see src/experimental/codemode/README.md "The Bun ban" / "The Worker ban" /
// "The node-builtin ban"

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { CodemodeBridge, scanReservedGlobalUse } from "@experimental/codemode/bridge.ts";
import {
  BUN_GATE_ERROR,
  NODE_BUILTIN_GATE_ERROR,
  WORKER_GATE_ERROR,
} from "@experimental/codemode/options.ts";
import { mountCodemodeDataDir, makeSeam, freshState } from "../fixtures/codemode-bridge.ts";

mountCodemodeDataDir();

const bridge = new CodemodeBridge();
const dispatch = makeSeam(freshState());

/** The scanner's answer per name: which banned global (if any) it flagged. */
const scanBun = (code: string): boolean => scanReservedGlobalUse(code)?.name === "Bun";
const scanWorker = (code: string): boolean => scanReservedGlobalUse(code)?.name === "Worker";
const scanBuiltin = (code: string): boolean =>
  scanReservedGlobalUse(code)?.name === "process.getBuiltinModule";

async function refuse(code: string, phrase: string = BUN_GATE_ERROR): Promise<void> {
  const outcome = await bridge.run({ code, toolNames: ["echo"], timeoutMs: 10_000, dispatch });
  expect(outcome.ok).toBe(false);
  expect(String(outcome.error)).toContain(phrase);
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

/** A script the static pass lets through but the fence must answer: the
 * script catches the fence's error and reports it, so the run SUCCEEDS and
 * its return value carries the gate phrase. "NO-THROW" in the output means
 * the fence did not fire. */
async function fenced(code: string, phrase: string = BUN_GATE_ERROR): Promise<void> {
  const outcome = await bridge.run({ code, toolNames: ["echo"], timeoutMs: 20_000, dispatch });
  expect(outcome.error).toBeNull();
  const text = String(outcome.value ?? "");
  expect(text).not.toContain("NO-THROW");
  expect(text).toContain(phrase);
}

// ── 1. The scanner itself (pure, no child) ──────────────────────────────────

describe("scanReservedGlobalUse (the static pass)", () => {
  it("flags the realistic Bun reference forms", () => {
    const banned = [
      'return Bun.spawn(["id"]);',
      'await Bun.write("/tmp/x", "y");',
      'return Bun.file("/etc/passwd");',
      "return Bun.$`ls`;",
      "Bun.serve({ port: 0 }); return 1;",
      "return typeof Bun.connect;",
      'return Bun["spawn"](["id"]);',
      "return Bun?.spawn;",
      'return Bun?.["file"];',
      "const { spawn } = Bun; return typeof spawn;",
      "const { write: w } = Bun; return w;",
      "({ serve } = Bun); return 1;",
      "return typeof globalThis.Bun;",
      "globalThis.Bun = 1; return 1;",
      "return typeof this.Bun;",
      "return typeof globalThis?.Bun;",
      'return typeof globalThis["Bun"];',
      'return typeof this["Bun"];',
      "return [Bun.spawn].length;",
      "return `${Bun.write}`;",
      "const f = () => Bun.serve; return f;",
      "for (const k in Bun) return 1;",
      "return await tools.echo({ b: Bun });",
      "const x = 1; if (x) { return Bun.gc(true); } return 2;",
    ];
    for (const code of banned) expect(scanBun(code), code).toBe(true);
  });

  it("does not flag Bun as data: strings, comments, templates, other receivers", () => {
    const clean = [
      'const s = "Bun.spawn is banned; Bun.write too"; return s.length;',
      '// Bun.spawn(["id"]) would be an escape hatch\nreturn 1;',
      '/* Bun.file("/etc/passwd") */ return 1;',
      'const bun = "bun"; const Bunny = 2; const myBun = 3; return bun.length + Bunny + myBun;',
      // A property READ named Bun is another object's data; the bare token
      // (as an object-literal key, say) is the reserved-name over-block.
      'const key = "Bun"; const mod = { [key]: 1 }; return mod[key];',
      "const s = `Bun.spawn in a template`; return s.length;",
      "const re = /Bun/; return re.test(\"Bun\");",
      'const s2 = "http://example.com/Bun.spawn"; return s2;',
      "return 1 + 2;",
    ];
    for (const code of clean) expect(scanBun(code), code).toBe(false);
  });
});

// ── 2. Pre-spawn refusals through the real bridge ───────────────────────────

describe("Bun ban -- static layer (pre-spawn refusals)", () => {
  it("refuses Bun.spawn / Bun.write / Bun.file / Bun.$ / Bun.serve / Bun.connect", async () => {
    await refuse('return Bun.spawn(["id"]);');
    await refuse('await Bun.write("/tmp/x", "y"); return 1;');
    await refuse('return Bun.file("/etc/passwd");');
    await refuse("return Bun.$`ls`;");
    await refuse("Bun.serve({ port: 0 }); return 1;");
    await refuse("return typeof Bun.connect;");
  });

  it("refuses computed and optional-chaining access", async () => {
    await refuse('return Bun["spawn"](["id"]);');
    await refuse("return Bun?.spawn;");
    await refuse('return Bun?.["file"];');
  });

  it("refuses destructuring from Bun", async () => {
    await refuse("const { spawn } = Bun; return typeof spawn;");
    await refuse("const { write: w } = Bun; return w;");
    await refuse("({ serve } = Bun); return 1;");
  });

  it("refuses globalThis/this forms, computed ones included", async () => {
    await refuse("return typeof globalThis.Bun;");
    await refuse("globalThis.Bun = 1; return 1;");
    await refuse("return typeof this.Bun;");
    await refuse("return typeof globalThis?.Bun;");
    await refuse('return typeof globalThis["Bun"];');
    await refuse('return typeof this["Bun"];');
  });

  it("refuses a reference buried in an expression or a template substitution", async () => {
    await refuse("return [Bun.spawn].length;");
    await refuse("return `${Bun.write}`;");
    await refuse("const f = () => Bun.serve; return f;");
  });

  it("accepts Bun as data: strings, comments, another object's property", async () => {
    await clean('const s = "Bun.spawn is banned"; // Bun.file("/etc/passwd")\nreturn s.length;');
    await clean('const key = "Bun"; const mod = { [key]: 1 }; return mod[key];');
    await clean('return await tools.echo({ msg: "do not use Bun.spawn; const {spawn} = Bun" });');
  });

  it("legitimate tools.* code runs unaffected (and the host's Bun use survives)", async () => {
    // Every run transpiles host-side (the import gate's Bun.Transpiler) and
    // spawns the fenced child: a clean run here proves both legs still work.
    const outcome = await bridge.run({
      code:
        'const r = await tools.echo({ msg: "hello" });\n' +
        'const found = await searchTools("echo");\n' +
        'return r + " | " + JSON.stringify(found);',
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.ok).toBe(true);
    expect(String(outcome.value)).toContain("echo:");
  });
});

// ── 3. The runtime fence (the guarantee; real children) ─────────────────────
// Each script below is CLEAN to the static pass (the reference is built at
// runtime) -- the fence is the only thing standing between it and Bun.

describe("Bun ban -- runtime fence (real child)", () => {
  it("direct eval hits the scope fence", () =>
    fenced('try { return String(eval("Bun.write")); } catch (e) { return "gated: " + String(e.message); }'));

  it("indirect eval hits the namespace fence", () =>
    fenced('try { return String((0, eval)("Bun.serve")); } catch (e) { return "gated: " + String(e.message); }'));

  it("the Function constructor hits the namespace fence", () =>
    fenced('try { return String(Function("return Bun.serve")()); } catch (e) { return "gated: " + String(e.message); }'));

  it("obfuscated computed access hits the fence", () =>
    fenced(
      "const g = globalThis;\n" +
        "try {\n" +
        '  const b = g["B" + "un"];\n' +
        '  b.spawn(["id"]);\n' +
        '  return "NO-THROW";\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
    ));

  it("destructuring from the global hits the fence", () =>
    fenced(
      "const g = globalThis;\n" +
        "try {\n" +
        '  const { spawn } = g["B" + "un"];\n' +
        '  spawn(["id"]);\n' +
        '  return "NO-THROW";\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
    ));

  it("the fence survives delete and reassignment attempts", () =>
    fenced(
      'delete globalThis["B" + "un"];\n' +
        'globalThis["B" + "un"] = 42;\n' +
        'const b = globalThis["B" + "un"];\n' +
        "try {\n" +
        '  b.spawn(["id"]);\n' +
        '  return "NO-THROW";\n' +
        "} catch (e) {\n" +
        '  return "still-gated: " + String(e.message);\n' +
        "}",
    ));
});

// ── 4. The Worker ban: static layer ─────────────────────────────────────────
// The realm hole: the Bun fence does not cross realms, so a script-spawned
// Worker would carry a fresh, REAL Bun namespace. Worker is banned outright.

describe("Worker ban -- static layer (pre-spawn refusals)", () => {
  it("flags the realistic Worker reference forms", () => {
    const banned = [
      'return new Worker("./w.js");',
      "return typeof Worker;",
      "const W = Worker; return typeof W;",
      "Worker.terminate; return 1;",
      "return new globalThis.Worker(1);",
      "return typeof this.Worker;",
      "return typeof globalThis?.Worker;",
      'return typeof globalThis["Worker"];',
      'return typeof this["Worker"];',
      "const { Worker: W } = globalThis; return typeof W;",
      "return [Worker].length;",
      "return `${Worker}`;",
      "const f = () => new Worker(1); return f;",
      // The reserved-name over-block: a bare key is the identifier.
      "const mod = { Worker: 1 }; return mod.Worker;",
    ];
    for (const code of banned) expect(scanWorker(code), code).toBe(true);
  });

  it("does not flag Worker as data: strings, comments, templates, other receivers", () => {
    const clean = [
      'const s = "new Worker(\\"./w.js\\") is banned"; return s.length;',
      '// new Worker("./w.js") would be an unfenced realm\nreturn 1;',
      '/* Worker */ return 1;',
      'const worker = "w"; const WorkerBee = 2; return worker.length + WorkerBee;',
      'const key = "Worker"; const mod = { [key]: 1 }; return mod[key];',
      "const s2 = `Worker threads in a template`; return s2.length;",
      "const re = /Worker/; return re.test(\"Worker\");",
      "return 1 + 2;",
    ];
    for (const code of clean) expect(scanWorker(code), code).toBe(false);
  });

  it("refuses new Worker(...) and the bare identifier before any child exists", async () => {
    await refuse('return new Worker("./w.js");', WORKER_GATE_ERROR);
    await refuse("return typeof Worker;", WORKER_GATE_ERROR);
    await refuse("const W = Worker; return typeof W;", WORKER_GATE_ERROR);
  });

  it("refuses globalThis/this forms, computed ones included", async () => {
    await refuse("return typeof globalThis.Worker;", WORKER_GATE_ERROR);
    await refuse("return typeof this.Worker;", WORKER_GATE_ERROR);
    await refuse("return typeof globalThis?.Worker;", WORKER_GATE_ERROR);
    await refuse('return typeof globalThis["Worker"];', WORKER_GATE_ERROR);
    await refuse('return typeof this["Worker"];', WORKER_GATE_ERROR);
  });

  it("refuses destructuring and a reference inside a template or a nested function", async () => {
    await refuse("const { Worker: W } = globalThis; return typeof W;", WORKER_GATE_ERROR);
    await refuse("return `${Worker}`;", WORKER_GATE_ERROR);
    await refuse("const f = () => new Worker(1); return f;", WORKER_GATE_ERROR);
  });

  it("accepts Worker as data: strings, comments, another object's property", async () => {
    await clean('const s = "new Worker(1) is banned"; // new Worker("./w.js")\nreturn s.length;');
    await clean('const key = "Worker"; const mod = { [key]: 1 }; return mod[key];');
    await clean(
      'return await tools.echo({ msg: "do not spawn a Worker; new Worker(1)" });',
    );
  });
});

// ── 5. The Worker ban: runtime fence (the guarantee) ────────────────────────
// Each script below is CLEAN to the static pass (the reference is built at
// runtime). The assertion is not just "it throws": a realm that came up would
// report NO-THROW or a Worker object, and the run would say so.

describe("Worker ban -- runtime fence (real child)", () => {
  it("direct eval hits the scope fence", () =>
    fenced('try { return String(eval("new Worker(1)")); } catch (e) { return "gated: " + String(e.message); }', WORKER_GATE_ERROR));

  it("indirect eval hits the globalThis fence", () =>
    fenced(
      'try {\n' +
        '  const W = (0, eval)("Worker");\n' +
        '  const w = new W("./w.js");\n' +
        '  return "NO-THROW " + typeof w;\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      WORKER_GATE_ERROR,
    ));

  it("the Function constructor hits the globalThis fence", () =>
    fenced(
      'try {\n' +
        '  return "NO-THROW " + typeof Function("return new Worker(1)")();\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      WORKER_GATE_ERROR,
    ));

  it("obfuscated computed access hits the fence, not a realm", () =>
    fenced(
      "const g = globalThis;\n" +
        "try {\n" +
        '  const W = g["W" + "orker"];\n' +
        '  const w = new W("./w.js");\n' +
        '  return "NO-THROW " + typeof w;\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      WORKER_GATE_ERROR,
    ));

  it("a realm-free floor: dropping the global yields no Worker either", async () => {
    // Unlike globalThis.Bun, globalThis.Worker is writable AND configurable,
    // so a determined script can delete it. That costs it the fence and gains
    // it nothing: the real constructor is gone with the swap, and every other
    // door to it (import, dynamic import) is refused pre-spawn.
    const outcome = await bridge.run({
      code: [
        'delete globalThis["W" + "orker"];',
        "try {\n" +
          '  const w = new globalThis["W" + "orker"](1);\n' +
          '  return "REALM " + typeof w;\n' +
          "} catch (e) {\n" +
          '  return "no-realm: " + String(e.message);\n' +
          "}",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(String(outcome.value)).toContain("no-realm:");
    expect(String(outcome.value)).not.toContain("REALM");
  });

  it("legitimate tools.* code runs unaffected (and the host keeps working)", async () => {
    const outcome = await bridge.run({
      code:
        'const r = await tools.echo({ msg: "hello" });\n' +
        'const found = await searchTools("echo");\n' +
        "const worker = { kind: \"a local object\", n: 1 };\n" +
        'return r + " | " + JSON.stringify(found) + " | " + worker.kind;',
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.ok).toBe(true);
    expect(String(outcome.value)).toContain("echo:");
  });
});
// ── 6. The node-builtin ban: static layer ───────────────────────────────────
// The no-syntax door: `process.getBuiltinModule("node:child_process")` hands
// the script the real loader for every builtin, and no import syntax is
// involved -- the import gate has nothing to see. The member sits on a
// receiver, so the scan tests the receiver instead of a global name.

describe("node-builtin ban -- static layer (pre-spawn refusals)", () => {
  it("flags the realistic process.getBuiltinModule reference forms", () => {
    const banned = [
      'return process.getBuiltinModule("node:child_process");',
      "return process?.getBuiltinModule;",
      'return process["getBuiltinModule"];',
      'return process?.["getBuiltinModule"];',
      "const { getBuiltinModule } = process; return typeof getBuiltinModule;",
      "const { getBuiltinModule: g } = process; return g;",
      "({ getBuiltinModule } = process); return 1;",
      "return typeof globalThis.process.getBuiltinModule;",
      "return typeof this.process.getBuiltinModule;",
      "return typeof globalThis?.process.getBuiltinModule;",
      "return `${process.getBuiltinModule}`;",
      "const f = () => process.getBuiltinModule; return f;",
      // The reserved-name over-block: a bare key is the identifier.
      "const mod = { getBuiltinModule: 1 }; return mod.getBuiltinModule;",
    ];
    for (const code of banned) expect(scanBuiltin(code), code).toBe(true);
  });

  it("does not flag it as data: strings, comments, templates, other receivers", () => {
    const clean = [
      'const s = "process.getBuiltinModule(\\"node:vm\\") is banned"; return s.length;',
      '// process.getBuiltinModule("node:child_process") would be the loader\nreturn 1;',
      "/* getBuiltinModule */ return 1;",
      'const key = "getBuiltinModule"; const mod = { [key]: 1 }; return mod[key];',
      "const re = /getBuiltinModule/; return re.test(\"process\");",
      "const s2 = `getBuiltinModule in a template`; return s2.length;",
      "const getBuiltins = 1; const builtin = \"node\"; return getBuiltins + builtin.length;",
      // Legitimate process use stays clean: `process` is not a reserved name.
      "const p = process; return p.pid + p.platform.length;",
      "return JSON.stringify({ env: typeof process.env, argv: process.argv.length });",
      'const mod = { process: 1 }; return mod.process;',
      "return 1 + 2;",
    ];
    for (const code of clean) expect(scanBuiltin(code), code).toBe(false);
  });

  it("refuses the member forms before any child exists", async () => {
    await refuse('return process.getBuiltinModule("node:child_process");', NODE_BUILTIN_GATE_ERROR);
    await refuse("return process?.getBuiltinModule;", NODE_BUILTIN_GATE_ERROR);
    await refuse('return process["getBuiltinModule"];', NODE_BUILTIN_GATE_ERROR);
    await refuse('return process?.["getBuiltinModule"];', NODE_BUILTIN_GATE_ERROR);
  });

  it("refuses destructuring and the global-receiver spellings", async () => {
    await refuse("const { getBuiltinModule } = process; return typeof getBuiltinModule;", NODE_BUILTIN_GATE_ERROR);
    await refuse("const { getBuiltinModule: g } = process; return g;", NODE_BUILTIN_GATE_ERROR);
    await refuse("return typeof globalThis.process.getBuiltinModule;", NODE_BUILTIN_GATE_ERROR);
    await refuse("return typeof this.process.getBuiltinModule;", NODE_BUILTIN_GATE_ERROR);
    await refuse("return typeof globalThis?.process.getBuiltinModule;", NODE_BUILTIN_GATE_ERROR);
  });

  it("accepts process.getBuiltinModule as data and lets real process use through", async () => {
    await clean('const s = "process.getBuiltinModule is banned"; // const {getBuiltinModule} = process\nreturn s.length;');
    await clean('const key = "getBuiltinModule"; const mod = { [key]: 1 }; return mod[key];');
    await clean(
      'return await tools.echo({ msg: "do not use process.getBuiltinModule; const {getBuiltinModule} = process" });',
    );
    await clean("const p = process; return p.pid > 0;");
  });
});

// ── 7. The node-builtin ban: runtime fence (the guarantee) ──────────────────
// Each script below is CLEAN to the static pass (the name is built at
// runtime), so the fence is the only thing between it and the loader.

describe("node-builtin ban -- runtime fence (real child)", () => {
  it("the member read hits the fence", () =>
    fenced(
      'const p = process;\n' +
        "try {\n" +
        '  p["getBuiltin" + "Module"]("node:child_process");\n' +
        '  return "NO-THROW";\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      NODE_BUILTIN_GATE_ERROR,
    ));

  it("indirect eval hits the fence", () =>
    fenced(
      'try {\n' +
        '  return "gated: " + String((0, eval)("process[\\"getBuiltin\\" + \\"Module\\"](\\"node:child_process\\")"));\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      NODE_BUILTIN_GATE_ERROR,
    ));

  it("the Function constructor hits the fence", () =>
    fenced(
      'try {\n' +
        '  return "gated: " + String(Function("return process.getBuiltinModule(\\"node:vm\\")")());\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      NODE_BUILTIN_GATE_ERROR,
    ));

  it("obfuscated computed access and runtime destructuring hit the fence", () =>
    fenced(
      "const g = process;\n" +
        "try {\n" +
        '  const { ["getBuiltin" + "Module"]: load } = g;\n' +
        '  load("node:child_process");\n' +
        '  return "NO-THROW";\n' +
        "} catch (e) {\n" +
        '  return "gated: " + String(e.message);\n' +
        "}",
      NODE_BUILTIN_GATE_ERROR,
    ));

  it("the floor: deleting the configurable property recovers no loader", async () => {
    // process.getBuiltinModule is an own, writable, CONFIGURABLE data
    // property, so a script can delete the fence. It costs the script the
    // fence and gains it nothing: the property is gone, not restored.
    const outcome = await bridge.run({
      code: [
        'delete process["getBuiltin" + "Module"];',
        "try {\n" +
          '  process["getBuiltin" + "Module"]("node:child_process");\n' +
          '  return "DOOR " + typeof process["getBuiltin" + "Module"];\n' +
          "} catch (e) {\n" +
          '  return "no-door: " + e.constructor.name;\n' +
          "}",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(String(outcome.value)).toContain("no-door: TypeError");
    expect(String(outcome.value)).not.toContain("DOOR");
  });

  it("the floor: reassigning the property recovers no loader", async () => {
    const outcome = await bridge.run({
      code: [
        'process["getBuiltin" + "Module"] = 42;',
        "try {\n" +
          '  process["getBuiltin" + "Module"]("node:child_process");\n' +
          '  return "DOOR";\n' +
          "} catch (e) {\n" +
          '  return "no-door: " + String(e.message);\n' +
          "}",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(String(outcome.value)).toContain("no-door:");
    expect(String(outcome.value)).not.toContain("DOOR");
  });

  it("the floor: the real reference lives nowhere else the script can reach", async () => {
    // The swap is only the whole fence because the property is OWN and unique:
    // no prototype copy, no second own property on process carrying it, no
    // global alias, and globalThis.process is the same object. If a Bun
    // release moves the loader anywhere in that set, this test says so.
    const outcome = await bridge.run({
      code: [
        'let o = Object.getPrototypeOf(process), proto = "none";',
        'while (o) { const d = Object.getOwnPropertyDescriptor(o, "getBuiltin" + "Module"); if (d) { proto = "copy"; break; } o = Object.getPrototypeOf(o); }',
        'const fence = process["getBuiltin" + "Module"];',
        'const twins = Object.getOwnPropertyNames(process).filter((k) => { try { return process[k] === fence; } catch { return false; } });',
        "const g = globalThis;",
        'const aliases = Object.getOwnPropertyNames(g).filter((k) => { try { return g[k] === fence; } catch { return false; } });',
        'return JSON.stringify({ proto, twins, aliases, sameObject: g.process === process });',
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    const shape = JSON.parse(String(outcome.value)) as {
      proto: string;
      twins: string[];
      aliases: string[];
      sameObject: boolean;
    };
    expect(shape.proto).toBe("none");
    expect(shape.twins).toEqual(["getBuiltinModule"]); // only the fenced slot
    expect(shape.aliases).toEqual([]); // not aliased onto a global
    expect(shape.sameObject).toBe(true); // one process object, one fence
  });

  it("legitimate process use is unaffected (the fence is one property)", async () => {
    const outcome = await bridge.run({
      code: [
        "const p = process;",
        "return JSON.stringify({",
        "  pid: p.pid > 0,",
        "  platform: p.platform,",
        "  argv: Array.isArray(p.argv),",
        "  cwd: typeof p.cwd(),",
        "  hr: typeof p.hrtime.bigint,",
        "  mem: typeof p.memoryUsage().rss,",
        "  env: typeof p.env,",
        "});",
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(String(outcome.value)).toContain('"pid":true');
    expect(String(outcome.value)).toContain('"hr":"function"');
  });

  it("legitimate tools.* code runs unaffected (and the host keeps working)", async () => {
    const outcome = await bridge.run({
      code: [
        'const r = await tools.echo({ msg: "hello" });',
        'const found = await searchTools("echo");',
        'const p = process; return r + " | " + JSON.stringify(found) + " | " + (p.pid > 0);',
      ].join("\n"),
      toolNames: ["echo"],
      timeoutMs: 20_000,
      dispatch,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.ok).toBe(true);
    expect(String(outcome.value)).toContain("echo:");
  });
});