// sauce P2: the operation bridge -- the single mediation seam (DESIGN 4.1).
//
// The interpreter's only side-effect channel is the command table; every
// effect is one mediated operation. The broker runs, per operation, in order
// (4.1):
//   1. Validate   -- the op's envelope shape; unknown fields refuse (codemode
//                    envelope doctrine: tighten, never loosen).
//   2. Resolve    -- every fs-bearing path through Workspace.resolveSafe
//                    (3.3: roots + denylist, lexical and realpath). sauce adds
//                    no new path code. A refusal happens BEFORE the gate, so
//                    a denied program never even reaches decide().
//   3. Approvals  -- build the ApprovalCall (extractTargets), run decide()
//                    (rules.ts:506) under the session's compiled rule-set.
//                    Read-only ops pass under the default rules; mutating ops
//                    prompt exactly as a model-issued call. A denial or an
//                    unanswered ask refuses the operation (fail closed).
//   4. Budgets    -- the run's operation cap (4.1 step 4, codemode's
//                    255-call doctrine); exhaustion errors the program (the
//                    fatal op_limit kind), never silently truncates. Output
//                    bytes/items are charged by the command wrapper through
//                    the evaluator's 5.3 caps.
//   5. Execute    -- dispatch to the existing implementation (3.1): the core
//                    read/grep/find/overwrite tools, the exec spawn plane
//                    (agentSpawnEnv, process group, planFor fence, env gate),
//                    and the cd state. Inside the existing fence for spawns.
//   6. Log        -- op_started (fsync'd BEFORE the effect) and
//                    op_result/op_refused records with parent attribution
//                    (the codemode inner-call pattern).
//
// The exec op is the shell door: it carries the argv shellCall descriptor
// (3.2), so bash-anchored rules decide it -- `bash.cmd=rm` vetoes
// `exec ["rm", ...]`, `bash.cmd=git` admits `exec ["git", ...]`, with no new
// rule vocabulary. chmod is REFUSED in v1 (settled open item 1: the jail makes
// it mostly moot); the refusal is at validate, so no rule can admit it.

import type { Workspace } from "@utils/workspace.ts";
import { PathEscapeError } from "@utils/workspace.ts";
import { readdir } from "node:fs/promises";
import { extractTargets } from "@utils/approvals/index.ts";
import { decide } from "@utils/approvals/rules.ts";
import type { ApprovalCall, ApprovalDecision, ApprovalRules } from "@utils/approvals/rules.ts";
import type { ShellCallSpec } from "@core/extensions/tool-registry.ts";
import { ToolContext } from "@core/extensions/tool-context.ts";
import { INTERNAL_MAX_OUTPUT_LINES } from "@core/extensions/tool-utils.ts";
import { AssistantRetryableError } from "@core/error.ts";
import type { ToolResult } from "@core/extensions/tool-utils.ts";
import { ReadTool } from "@extensions/core-tools/read.ts";
import { GrepTool } from "@extensions/core-tools/grep.ts";
import { FindTool } from "@extensions/core-tools/find.ts";
import { OverwriteTool } from "@extensions/core-tools/overwrite.ts";
import type { SauceErrorKind } from "../errors.ts";
import type { SauceValue } from "../value.ts";
import {
  EXEC_ENV_ALLOW_DEFAULT,
  EXEC_KILL_GRACE_MS,
  EXEC_MAX_OUTPUT_CHARS,
  EXEC_TIMEOUT_DEFAULT_MS,
  EXEC_TIMEOUT_MAX_MS,
  MAX_OPS,
} from "../options.ts";
import type { SauceJournal } from "./journal.ts";
import { resolveExecEnvelope, spawnExec, type ExecOutcome } from "./exec-plane.ts";
import type { DigestRow } from "./digest.ts";

/** Shipped coreTools defaults (src/extensions/core-tools/extension.json):
 *  the broker constructs the implementations at the same posture the core
 *  tools run at; injection overrides for tests. */
const DEFAULT_READ_LIMIT = 500;
const DEFAULT_MAX_IMAGE_SIZE = 10_485_760;
const DEFAULT_GREP_MAX_RESULTS = 100;
const DEFAULT_FIND_MAX_RESULTS = 200;

/** The glob recursion recovery hint (test-flight-3 defect 2): appended to
 *  an EMPTY glob result whose pattern carries no `**` and no depth kwarg --
 *  the undiscoverable-recursion class. `*` never crosses `/` in a pattern
 *  containing one; a pattern without `/` matches file names at any depth
 *  (the shipped fd's basename rule), so the hint teaches the recursion form
 *  rather than claiming the flat result was wrong. */
const GLOB_RECURSION_HINT =
  "hint: the pattern has no `**` -- `*` does not cross `/` in a pattern containing `/`, so `src/*.ts` stays one level under src; add `**` for recursion (glob \"src/**/*.ts\") or pass depth: N to bound the walk";

/** The result of one mediated operation. `value` is what the sauce program
 *  sees; `output` is the text rendering for the digest, the journal and the
 *  result assembly; a failure carries `kind` (the sauce error the command
 *  wrapper throws) plus `error`/`hint`. */
export interface BrokerResult {
  ok: boolean;
  value: SauceValue | null;
  output: string;
  error: string | null;
  hint: string | null;
  kind: SauceErrorKind | null;
  /** Facts for the digest row and the journal (exit_code, fence, ms, ...). */
  meta: Record<string, string>;
}

export interface BrokerTools {
  read: ReadTool;
  grep: GrepTool;
  find: FindTool;
  write: OverwriteTool;
}

export interface SauceBrokerOptions {
  workspace: Workspace;
  /** The session's compiled rule-set (user-gate's decide() input). */
  rules: ApprovalRules;
  journal: SauceJournal;
  /** Run-scoped cancellation: kills in-flight spawns, fails asks closed. */
  abortSignal?: AbortSignal;
  /** Per-exec timeout knobs (defaults = the shipped bashTool values; the
   *  production wiring reads the bashTool config block, 5.4). */
  execTimeoutMs?: number;
  execMaxTimeoutMs?: number;
  execKillGraceMs?: number;
  execMaxOutputChars?: number;
  /** The env gate: names a model-set `env` may carry (default = codemode's
   *  shipped allowlist; unset allows NOTHING -- fail closed). */
  execModelEnvAllow?: readonly string[];
  envScrubExtra?: readonly string[];
  envScrubbing?: boolean;
  /** Fence override: undefined = probe; null = force a plain spawn (tests). */
  fenceBinary?: string | null;
  /** The ask handler. ABSENT = fail closed: a headless run cannot prompt, so
   *  an ask verdict refuses the operation (DESIGN 4.1: "fail pending
   *  approvals closed"). */
  ask?: (call: ApprovalCall, decision: ApprovalDecision) => Promise<boolean>;
  /** Operation cap (default MAX_OPS). */
  maxOps?: number;
  /** The fence scratch dir (created if missing; bwrap binds it as /tmp). */
  scratch?: string;
  /** Repo root for the fence plan (default: the workspace root). */
  repoRoot?: string;
  /** Run id for journal records. */
  runId?: string;
  /** The cd state's starting point (ruling B): an ABSOLUTE, resolveSafe'd
   *  path from the session's persisted state. Default: the workspace root.
   *  The runner (host/run.ts) re-resolves persisted state against the
   *  workspace before handing it over, so the broker trusts this value the
   *  way it trusts workspace.root. */
  initialCwd?: string;
  /** Tool implementations (defaults: the core tools at shipped defaults). */
  tools?: Partial<BrokerTools>;
}

/** The argv shellCall descriptor sauce's exec op presents (3.2): the same
 *  shape codemode's exec carries, read by resolveShellCall through
 *  parseArgvCall. envSpawnGated: the env gate refuses at spawn, so the
 *  approvals layer skips the bash env-flag demotion for this door. */
const EXEC_SHELL_CALL: ShellCallSpec = {
  shape: "argv",
  commandParam: "command",
  argsParam: "args",
  envSpawnGated: true,
};

function readShellCall(toolName: string): ShellCallSpec | undefined {
  return toolName === "sauce.exec" ? EXEC_SHELL_CALL : undefined;
}

/** A record value (2.2: records are data; no prototype chain). */
function rec(entries: Array<[string, SauceValue]>): Map<string, SauceValue> {
  return new Map(entries);
}

export class SauceBroker {
  #workspace: Workspace;
  #rules: ApprovalRules;
  #journal: SauceJournal;
  #tools: BrokerTools;
  #ask: ((call: ApprovalCall, decision: ApprovalDecision) => Promise<boolean>) | undefined;
  #abortSignal: AbortSignal | undefined;
  #maxOps: number;
  #scratch: string;
  #repoRoot: string;
  #runId: string;
  #ops = 0;
  #seq = 0;
  #digest: DigestRow[] = [];
  /** The cd state (DESIGN's fifth family): an absolute, resolveSafe'd path.
   *  Relative fs paths and execs resolve against it. */
  #cwd: string;
  #toolCtx: ToolContext;
  #execModelEnvAllow: readonly string[];
  #fenceBinary: string | null | undefined;
  #envScrubExtra: readonly string[] | undefined;
  #envScrubbing: boolean;
  #execTimeoutMs: number;
  #execMaxTimeoutMs: number;
  #execKillGraceMs: number;
  #execMaxOutputChars: number;

  constructor(opts: SauceBrokerOptions) {
    this.#workspace = opts.workspace;
    this.#rules = opts.rules;
    this.#journal = opts.journal;
    this.#ask = opts.ask;
    this.#abortSignal = opts.abortSignal;
    this.#maxOps = opts.maxOps ?? MAX_OPS;
    this.#runId = opts.runId ?? "sauce";
    this.#cwd = opts.initialCwd ?? opts.workspace.root;
    this.#toolCtx = new ToolContext({ workspace: opts.workspace });
    this.#execModelEnvAllow = opts.execModelEnvAllow ?? EXEC_ENV_ALLOW_DEFAULT;
    this.#fenceBinary = opts.fenceBinary;
    this.#envScrubExtra = opts.envScrubExtra;
    this.#envScrubbing = opts.envScrubbing ?? true;
    this.#execTimeoutMs = opts.execTimeoutMs ?? EXEC_TIMEOUT_DEFAULT_MS;
    this.#execMaxTimeoutMs = opts.execMaxTimeoutMs ?? EXEC_TIMEOUT_MAX_MS;
    this.#execKillGraceMs = opts.execKillGraceMs ?? EXEC_KILL_GRACE_MS;
    this.#execMaxOutputChars = opts.execMaxOutputChars ?? EXEC_MAX_OUTPUT_CHARS;
    this.#scratch = opts.scratch ?? `${opts.workspace.root}/.sauce-scratch`;
    this.#repoRoot = opts.repoRoot ?? opts.workspace.root;
    this.#tools = {
      read: opts.tools?.read ?? new ReadTool({ readLimit: DEFAULT_READ_LIMIT, maxImageSize: DEFAULT_MAX_IMAGE_SIZE }),
      grep: opts.tools?.grep ?? new GrepTool({ maxResults: DEFAULT_GREP_MAX_RESULTS, maxOutputLines: INTERNAL_MAX_OUTPUT_LINES }),
      find: opts.tools?.find ?? new FindTool({ maxResults: DEFAULT_FIND_MAX_RESULTS, maxOutputLines: INTERNAL_MAX_OUTPUT_LINES }),
      write: opts.tools?.write ?? new OverwriteTool(),
    };
  }

  /** The current working directory (the cd family's state). */
  get cwd(): string {
    return this.#cwd;
  }

  /** Operations mediated so far (the cap's counter). */
  get opCount(): number {
    return this.#ops;
  }

  /** The host-recorded digest rows so far (one per mediated operation, in
   *  arrival order). The run assembly renders them under the digest caps. */
  getDigest(): readonly DigestRow[] {
    return this.#digest;
  }

  /**
   * Mediate one operation. Never throws for an operation-level problem: a
   * refusal, a denial, a budget exhaustion or an implementation failure all
   * come back as a BrokerResult (the command wrapper turns a failure into the
   * sauce error its kind names).
   */
  async handle(op: string, args: unknown): Promise<BrokerResult> {
    const started = Date.now();
    const result = await this.#dispatch(op, args);
    this.#pushDigest(op, args, result, Date.now() - started);
    return result;
  }

  async #dispatch(op: string, args: unknown): Promise<BrokerResult> {
    this.#ops += 1;
    if (this.#ops > this.#maxOps) {
      return this.#refuse(
        "op_limit",
        `sauce: operation cap exceeded (${this.#maxOps} operations per run; ${this.#ops - 1} applied)`,
        "the program did too many mediated operations; split it into smaller runs (4.1: exhaustion errors the program, applied operations are not undone)",
        {},
      );
    }
    switch (op) {
      case "grep":
        return this.#opGrep(args);
      case "glob":
        return this.#opGlob(args);
      case "find":
        return this.#opFind(args);
      case "read":
        return this.#opReadFile(args, "read");
      case "read_lines":
        return this.#opReadFile(args, "read_lines");
      case "write":
        return this.#opWrite(args);
      case "list_dir":
        return this.#opListDir(args);
      case "exec":
        return this.#opExec(args);
      case "cd":
        return this.#opCd(args);
      default:
        return this.#refuse(
          "denied",
          `sauce: unknown operation '${op}'`,
          "the operation vocabulary is frozen (2.4): grep, glob, find, read, read_lines, write, list_dir, cd, exec",
          {},
        );
    }
  }

  // ── per-op handlers ───────────────────────────────────────────────────────

  /**
   * grep(pattern, path). The path is a string (a file or directory) or a
   * LIST of strings -- the glob composition `grep("PAT", lines(glob("X")))`
   * (6.3 family 1). A list fans out inside ONE mediated operation: every
   * path resolves through resolveSafe first (an escape refuses the whole
   * op), the gate sees the resolved targets (extractTargets reads array
   * path params as one target per element), and the core grep tool runs
   * per path with its own caps. One grep request is one operation -- the
   * op cap counts requests, not the files behind them.
   */
  async #opGrep(args: unknown): Promise<BrokerResult> {
    const v = grepParams(args);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    const paths: string[] = [];
    if (v.path !== undefined) {
      const list = Array.isArray(v.path) ? v.path : [v.path];
      for (const p of list) {
        try {
          paths.push(this.#workspace.resolveSafe(this.#relativeToCwd(p)));
        } catch (e) {
          return this.#refusalFromEscape(e, p);
        }
      }
    }
    const gateValues: Record<string, unknown> = { pattern: v.pattern };
    if (v.path !== undefined) gateValues.path = Array.isArray(v.path) ? paths : paths[0];
    const gate = await this.#gate("sauce.grep", gateValues);
    if (!gate.ok) return gate.result;
    const started = Date.now();
    // The core tool's own knobs ride the envelope (the exec op's kwargs
    // idiom); they change what the tool reports, never what it may touch,
    // so the gate sees the targets alone.
    const knobs: Record<string, unknown> = {};
    if (v.type !== undefined) knobs.type = v.type;
    if (v.maxResults !== undefined) knobs.max_results = v.maxResults;
    if (v.context !== undefined) knobs.context = v.context;
    if (v.ignoreCase !== undefined) knobs.ignore_case = v.ignoreCase;
    await this.#logStarted("grep", { pattern: v.pattern, path: gateValues.path, ...knobs });
    const outputs: string[] = [];
    for (const resolved of paths) {
      const r = await this.#tools.grep.execute({ pattern: v.pattern, path: resolved, ...knobs }, this.#toolCtx);
      if (!r.success) return this.#logResult("grep", "sauce.grep", failure(r), started);
      outputs.push(r.output);
    }
    const output = outputs.join("\n");
    return this.#logResult(
      "grep",
      "sauce.grep",
      { ok: true, value: output, output, error: null, hint: null, kind: null, meta: { paths: String(paths.length) } },
      started,
    );
  }

  async #opGlob(args: unknown): Promise<BrokerResult> {
    return this.#opFileSearch(args, "glob", true);
  }

  async #opFind(args: unknown): Promise<BrokerResult> {
    return this.#opFileSearch(args, "find", false);
  }

  /** glob / find: one mediated operation over the core find tool (3.1).
   *  sauce's find IS the mediated find -- pattern, path, depth: -- not GNU
   *  find (test-flight-3 defect 3); glob is its pattern sibling. `depth`
   *  bounds the walk (levels below the search path; fd's --max-depth /
   *  find's -maxdepth). The glob op adds the recursion recovery hint (flight
   *  -3 defect 2): an EMPTY result whose pattern carries no `**` and no
   *  depth gets the hint appended to the value -- the way the read page's
   *  truncation marker is -- because an undiscoverable `**` is how a glob
   *  silently under-reports. */
  async #opFileSearch(args: unknown, name: "glob" | "find", globHint: boolean): Promise<BrokerResult> {
    const v = stringParams(args, ["pattern"], ["path", "max_results", "depth"]);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    const depth = depthParam(v.opt.depth);
    if (depth === null) {
      return this.#refuse(
        "denied",
        `sauce: \`depth\` must be an integer >= 1 (the walk's depth bound; got ${JSON.stringify(v.opt.depth)})`,
        `depth is a keyword of the call form: ${name}("pat", "dir", depth: 2)`,
        {},
      );
    }
    return this.#fsOp(`sauce.${name}`, name, { ...v.req, ...v.opt }, async (resolved) => {
      const pattern = v.req.pattern!; // required + string-validated by stringParams
      const input: Record<string, unknown> = { pattern };
      if (resolved !== undefined) input.path = resolved;
      if (v.opt.max_results !== undefined) input.max_results = v.opt.max_results;
      if (depth !== undefined) input.depth = depth;
      const r = await this.#tools.find.execute(input, this.#toolCtx);
      if (!r.success) return failure(r);
      if (globHint && isEmptyResult(r) && !pattern.includes("**") && depth === undefined) {
        const output = `${r.output}\n${GLOB_RECURSION_HINT}`;
        return { ok: true, value: output, output, error: null, hint: null, kind: null, meta: {} };
      }
      return textResult(r);
    });
  }

  /** read / read_lines: the file's contents through the core read tool
   *  (3.1 maps both names to the same implementation -- read is the
   *  scalar/cat view, read_lines the lines view; the pipeline seams do the
   *  text<->lines conversion either way). The core tool's own paging rides
   *  as optional kwargs (`limit`, `offset`); the default page is never
   *  silent -- a truncated page with no explicit limit carries a marker. */
  async #opReadFile(args: unknown, name: "read" | "read_lines"): Promise<BrokerResult> {
    const v = stringParams(args, ["path"], ["limit", "offset"]);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    const limit = pagingParam(v.opt.limit, 1);
    if (limit === null) {
      return this.#refuse(
        "denied",
        `sauce: \`limit\` must be an integer >= 1 (the number of lines to return; got ${JSON.stringify(v.opt.limit)})`,
        `limit is a keyword of the call form: read("f", limit: 500, offset: 1000)`,
        {},
      );
    }
    const offset = pagingParam(v.opt.offset, 0);
    if (offset === null) {
      return this.#refuse(
        "denied",
        `sauce: \`offset\` must be an integer >= 0 (the number of lines to skip; got ${JSON.stringify(v.opt.offset)})`,
        `offset is a keyword of the call form: read("f", limit: 500, offset: 1000)`,
        {},
      );
    }
    return this.#fsOp(`sauce.${name}`, name, { ...v.req, ...v.opt }, async (resolved) => {
      const input: Record<string, unknown> = { path: resolved };
      if (limit !== undefined) input.limit = limit;
      if (offset !== undefined) input.offset = offset;
      const r = await this.#tools.read.execute(input, this.#toolCtx);
      if (!r.success) return failure(r);
      // An explicit limit is the caller's chosen window: no marker. The
      // default page must never read as the whole file: when it truncated,
      // the value carries an explicit marker and the row's meta reflects it.
      if (limit === undefined) {
        const marked = markedPage(r, name, v.req.path!, offset ?? 0);
        if (marked !== null) return marked;
      }
      return textResult(r);
    });
  }

  /** list_dir(path): a depth-1 directory listing through the same
   *  resolveSafe boundary (3.1's list_dir row: Workspace + fs primitives).
   *  Directories carry a "/" suffix, matching the read tool's own listing
   *  convention; entries are sorted. */
  async #opListDir(args: unknown): Promise<BrokerResult> {
    const v = stringParams(args, ["path"], []);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    return this.#fsOp("sauce.list_dir", "list_dir", { ...v.req, ...v.opt }, async (resolved) => {
      let entries;
      try {
        entries = await readdir(resolved!, { withFileTypes: true });
      } catch (e) {
        return this.#fromThrow(e);
      }
      const names = entries
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .sort();
      return {
        ok: true,
        value: names,
        output: names.join("\n"),
        error: null,
        hint: null,
        kind: null,
        meta: { entries: String(names.length) },
      };
    });
  }

  async #opWrite(args: unknown): Promise<BrokerResult> {
    const v = stringParams(args, ["path", "content"], []);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    return this.#fsOp("sauce.write", "write", { ...v.req, ...v.opt }, async (resolved) => {
      // stringParams validated both required params as strings.
      const content = v.req.content!;
      const r = await this.#tools.write.execute({ path: resolved, content }, this.#toolCtx);
      if (!r.success) return failure(r);
      // The overwrite tool reports { path, filesize_after }; the sauce record
      // names the bytes actually written (after any line-ending style apply).
      let bytes = Buffer.byteLength(content, "utf-8");
      try {
        const parsed = JSON.parse(r.output) as { filesize_after?: unknown };
        if (typeof parsed.filesize_after === "number") bytes = parsed.filesize_after;
      } catch {
        // Unparseable report: the content's own byte count stands.
      }
      return {
        ok: true,
        value: rec([
          ["path", v.req.path!],
          ["bytes", bytes],
        ]),
        output: r.output,
        error: null,
        hint: null,
        kind: null,
        meta: {},
      };
    });
  }

  async #opCd(args: unknown): Promise<BrokerResult> {
    const v = stringParams(args, ["path"], []);
    if (!v.ok) return this.#refuse("denied", v.error, v.hint, {});
    return this.#fsOp("sauce.cd", "cd", { ...v.req, ...v.opt }, async (resolved) => {
      this.#cwd = resolved!;
      return {
        ok: true,
        value: null,
        output: resolved!,
        error: null,
        hint: null,
        kind: null,
        meta: { cwd: resolved! },
      };
    });
  }

  async #opExec(args: unknown): Promise<BrokerResult> {
    // 1. Validate + env gate (hard refusal, never a silent drop).
    const resolved = resolveExecEnvelope(args, this.#execModelEnvAllow);
    if (!resolved.ok) {
      return this.#refuse("denied", resolved.error, resolved.hint ?? null, {});
    }
    const env = resolved.envelope;
    // chmod is REFUSED in v1 (settled open item 1): the refusal is at
    // validate, so no rule can admit it. The jail makes chmod mostly moot.
    const base = env.command.split("/").pop() ?? env.command;
    if (base === "chmod") {
      return this.#refuse(
        "denied",
        "sauce: chmod is refused in v1",
        "the spawn fence already denies permission changes outside the workspace; run chmod on the host if you truly need it",
        {},
      );
    }
    // 2. Resolve the cwd: an explicit `cwd` resolves against the current
    //    directory; the default is the cd state. Both stay in the workspace.
    let cwd = this.#cwd;
    if (env.cwd !== undefined) {
      try {
        cwd = this.#workspace.resolveSafe(this.#relativeToCwd(env.cwd));
      } catch (e) {
        return this.#refusalFromEscape(e, env.cwd);
      }
    }
    // 3. Approvals: the argv shellCall descriptor (3.2) -- bash-anchored
    //    rules decide this door (bash.cmd=rm vetoes exec ["rm", ...]).
    const gate = await this.#gate("sauce.exec", { command: env.command, args: env.args, env: env.env });
    if (!gate.ok) return gate.result;
    // 5. Execute + 6. Log (op_started is fsync'd before the spawn).
    const started = Date.now();
    await this.#logStarted("exec", { command: env.command, args: env.args });
    const outcome = await spawnExec({
      command: env.command,
      args: env.args,
      env: env.env,
      cwd,
      timeoutMs: env.timeoutMs,
      abortSignal: this.#abortSignal,
      fenceBinary: this.#fenceBinary,
      roots: this.#workspace.roots,
      scratch: this.#scratch,
      repoRoot: this.#repoRoot,
      killGraceMs: this.#execKillGraceMs,
      maxOutputChars: this.#execMaxOutputChars,
      timeoutDefaultMs: this.#execTimeoutMs,
      timeoutMaxMs: this.#execMaxTimeoutMs,
      envScrubExtra: this.#envScrubExtra,
      envScrubbing: this.#envScrubbing,
    });
    return this.#finishExec(env, outcome, started);
  }

  // ── seam helpers ──────────────────────────────────────────────────────────

  /** The shared fs-op flow: resolve the path (seam step 2), gate (step 3),
   *  execute (step 5), log (step 6). The resolved absolute path is what the
   *  gate sees, so path rules match the true target; the tool re-resolves
   *  idempotently. */
  async #fsOp(
    toolName: string,
    op: string,
    values: ParamValues,
    execute: (resolvedPath: string | undefined) => Promise<BrokerResult>,
  ): Promise<BrokerResult> {
    let resolvedPath: string | undefined;
    if (typeof values.path === "string") {
      try {
        resolvedPath = this.#workspace.resolveSafe(this.#relativeToCwd(values.path));
      } catch (e) {
        return this.#refusalFromEscape(e, values.path);
      }
    }
    const gate = await this.#gate(toolName, resolvedPath === undefined ? values : { ...values, path: resolvedPath });
    if (!gate.ok) return gate.result;
    const started = Date.now();
    await this.#logStarted(op, values);
    let result: BrokerResult;
    try {
      result = await execute(resolvedPath);
    } catch (e) {
      result = this.#fromThrow(e);
    }
    return this.#logResult(op, toolName, result, started);
  }

  /** Build the ApprovalCall and run decide(). allow -> proceed; deny ->
   *  refuse; ask -> the ask handler, absent = fail closed. */
  async #gate(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; result: BrokerResult }> {
    const call = extractTargets(toolName, args, this.#workspace, this.#rules, readShellCall);
    const decision = decide(call, this.#rules);
    if (decision.verdict === "allow") return { ok: true };
    if (decision.verdict === "deny") {
      return {
        ok: false,
        result: await this.#refuse(
          "denied",
          `sauce: ${toolName} denied -- ${decision.reasons.join("; ")}`,
          "a deny rule cannot be overridden mid-run; edit userGate.deny to change that",
          { deniedBy: decision.deniedBy ?? "rule" },
        ),
      };
    }
    // ask: the prompt surface. A headless run has none -- fail closed.
    if (this.#ask !== undefined) {
      const approved = await this.#ask(call, decision);
      if (approved) return { ok: true };
      return {
        ok: false,
        result: await this.#refuse(
          "denied",
          `sauce: ${toolName} asked and the answer was no -- ${decision.reasons.join("; ")}`,
          null,
          { asked: "true" },
        ),
      };
    }
    return {
      ok: false,
      result: await this.#refuse(
        "denied",
        `sauce: ${toolName} requires approval and no prompter is attached -- ${decision.reasons.join("; ")}`,
        "the run is headless: an approvals ask fails closed (DESIGN 4.1). Attach an ask handler, or adjust userGate so the op is allowed.",
        { asked: "true" },
      ),
    };
  }

  /** resolveSafe against the cd state (relative paths land under it). */
  #relativeToCwd(path: string): string {
    if (path.startsWith("/") || this.#cwd === this.#workspace.root) return path;
    return `${this.#cwd}/${path}`;
  }

  async #refusalFromEscape(e: unknown, path: string): Promise<BrokerResult> {
    if (e instanceof PathEscapeError) {
      return this.#refuse(
        "denied",
        `sauce: path refused -- ${e.message}`,
        "paths resolve inside the workspace roots and honour the denylist (3.3); a symlink or traversal that leaves them is refused",
        { path },
      );
    }
    return this.#refuse("denied", `sauce: path error -- ${(e as Error).message}`, null, { path });
  }

  #fromThrow(e: unknown): BrokerResult {
    const hint = e instanceof AssistantRetryableError ? (e.hint ?? null) : null;
    return {
      ok: false,
      value: null,
      output: "",
      error: (e as Error).message ?? String(e),
      hint,
      kind: "op_error",
      meta: {},
    };
  }

  #finishExec(
    env: { command: string; args: string[]; merge?: boolean },
    outcome: ExecOutcome,
    started: number,
  ): BrokerResult {
    const ms = String(Date.now() - started);
    const meta: Record<string, string> = {
      command: env.command,
      fence: outcome.fence,
      ms,
      ...(outcome.truncated ? { truncated: "true" } : {}),
    };
    if (outcome.spawnError !== null) {
      // A missing program is its own kind: the honest result is "there is no
      // such program", never an exit-1 record that reads like a run.
      const notFound = outcome.spawnErrorCode === "ENOENT";
      return this.#logResult("exec", "sauce.exec", {
        ok: false,
        value: null,
        output: "",
        error: notFound ? `sauce: program not found -- "${env.command}" is not on PATH` : outcome.spawnError,
        hint: "check the program name (PATH-resolved) and that it is executable",
        kind: notFound ? "program_not_found" : "op_error",
        meta,
      }, started);
    }
    if (outcome.timedOut) {
      return this.#logResult("exec", "sauce.exec", {
        ok: false,
        value: null,
        output: "",
        error: "sauce: exec timed out (the process group was killed)",
        hint: "run less per exec call, or request a shorter timeout_ms",
        kind: "op_error",
        meta: { ...meta, timedOut: "true" },
      }, started);
    }
    if (this.#abortSignal?.aborted) {
      return this.#logResult("exec", "sauce.exec", {
        ok: false,
        value: null,
        output: "",
        error: "sauce: exec cancelled (the run was aborted)",
        hint: null,
        kind: "op_error",
        meta: { ...meta, cancelled: "true" },
      }, started);
    }
    // A non-zero exit is a NORMAL result (codemode's exec posture); only a
    // signal death with no code reports -1.
    const exitCode = outcome.exitCode ?? -1;
    const stdout = env.merge ? [outcome.stdout, outcome.stderr].filter(Boolean).join("\n") : outcome.stdout;
    const stderr = env.merge ? "" : outcome.stderr;
    return this.#logResult("exec", "sauce.exec", {
      ok: true,
      value: rec([
        ["exit_code", exitCode],
        ["stdout", stdout],
        ["stderr", stderr],
      ]),
      output: [stdout, stderr].filter(Boolean).join("\n"),
      error: null,
      hint: null,
      kind: null,
      meta: { ...meta, exit_code: String(exitCode) },
    }, started);
  }

  // ── digest ────────────────────────────────────────────────────────────────

  /** One host-recorded row per mediated operation (open item 4: the digest
   *  is the audit trail; the journal stays the truth). Retention is bounded
   *  by the operation cap; the display caps live in renderDigestRows. */
  #pushDigest(op: string, args: unknown, result: BrokerResult, ms: number): void {
    const noteParts: string[] = [];
    if (result.meta.exit_code !== undefined) noteParts.push(`-> exit ${result.meta.exit_code}`);
    if (result.meta.fence !== undefined) noteParts.push(`fence: ${result.meta.fence}`);
    if (result.meta.truncated === "true") {
      noteParts.push(`truncated: showing ${result.meta.shown} of ${result.meta.total} lines`);
    }
    this.#digest.push({
      op,
      args: previewArgs(args),
      status: result.ok ? "ok" : result.kind === "denied" ? "denied" : "error",
      ms,
      error: result.error,
      note: noteParts.length > 0 ? noteParts.join(" ") : null,
    });
  }

  // ── journal ───────────────────────────────────────────────────────────────

  /** fsync-BEFORE-EFFECT: the durable "this op started with these args"
   *  line is on disk before the implementation can run (the codemode
   *  journal's doctrine). Args are preview-bounded (a write's content can
   *  be a megabyte; the journal records the shape, not the payload). */
  async #logStarted(op: string, args: Record<string, unknown>): Promise<void> {
    this.#seq += 1;
    await this.#journal
      .append({ ev: "op_started", runId: this.#runId, seq: this.#seq, op, args: previewArgs(args) })
      .catch(() => {});
  }

  /** The op_result/op_refused record. Fire-and-forget: the effect already
   *  happened (op_started is the durability barrier), so a slow journal
   *  write must not hold the result. Carries a seq like every other record,
   *  so a journal reader can order results against the ops that started
   *  them. */
  #logResult(op: string, toolName: string, result: BrokerResult, started: number): BrokerResult {
    const ms = Date.now() - started;
    this.#seq += 1;
    const line: Record<string, unknown> = result.ok
      ? { ev: "op_result", runId: this.#runId, seq: this.#seq, op, tool: toolName, ok: true, ms, output: previewText(result.output), meta: result.meta }
      : { ev: "op_refused", runId: this.#runId, seq: this.#seq, op, tool: toolName, ok: false, ms, kind: result.kind, error: result.error };
    void this.#journal.append(line).catch(() => {});
    return result;
  }

  async #refuse(
    kind: SauceErrorKind,
    error: string,
    hint: string | null | undefined,
    meta: Record<string, string>,
  ): Promise<BrokerResult> {
    this.#seq += 1;
    await this.#journal
      .append({ ev: "op_refused", runId: this.#runId, seq: this.#seq, kind, error })
      .catch(() => {});
    return { ok: false, value: null, output: "", error, hint: hint ?? null, kind, meta };
  }
}

// ── result conversion ────────────────────────────────────────────────────────

/** A text-shaped op's result: the tool's output IS the sauce value. */
function textResult(r: ToolResult): BrokerResult {
  if (!r.success) return failure(r);
  return { ok: true, value: r.output, output: r.output, error: null, hint: null, kind: null, meta: {} };
}

/** The find tool's own count is the truth: an empty result carries
 *  total_count "0" (the "No files found" output ships with it). */
function isEmptyResult(r: ToolResult): boolean {
  return r.metadata?.get("total_count") === "0";
}

/** The depth kwarg: an integer >= 1 (a number, or an integer string -- a
 *  sugar word is a string; the parser does not coerce). undefined = absent;
 *  null = invalid (the caller refuses it). */
function depthParam(v: string | number | undefined): number | undefined | null {
  if (v === undefined) return undefined;
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return null;
  return n;
}

function failure(r: ToolResult): BrokerResult {
  return {
    ok: false,
    value: null,
    output: "",
    error: r.error ?? "operation failed",
    hint: r.hint,
    kind: "op_error",
    meta: {},
  };
}

/** A read paging param: a number (the call form) or an integer string (a
 *  sugar word is a string; the parser does not coerce). undefined = absent;
 *  null = invalid. */
function pagingParam(v: string | number | undefined, min: number): number | null | undefined {
  if (v === undefined) return undefined;
  const n = typeof v === "string" ? (/^\d+$/.test(v) ? Number(v) : NaN) : v;
  if (!Number.isInteger(n) || n < min) return null;
  return n;
}

/** The host page must never read as the whole file: when the default page
 *  (no explicit limit) truncated, the value carries an explicit marker and
 *  the row's meta reflects it in the digest. null when the page was whole --
 *  the marker is absent when the file fits. The core read tool's entries
 *  (total_lines, limit) are the truth; a value without them (a directory
 *  listing, an image) is never a truncated page. */
function markedPage(r: ToolResult, name: string, path: string, offset: number): BrokerResult | null {
  const total = Number(r.metadata?.get("total_lines"));
  const limit = Number(r.metadata?.get("limit"));
  if (!Number.isFinite(total) || !Number.isFinite(limit) || total <= offset + limit) return null;
  const end = offset + limit;
  const marker = `--- [truncated: showing lines ${offset + 1}-${end} of ${total}; page with ${name}("${path}", limit: ${limit}, offset: ${end})] ---`;
  const output = `${r.output}\n${marker}`;
  return {
    ok: true,
    value: output,
    output,
    error: null,
    hint: null,
    kind: null,
    meta: { truncated: "true", shown: `${offset + 1}-${end}`, total: String(total) },
  };
}

// ── envelope validation (seam step 1) ────────────────────────────────────────

type ParamValues = Record<string, string | number>;

/** The grep envelope: pattern (required string), path (optional string OR
 *  list of strings -- the glob composition), and the core tool's own knobs
 *  as optional kwargs (the exec op's `merge: true` idiom): type,
 *  max_results, context, ignore_case. Unknown fields refuse (the envelope
 *  doctrine). */
type GrepParams = {
  ok: true;
  pattern: string;
  path?: string | string[];
  type?: string;
  maxResults?: number;
  context?: number;
  ignoreCase?: boolean;
} | { ok: false; error: string; hint?: string };

const GREP_PARAMS = ["pattern", "path", "type", "max_results", "context", "ignore_case"] as const;

function grepParams(args: unknown): GrepParams {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, error: "sauce: expected an object of parameters (required: pattern)" };
  }
  const obj = args as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !(GREP_PARAMS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `sauce: unknown parameter(s) ${unknown.map((k) => `\`${k}\``).join(", ")}; allowed: ${GREP_PARAMS.join(", ")}.`,
    };
  }
  const pattern = obj.pattern;
  if (typeof pattern !== "string") {
    return { ok: false, error: "sauce: `pattern` is required and must be a string." };
  }
  const path = obj.path;
  if (path !== undefined) {
    if (typeof path === "string") {
      // fall through to the kwargs below
    } else if (Array.isArray(path)) {
      for (const item of path) {
        if (typeof item !== "string") {
          return { ok: false, error: "sauce: `path` list elements must be strings (a glob result arrives via lines)." };
        }
      }
    } else {
      return { ok: false, error: `sauce: \`path\` must be a string or a list of strings (got ${typeof path}).` };
    }
  }
  if (obj.type !== undefined && typeof obj.type !== "string") {
    return { ok: false, error: `sauce: \`type\` must be a string (a file type, e.g. "ts").` };
  }
  if (obj.max_results !== undefined) {
    if (typeof obj.max_results !== "number" || !Number.isInteger(obj.max_results) || obj.max_results < 1) {
      return { ok: false, error: "sauce: `max_results` must be an integer >= 1." };
    }
  }
  if (obj.context !== undefined) {
    if (typeof obj.context !== "number" || !Number.isInteger(obj.context) || obj.context < 0) {
      return { ok: false, error: "sauce: `context` must be an integer >= 0." };
    }
  }
  if (obj.ignore_case !== undefined && typeof obj.ignore_case !== "boolean") {
    return { ok: false, error: "sauce: `ignore_case` must be a boolean (true/false)." };
  }
  return {
    ok: true,
    pattern,
    ...(path !== undefined ? { path: path as string | string[] } : {}),
    ...(obj.type !== undefined ? { type: obj.type as string } : {}),
    ...(obj.max_results !== undefined ? { maxResults: obj.max_results as number } : {}),
    ...(obj.context !== undefined ? { context: obj.context as number } : {}),
    ...(obj.ignore_case !== undefined ? { ignoreCase: obj.ignore_case as boolean } : {}),
  };
}

interface ParamsOk {
  ok: true;
  /** Required params, validated as strings. */
  req: Record<string, string>;
  /** Optional params (string or number), present ones only. */
  opt: ParamValues;
}

/** Validate an op's envelope: required string params, optional params, and
 *  NOTHING else (unknown fields refuse -- the envelope doctrine). */
function stringParams(
  args: unknown,
  required: readonly string[],
  optional: readonly string[],
): ParamsOk | { ok: false; error: string; hint?: string } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, error: `sauce: expected an object of parameters (required: ${required.join(", ") || "none"})` };
  }
  const obj = args as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `sauce: unknown parameter(s) ${unknown.map((k) => `\`${k}\``).join(", ")}; allowed: ${[...allowed].join(", ")}.`,
    };
  }
  const req: Record<string, string> = {};
  for (const key of required) {
    const v = obj[key];
    if (typeof v !== "string") {
      return { ok: false, error: `sauce: \`${key}\` is required and must be a string (got ${typeof v}).` };
    }
    req[key] = v;
  }
  const opt: ParamValues = {};
  for (const key of optional) {
    const v = obj[key];
    if (v === undefined) continue;
    if (typeof v === "string") {
      opt[key] = v;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      opt[key] = v;
    } else {
      return { ok: false, error: `sauce: \`${key}\` must be a string or number (got ${typeof v}).` };
    }
  }
  return { ok: true, req, opt };
}

// ── journal previews ─────────────────────────────────────────────────────────

const PREVIEW_MAX_CHARS = 2048;

function previewArgs(args: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(args) ?? "";
  } catch {
    s = "[unserializable]";
  }
  return s.length > PREVIEW_MAX_CHARS ? `${s.slice(0, PREVIEW_MAX_CHARS)}...[+${s.length - PREVIEW_MAX_CHARS} chars]` : s;
}

function previewText(s: string): string {
  return s.length > PREVIEW_MAX_CHARS ? `${s.slice(0, PREVIEW_MAX_CHARS)}...[+${s.length - PREVIEW_MAX_CHARS} chars]` : s;
}