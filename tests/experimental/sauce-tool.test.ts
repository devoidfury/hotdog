// sauce P3: the model-facing tool (DESIGN 7.2) -- the envelope discipline
// (codemode's resolveRunOptions shape), the schema, and execute() end to
// end through the real seam. Also pins the P3 broker additions: read,
// list_dir, the grep list fan-out (the glob composition), the sugar
// external-program door (2.6.6), and the env-record conversion (the json
// builtin feeds the exec env gate).
//
// The data dir is pinned per file (the notes-store test's pattern): the
// tool mints run journals under joinDataDir("sauce"), so tests must not
// touch the real cache.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Workspace } from "@utils/workspace.ts";
import { compileApprovalRules } from "@utils/approvals/rules.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import type { CoreContext } from "@core/extensions/types.ts";
import { SauceTool, resolveRunOptions } from "@experimental/sauce/host/tool.ts";
import { clearSessionCwdState } from "@experimental/sauce/index.ts";
import { SAUCE_TOOL_NAME } from "@experimental/sauce/options.ts";

// ── harness ─────────────────────────────────────────────────────────────────

function tmpWs(files: Record<string, string> = {}): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "sauce-tool-"));
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return new Workspace(dir);
}

const ALLOW = () => compileApprovalRules({ default: "allow" });

let dataRoot: string;
const savedDataDir = process.env.HOTDOG_DATA_DIR;

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "sauce-tool-data-"));
  process.env.HOTDOG_DATA_DIR = dataRoot;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.HOTDOG_DATA_DIR;
  else process.env.HOTDOG_DATA_DIR = savedDataDir;
});

function tool(ws: Workspace, rules = ALLOW()): { t: SauceTool; ctx: ToolContext } {
  return {
    t: new SauceTool({} as CoreContext, { rules }),
    ctx: new ToolContext({ workspace: ws }),
  };
}

function seeded(): Workspace {
  return tmpWs({
    "note.txt": "line one\nline two\nline three\n",
    "src/a.ts": "export const alpha = 1;\n// resolveSafe lives here\n",
    "src/b.ts": "export const beta = 2;\n",
  });
}

// ── envelope (resolveRunOptions) ────────────────────────────────────────────

describe("tool: envelope discipline", () => {
  it("a valid envelope resolves with defaults and notes", () => {
    const r = resolveRunOptions({ source: "read \"f\"" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.opts.source).toBe("read \"f\"");
    expect(r.opts.timeoutMs).toBe(60_000);
    expect(r.opts.maxOutputChars).toBe(40_000);
    expect(r.opts.envelopeNotes.join(" ")).toContain("default");
  });

  it("unknown parameters refuse", () => {
    const r = resolveRunOptions({ source: "x", code: "y" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("unknown parameter");
    expect(r.error).toContain("code");
  });

  it("a missing or empty source refuses", () => {
    expect(resolveRunOptions({}).ok).toBe(false);
    expect(resolveRunOptions({ source: "   " }).ok).toBe(false);
    expect(resolveRunOptions(null).ok).toBe(false);
  });

  it("timeout_ms above the ceiling clamps down with a note", () => {
    const r = resolveRunOptions({ source: "x", timeout_ms: 999_999 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.opts.timeoutMs).toBe(300_000);
    expect(r.opts.envelopeNotes.join(" ")).toContain("clamped down");
  });

  it("max_output_chars above the cap clamps down", () => {
    const r = resolveRunOptions({ source: "x", max_output_chars: 999_999 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.opts.maxOutputChars).toBe(40_000);
  });

  it("a non-integer timeout refuses", () => {
    const r = resolveRunOptions({ source: "x", timeout_ms: 1.5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("positive integer");
  });
});

// ── schema ──────────────────────────────────────────────────────────────────

describe("tool: schema", () => {
  it("the def carries the envelope, the doctrine, and no loose keys", () => {
    const { t } = tool(seeded());
    const def = t.toToolDef();
    expect(def?.function.name).toBe(SAUCE_TOOL_NAME);
    const params = def?.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(params.required).toEqual(["source"]);
    expect(params.additionalProperties).toBe(false);
    expect(Object.keys(params.properties).sort()).toEqual(["max_output_chars", "source", "timeout_ms"]);
    expect(def?.function.description).toContain("argv only");
    expect(t.metadata.sideEffects).toBe(true);
    expect(t.metadata.difficulty).toBe(4);
  });
});

// ── execute: end to end through the seam ────────────────────────────────────

describe("tool: execute end to end", () => {
  it("runs a program and returns the assembled result", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `read_lines "note.txt" | head 2` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("line one");
    expect(r.output).toContain("line two");
    expect(r.output).not.toContain("line three");
    expect(r.output).toContain("Tool calls (host-recorded):");
    expect(r.output).toContain("read_lines(");
  });

  it("a bad envelope is a model-fixable error with a hint", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ code: "x" }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toContain("unknown parameter");
    expect(r.hint).toContain("source");
  });

  it("a missing workspace refuses before running", async () => {
    const { t } = tool(seeded());
    const r = await t.execute({ source: "read \"note.txt\"" }, new ToolContext({}));
    expect(r.success).toBe(false);
    expect(r.error).toContain("workspace");
  });

  it("the sugar external door runs a program (2.6.6)", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `echo hi from sugar` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("hi from sugar");
    expect(r.output).toContain("exit_code");
  });

  it("write then read back", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `write "out.txt" "written by sauce"\nread "out.txt"` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("written by sauce");
  });

  it("the gate-off posture runs inner ops ungated", async () => {
    // A core whose userGate block is off: the tool resolves allow rules
    // (no prompts, no enforcement -- the operator's posture) and the run
    // proceeds.
    const t = new SauceTool({ config: { userGate: { enabled: false } } } as unknown as CoreContext);
    const ws = seeded();
    const r = await t.execute({ source: `write "gateoff.txt" "x"` }, new ToolContext({ workspace: ws }));
    expect(r.success).toBe(true);
  });

  it("the env record crosses the boundary (json feeds the exec env gate)", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute(
      { source: `exec(["env"], env: json("{\\"TZ\\": \\"UTC\\"}"))` },
      ctx,
    );
    expect(r.success).toBe(true);
    expect(r.output).toContain("TZ=UTC");
  });

  it("a non-allowlisted env name is a hard refusal (never a silent drop)", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute(
      { source: `exec(["env"], env: json("{\\"PATH\\": \\"/tmp\\"}"))` },
      ctx,
    );
    expect(r.success).toBe(false);
    expect(r.output + (r.error ?? "")).toContain("PATH");
  });
});

// ── the P3 broker additions ─────────────────────────────────────────────────

describe("tool: read / list_dir / the grep list fan-out", () => {
  it("read returns the file contents (the cat case)", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `read "note.txt"` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("line one");
  });

  it("list_dir lists a directory (directories carry /)", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `list_dir "."` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("src/");
    expect(r.output).toContain("note.txt");
  });

  it("list_dir on a file is a clean error", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `list_dir "note.txt"` }, ctx);
    expect(r.success).toBe(false);
  });

  it("the grep list fan-out searches every globbed file (6.3 family 1)", async () => {
    const { t, ctx } = tool(seeded());
    // The design's spelling: the glob pattern is ROOTED (includes the
    // directory), so its results resolve against the working directory.
    const r = await t.execute(
      { source: `grep("resolveSafe", lines(glob("src/**/*.ts"))) | head 5` },
      ctx,
    );
    expect(r.success).toBe(true);
    expect(r.output).toContain("resolveSafe lives here");
  });

  it("the plain grep form searches a directory recursively", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute({ source: `grep "beta" "src" | head 5` }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("beta");
  });

  it("a path escape in the fan-out refuses the whole op", async () => {
    const { t, ctx } = tool(seeded());
    const r = await t.execute(
      { source: `grep("x", lines(glob("*", "../../")))` },
      ctx,
    );
    expect(r.success).toBe(false);
  });
});// ── per-session cwd persistence through the tool layer ───────────────────────

describe("tool: per-session cwd persistence", () => {
  function sessionTool(ws: Workspace, sessionId: string): { t: SauceTool; ctx: ToolContext } {
    return {
      t: new SauceTool({} as CoreContext, { rules: ALLOW() }),
      ctx: new ToolContext({ workspace: ws, agent: { sessionId } }),
    };
  }

  // The cwd store is process-wide: every case starts clean.
  afterEach(() => clearSessionCwdState());

  it("cd in one call persists to the next call in the same session", async () => {
    const { t, ctx } = sessionTool(seeded(), "s1");
    const cd = await t.execute({ source: `cd "src"` }, ctx);
    expect(cd.success).toBe(true);
    // The next call starts inside src: b.ts is found, the root's note.txt is not.
    const hit = await t.execute({ source: `read "b.ts"` }, ctx);
    expect(hit.success).toBe(true);
    expect(hit.output).toContain("beta");
    const miss = await t.execute({ source: `read "note.txt"` }, ctx);
    expect(miss.success).toBe(false);
  });

  it("two sessions keep independent cwds", async () => {
    const ws = seeded();
    const a = sessionTool(ws, "s1");
    const b = sessionTool(ws, "s2");
    await a.t.execute({ source: `cd "src"` }, a.ctx);
    // s2 never moved: still at the root.
    const rootB = await b.t.execute({ source: `read "note.txt"` }, b.ctx);
    expect(rootB.success).toBe(true);
    expect(rootB.output).toContain("line one");
    // And s1's cd did not leak back: it is still inside src.
    const deepA = await a.t.execute({ source: `read "b.ts"` }, a.ctx);
    expect(deepA.success).toBe(true);
    expect(deepA.output).toContain("beta");
  });
});