import {
  validateParams,
  formatValidationErrors,
} from "@utils/json-schema.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "../error.ts";
import type { ToolContext, DefaultToolContext } from "./tool-context.ts";

/**
 * Display hints for one tool argument, declared by the tool next to its
 * metadata (never inside the JSON Schema: the schema goes to the provider
 * verbatim, and display policy must not cost prompt tokens or trip strict
 * schema validation). Sinks consult the hint for the entry's parameter name
 * when summarizing a call's args; unknown hint values are ignored, so a
 * renderer only ever consumes what it knows how to draw.
 */
export interface ArgDisplay {
  /**
   * How a multi-line string value collapses. `"count"` (default):
   * `N lines, M chars`. `"first-line"`: preview of the first non-blank
   * line (trimmed, rune-capped, ellipsized) plus the size stub, so a long
   * command still shows what it starts with.
   */
  preview?: "count" | "first-line";
  /**
   * Syntax highlighter hint for sinks that can render it: `"shell"` lights
   * command words and operators in the value. Terminal sinks only; the webui
   * consumes the folding (`preview`) but not the coloring.
   */
  syntax?: "shell";
}

/**
 * One declared display part of a tool call (see ToolMetadata.display).
 * Flat optional fields, same register as ArgDisplay above: everything is
 * optional except `kind`, and unknown fields/kinds are ignored by sinks.
 */
export interface ToolDisplaySpec {
  /**
   * Open vocabulary. Sinks render kinds they know and SKIP unknown kinds.
   * Documented kinds today: "file" (an expandable box named by
   * `pathArg`; its body bytes FOLLOW `source`, so the result text by default,
   * or the string named by `arg` at call time),
   * "diff" (the add/del body: by default the args carry a
   * replace-edit rendered from `oldArg`/`newArg` once the result arrives;
   * with `source: "args"` the string named by `arg` renders as pure adds --
   * append/overwrite return a size-confirmation envelope, so what they wrote
   * lives in the args and is all-green),
   * "prose" (result renders like a normal agent message,
   * optional `icon`), "code" (a verbatim text block rendered unfolded,
   * `lang`-highlighted), "path" (the `pathArg` value as a header-only row:
   * sinks whose surface can open a file route it to their opener).
   */
  kind: "file" | "diff" | "prose" | "code" | (string & {});
  /** Bytes this part renders: "result" (default), "error", or "args"
   * (paired with `arg`). kind "file" and kind "diff" follow this too:
   * "result" renders the returned text, "args" renders the written content
   * the moment the call arrives, before any result -- a "diff" so sourced
   * renders every line as an add. A part whose source has no bytes (yet) is
   * skipped, so the generic posture covers it. */
  source?: "result" | "error" | "args";
  /** source: "args" -- the arg key holding this part's text. */
  arg?: string;
  /** kind: "diff" -- arg keys of the old/new strings. */
  oldArg?: string;
  newArg?: string;
  /** kind: "diff" + source: "args" -- what line of the new file the add rail
   * starts at: a positive integer numbers the written text from it (overwrite
   * replaces the whole file, so `1` is the truth); absent -- or not a
   * positive integer -- leaves the new-side rail blank. Append declares
   * nothing: it lands after content of unknown length, and a fake 1..N for
   * an unknown offset is the one lie the gutters must never tell. No `Arg`
   * suffix: this is a literal number, not an arg-key name. */
  addStart?: number;
  /** kind: "file" or kind: "path" -- arg key naming the file (the box
   * header, whatever the body's source is; on the header-only "path" kind
   * it IS the part); optional offset/limit arg keys for a line-range
   * summary (result-sourced reads only; the size form covers the rest). */
  pathArg?: string;
  offsetArg?: string;
  limitArg?: string;
  /** kind: "prose" -- optional sink-owned icon name (e.g. "hourglass");
   * unknown icon names render no icon. */
  icon?: string;
  /** Syntax language for highlighting ("shell", "yaml", ...). Sinks look
   * it up in the shared tokenizer registry (src/utils/syntax/); an unknown
   * or absent lang renders plain text. */
  lang?: string;
}

/**
 * How the approvals layer (src/utils/approvals/) reads this tool's arguments as a
 * SHELL call. Declared next to the metadata (never in the JSON Schema), read via
 * ToolRegistry.getMetadata. Its presence IS the recognition: the tool shares
 * bash's target vocabulary (`cmd`/`path`/`arg`/`env`) and bash-anchored rules
 * (`bash.cmd=rm`) decide its calls (the shell aliasing in approvals/rules.ts).
 */
export interface ShellCallSpec {
  /**
   * `"text"`: `commandParam` carries a shell command line (bash triage reads it).
   * `"argv"`: `commandParam` a bare program name, `argsParam` a string array,
   * `envParam` (default "env") an optional env -- spawned directly, so the argv
   * is NEVER rejoined into shell text (`echo ";"` stays one argument).
   */
  shape: "text" | "argv";
  /** Arg key carrying the command line / program name. Default "command". */
  commandParam?: string;
  /** Arg key carrying the argv string array (argv shape). Default "args". */
  argsParam?: string;
  /**
   * Arg key carrying the env object (argv shape). Default "env". The env channel
   * is read ONLY through this key: a runner that spells it differently
   * (`environmentVariables`) and declares nothing is approval-blind on env.
   */
  envParam?: string;
  /**
   * The TOOL refuses `env` names outside an operator allowlist at spawn. A gated
   * door's env targets skip the execEnvVars demotion (an ask about a value the
   * spawn refuses anyway is theater); every other argv door earns it like a bash
   * command-position assignment.
   */
  envSpawnGated?: boolean;
}

/**
 * Metadata describing a tool's behavior characteristics.
 * Used for sandbox mode filtering and difficulty-based tool hiding.
 */
export interface ToolMetadata {
  /** True if the tool can perform writes or network access. */
  sideEffects: boolean;
  /** Difficulty score 1-5: how hard this tool is to use correctly. */
  difficulty: number;
  /**
   * Author-declared domain tags, e.g. `["files", "network"]`. Canonical
   * vocabulary: `"files"`, `"network"`, `"utility"`, `"system"`, `"manager"`,
   * `"guidance"` -- arbitrary additional strings are first-class (extensions
   * author their own domains). Lowercase spelling convention; no ordering
   * guarantee; absent or empty means untagged, and consumers read absent as
   * empty. Stored exactly as declared (the TOOL_METADATA hook mutates live
   * metadata objects); the normalized view for comparison is
   * ToolRegistry.getTags (trim + lowercase + drop-empty, dedupe, declaration
   * order). Forward-looking purpose: profile access assignment/restriction
   * and future dynamic tool queries -- nothing enforces tags yet.
   */
  tags?: string[];
  /** True if the tool is only available when the active profile is a manager. */
  managerOnly?: boolean;
  /**
   * True if the tool survives profile whitelist/blacklist filters.
   * For harness-synthesized contract tools registered only by explicit
   * user opt-in (e.g. `structured_output` behind `--json-schema`): a
   * profile's tool filters must not silently break the run contract.
   */
  pinned?: boolean;
  /**
   * Where the tool executes when `toolExec: "worker"` is on. Default `"local"`: the tool keeps running
   * in-process even with the plane on. `"worker"` tools (capability tools:
   * bash, file ops, network) run in a pooled out-of-process executor.
   */
  execution?: "local" | "worker";
  /**
   * Per-parameter display hints (keyed by schema parameter name). Read by
   * display sinks via ToolRegistry.getMetadata; never sent to the provider.
   */
  argDisplay?: Record<string, ArgDisplay>;
  /**
   * Ordered list of display parts for this tool's calls (sibling of
   * argDisplay, which folds individual args); supports multi-part returns.
   * Same register and rules as the ArgDisplay hints above: the policy
   * lives here next to the metadata, never inside the JSON Schema (the
   * schema goes to the provider verbatim). Absent or empty means sinks use
   * their own generic posture; sinks must skip unknown kinds and fall back
   * to generic when nothing renderable remains. Declared per tool or
   * annotated via the TOOL_METADATA hook (which exposes the full mutable
   * tools map, core/main.ts) -- no display policy ever enters the JSON
   * schema. Resolved server-side via ToolRegistry.getMetadata; sinks
   * consume the RESULT of resolution, never the registry itself.
   */
  display?: ToolDisplaySpec[];
  /**
   * Arg keys the display-sink title bar summarizes (sibling of argDisplay
   * and display, same register: display-only policy next to the metadata,
   * never in the JSON Schema). Present -> the title bar's fold covers ONLY
   * these keys, always in labeled `k: v` form, declaration order; the fold
   * rides the wire even when empty, so an explicit "no summary" also
   * suppresses the client's fallback heuristic (see summarizeHeaderArgs).
   * Absent -> the shared argsSummary fold (terminal and sinks alike).
   * The terminal ignores this field: its line prints the shared fold, where
   * e.g. a bash command preview IS the display.
   */
  headerKeys?: string[];
  /** Shell-call descriptor (see ShellCallSpec): bash "text", exec "argv". Absent = not a shell call. */
  shellCall?: ShellCallSpec;
}

export interface ToolDef {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * Base Tool interface — all tools must implement these methods.
 *
 * - `toToolDef()` returns the tool's OpenAI function-calling schema.
 * - `execute()` runs the tool and returns a result.
 * - `metadata` describes tool characteristics (sideEffects, difficulty).
 *
 * Generic parameter T allows tools to declare the context keys they need.
 * Default is DefaultToolContext for backward compatibility.
 */
export interface Tool<TCtx extends Record<string, unknown> = DefaultToolContext> {
  toToolDef(): ToolDef | Promise<ToolDef> | null;
  execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext<TCtx>,
  ): Promise<unknown>;
  /**
   * Tool metadata for filtering and sandbox mode. Required on all tools.
   */
  metadata: ToolMetadata;
}

/**
 * Character set allowed in tool names. Tool names are sent to the model as
 * OpenAI function names, which strict APIs (OpenAI itself) validate against
 * `^[a-zA-Z0-9_-]+$`; a name with other characters fails the whole request.
 */
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

export class ToolRegistry {
  tools: Map<string, Tool>;
  #toolDefCache: Map<string, Promise<ToolDef | null>>;
  #allToolDefsCache: Promise<ToolDef[]> | null;

  constructor() {
    this.tools = new Map();
    this.#toolDefCache = new Map();
    this.#allToolDefsCache = null;
  }

  register(name: string, tool: Tool): void {
    if (!TOOL_NAME_RE.test(name)) {
      throw new Error(
        `Tool name "${name}" is invalid: only letters, digits, "-" and "_" are allowed ` +
          "(tool names are sent to the model API as OpenAI function names, which reject other characters)",
      );
    }
    if (!tool.metadata) {
      throw new Error(`Tool "${name}" is missing required metadata`);
    }
    if (tool.metadata.sideEffects !== true && tool.metadata.sideEffects !== false) {
      throw new Error(`Tool "${name}" metadata.sideEffects must be explicitly defined as true or false`);
    }
    if (tool.metadata.difficulty < 1 || tool.metadata.difficulty > 5) {
      throw new Error(`Tool "${name}" metadata.difficulty must be between 1 and 5, got ${tool.metadata.difficulty}`);
    }
    this.tools.set(name, tool);
    this.#toolDefCache.delete(name);
    this.#allToolDefsCache = null;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  getMetadata(name: string): ToolMetadata | undefined {
    const tool = this.tools.get(name);
    return tool?.metadata;
  }

  /**
   * Normalized tag view for comparison (the field stores as-declared):
   * trim + lowercase, empty dropped, deduped, declaration order. Absent
   * tool, absent tags, or empty tags all read as the empty array.
   */
  getTags(name: string): string[] {
    const tags = this.tools.get(name)?.metadata.tags;
    if (!tags || tags.length === 0) return [];
    const out: string[] = [];
    for (const tag of tags) {
      if (typeof tag !== "string") continue;
      const t = tag.trim().toLowerCase();
      if (t && !out.includes(t)) out.push(t);
    }
    return out;
  }

  getAllWithMetadata(): Array<{ name: string; tool: Tool; metadata: ToolMetadata }> {
    return Array.from(this.tools.entries()).map(([name, tool]) => ({
      name,
      tool,
      metadata: tool.metadata,
    }));
  }

  getAll(): [string, Tool][] {
    return Array.from(this.tools.entries());
  }

  /**
   * Get the tool definition for a single tool, with caching.
   */
  async getToolDef(name: string): Promise<ToolDef | null> {
    const cached = this.#toolDefCache.get(name);
    if (cached) return cached;

    const tool = this.tools.get(name);
    if (!tool) {
      const nullPromise = Promise.resolve(null);
      this.#toolDefCache.set(name, nullPromise);
      return nullPromise;
    }

    // Normalize: toToolDef() may return a sync ToolDef or a Promise<ToolDef>.
    const defPromise = Promise.resolve(tool.toToolDef()) as Promise<ToolDef | null>;
    this.#toolDefCache.set(name, defPromise);
    return defPromise;
  }

  /**
   * Get all tool definitions, with caching.
   */
  async getToolDefs(): Promise<ToolDef[]> {
    const cached = this.#allToolDefsCache;
    if (cached) return cached;

    const defs: ToolDef[] = [];
    let hadError = false;

    for (const [name, t] of this.tools.entries()) {
      try {
        const def = await t.toToolDef();
        if (def) defs.push(def);
      } catch (err) {
        // Individual tool def failed — log and skip. The all-defs cache is
        // left unset below so the next call retries every tool; per-tool
        // cache entries are untouched here (we called toToolDef() directly),
        // so a failed tool's stale getToolDef() entry stays until register()/
        // remove() clears it.
        logger.warn(
          `[tools] Failed to get tool def for "${name}": ${formatError(err)}`,
        );
        hadError = true;
      }
    }

    if (!hadError) {
      defs.sort((a, b) => a.function.name.localeCompare(b.function.name));
      this.#allToolDefsCache = Promise.resolve(defs);
    }
    return defs;
  }

  clearToolDefs(): void {
    this.#allToolDefsCache = null;
    this.#toolDefCache.clear();
  }

  remove(name: string): boolean {
    const existed = this.tools.delete(name);
    if (existed) {
      this.#toolDefCache.delete(name);
      this.#allToolDefsCache = null;
    }
    return existed;
  }

  removeAll(names: string[]): number {
    let count = 0;
    for (const name of names) {
      if (this.tools.delete(name)) {
        this.#toolDefCache.delete(name);
        count++;
      }
    }
    if (count > 0) {
      this.#allToolDefsCache = null;
    }
    return count;
  }

  clear(): void {
    this.tools.clear();
    this.#toolDefCache.clear();
    this.#allToolDefsCache = null;
  }

  filter(whitelist?: string[] | null, blacklist?: string[] | null): ToolRegistry {
    const result = new ToolRegistry();
    for (const [name, tool] of this.tools) {
      if (tool.metadata.pinned) {
        result.register(name, tool);
        continue;
      }
      if (blacklist && blacklist.includes(name)) continue;
      if (whitelist && !whitelist.includes(name)) continue;
      result.register(name, tool);
    }
    return result;
  }

  filterByDifficulty(maxDifficulty: number): ToolRegistry {
    const result = new ToolRegistry();
    for (const [name, tool] of this.tools) {
      if (tool.metadata.difficulty <= maxDifficulty) {
        result.register(name, tool);
      }
    }
    return result;
  }

  /** Even with allowSideEffects: true the result is a copy, never `this`. */
  filterBySideEffects(allowSideEffects: boolean): ToolRegistry {
    const result = new ToolRegistry();
    for (const [name, tool] of this.tools) {
      if (allowSideEffects) {
        result.register(name, tool);
      } else if (!tool.metadata.sideEffects) {
        result.register(name, tool);
      }
    }
    return result;
  }

  /** Drops managerOnly tools unless the active profile is a manager. */
  filterByManagerTools(managerToolsEnabled: boolean): ToolRegistry {
    const result = new ToolRegistry();
    for (const [name, tool] of this.tools) {
      if (managerToolsEnabled || !tool.metadata.managerOnly) {
        result.register(name, tool);
      }
    }
    return result;
  }

  /** Always returns a new registry (never `this`), even when no filtering is applied. */
  filterByMetadata(options?: {
    maxDifficulty?: number;
    allowSideEffects?: boolean;
    managerToolsEnabled?: boolean;
  }): ToolRegistry {
    let result: ToolRegistry;
    if (options?.maxDifficulty !== undefined) {
      result = this.filterByDifficulty(options.maxDifficulty);
    } else {
      result = new ToolRegistry();
      for (const [name, tool] of this.tools) {
        result.register(name, tool);
      }
    }
    if (options?.allowSideEffects === false) {
      result = result.filterBySideEffects(false);
    }
    if (options?.managerToolsEnabled === false) {
      result = result.filterByManagerTools(false);
    }
    return result;
  }

  async validateToolArgs(
    toolName: string,
    input: unknown,
  ): Promise<string | null> {
    const tool = this.get(toolName);
    if (!tool) return null;

    const def = await this.getToolDef(toolName);
    const params = def?.function?.parameters;
    if (!params) return null;

    let args: unknown;
    if (typeof input === "string") {
      try {
        args = JSON.parse(input);
      } catch {
        args = input;
      }
    } else {
      args = input;
    }

    if (
      args === null ||
      args === undefined ||
      typeof args !== "object" ||
      Array.isArray(args)
    ) {
      const typeName =
        args === null ? "null" : Array.isArray(args) ? "array" : typeof args;
      return `Tool '${toolName}' expects an object with parameters, got ${typeName}`;
    }

    const result = validateParams(args as Record<string, unknown>, params);
    if (!result.valid) {
      return formatValidationErrors(result.errors);
    }
    return null;
  }
}

export function createToolRegistry(): ToolRegistry {
  return new ToolRegistry();
}
