import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import util from "node:util";
import { toolDef, param, ToolResult, truncateOutput, parseToolInput, resolveToolPath } from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { correctCommonPathMistakes } from "@utils/file-utils.ts";
import {
  deniedWorkspaceEntries,
  isWorkspacePathAllowed,
  type DeniedWorkspaceEntry,
} from "@utils/file-search.ts";
import type { Workspace } from "@utils/workspace.ts";
import { ToolContext, type ConfigKnob, readKnob } from "@core/extensions/types.ts";

const execFileAsync = util.promisify(execFile);

interface FindToolOptions {
  /** Scalar-or-reader; the extension entry reads the live coreTools block per execute. */
  maxResults: ConfigKnob<number>;
  /** Internal line-shaping constant (the maxToolOutputLines config key is removed); a plain scalar, not a knob. */
  maxOutputLines: number;
}


interface FindArgs {
  pattern: string;
  file_type: string | null;
  max_results: number;
  /** The walk's depth bound (levels below the search path), undefined = the
   *  default walk. sauce's find/glob builtins carry it as `depth:`; the
   *  wire schema does not advertise it (sauce reaches execute() directly). */
  depth: number | undefined;
  path: string | undefined;
}

function parseArgs(input: string | Record<string, unknown> | null, defaultMaxResults: number): FindArgs | null {
  if (!input || (typeof input === "string" && input.trim().length === 0)) {
    return { pattern: "*", file_type: null, max_results: defaultMaxResults, depth: undefined, path: undefined };
  }

  const json = parseToolInput(input);
  if (!json) return null;

  let pattern = json.pattern as string | undefined;
  if (!pattern || typeof pattern !== "string") return null;

  const file_type = typeof json.file_type === "string" ? json.file_type : null;
  // require >= 1; 0 would silently return "No files found" even when matches exist.
  const max_results = typeof json.max_results === "number" && json.max_results >= 1 ? json.max_results : defaultMaxResults;
  // depth: an integer >= 1 (levels below the search path). Invalid values
  // fall back to the default walk, the same posture as max_results -- the
  // sauce broker refuses a non-integer depth before it ever gets here.
  const depth = typeof json.depth === "number" && Number.isInteger(json.depth) && json.depth >= 1 ? json.depth : undefined;
  let path = typeof json.path === "string" ? json.path : undefined;
  [pattern, path] = correctCommonPathMistakes(pattern, path);
  return { pattern, file_type, max_results, depth, path };
}

function escapeGlob(value: string): string {
  return value.replace(/[\\*?\[\]{}]/g, "\\$&");
}

function deniedPattern(cwd: string, entry: DeniedWorkspaceEntry): string {
  return escapeGlob(path.relative(cwd, entry.absolutePath).split(path.sep).join("/"));
}

function buildFdArgs(args: FindArgs, cwd: string, denied: DeniedWorkspaceEntry[]): string[] {
  const fdArgs: string[] = [];

  switch (args.file_type) {
    case "f":
    case "file":
      fdArgs.push("-tf");
      break;
    case "d":
    case "directory":
      fdArgs.push("-td");
      break;
    case "e":
    case "empty":
      fdArgs.push("-te");
      break;
    default:
      break;
  }

  // Always include hidden files and respect .gitignore
  fdArgs.push("--hidden");
  fdArgs.push("--no-require-git");

  // The walk's depth bound (levels below the search path).
  if (args.depth !== undefined) {
    fdArgs.push("--max-depth", String(args.depth));
  }

  for (const entry of denied) {
    fdArgs.push("--exclude", deniedPattern(cwd, entry));
  }

  let pattern = args.pattern;
  if (pattern.includes("*")) {
    if (pattern.includes("/")) {
      fdArgs.push("--full-path");
      if (!pattern.startsWith("/") && !pattern.startsWith("*")) {
        pattern = `**/${pattern}`;
      }
    }
    fdArgs.push("--glob");
  } else {
    // "--" ends option parsing: the model-supplied pattern must never be
    // parsed as an fd flag (e.g. "--exec=rm" makes fd run rm on every file
    // found -- argument-injection RCE). Dash-leading patterns never reach
    // here (see execute()); this guards the positional slot regardless.
    fdArgs.push("--");
  }
  fdArgs.push(pattern);

  return fdArgs;
}

/**
 * fd marks directories with a trailing "/"; find does not. Match fd's shape:
 * lstat (never follow -- fd lists a symlink as itself, unmarked) each result
 * against the search path. A line that vanished between the walk and the stat
 * stands as emitted; fd lists those too.
 */
function markDirectory(cwd: string, rel: string): string {
  if (!rel) return rel;
  try {
    return lstatSync(path.join(cwd, rel)).isDirectory() ? `${rel}/` : rel;
  } catch {
    return rel;
  }
}

/**
 * Translate a glob to a find -path pattern. find's -path wildcards cross "/"
 * (unlike -name), so the glob's directory-spanning "**" collapses into find's
 * own "*": a middle globstar span becomes one "/", a leading one becomes a
 * bare "*" (find's "*" spans directory separators and matches empty, which
 * preserves fd's zero-directory semantics). The "./" anchor matches the start
 * point the walk runs from (see runFindFallback).
 */
function translatePatternForFind(pattern: string): string {
  return "./" + pattern.replaceAll("/**/", "/").replaceAll("**/", "*");
}

/**
 * The no-fd walk: find, run with the search path as the child cwd and "." as
 * the start point, so it emits search-path-relative paths (the "./" prefix
 * stripped) -- the shape fd emits. The old form passed the absolute search
 * path as an argument, so find matched -path against ABSOLUTE paths and a
 * relative pattern never matched: the CI "No files found" defect.
 *
 * Patterns without "/" go to -name: find matches the basename at any depth,
 * the same reach fd's name matching has (the tool contract: a bare "*.ext"
 * matches at any depth).
 *
 * Exported for the fallback's own tests -- it shipped broken once already
 * (the fd path was the only one exercised). Known residual ceilings, both
 * pre-existing: no .gitignore respect (find never had it), and the
 * fallback's own depth cap when the caller gives none (fd recurses
 * unbounded).
 */
export async function runFindFallback(
  pattern: string,
  fileType: string | null,
  cwd: string,
  depth: number | undefined,
  denied: DeniedWorkspaceEntry[] = [],
): Promise<string> {
  // The caller's depth bound when given, else the fallback's own cap.
  // find counts the start point as depth 0 and emits it, so -mindepth 1
  // drops the search root (fd never emits the root) and -maxdepth N keeps
  // fd's N-level bound exact.
  // The "." start point is EXPLICIT, not left to find's implicit default:
  // GNU find defaults a missing path to ".", but BSD find (macOS/FreeBSD)
  // errors when no path is given, which made every no-fd walk on the macOS
  // leg answer "No files found". Path first also keeps -maxdepth/-mindepth
  // in the expression position both finds accept.
  const findArgs = [".", "-maxdepth", String(depth ?? 5), "-mindepth", "1"];
  if (denied.length > 0) {
    findArgs.push("(");
    denied.forEach((entry, index) => {
      if (index > 0) findArgs.push("-o");
      findArgs.push("-path", `./${deniedPattern(cwd, entry)}`);
    });
    findArgs.push(")", "-prune", "-o");
  }
  if (pattern.includes("/")) {
    findArgs.push("-path", translatePatternForFind(pattern));
  } else {
    findArgs.push("-name", pattern);
  }

  if (fileType === "f" || fileType === "file") {
    findArgs.push("-type", "f");
  } else if (fileType === "d" || fileType === "directory") {
    findArgs.push("-type", "d");
  } else if (fileType === "e" || fileType === "empty") {
    findArgs.push("-empty");
  }
  findArgs.push("-print");

  try {
    const { stdout } = await execFileAsync("find", findArgs, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout
      .split("\n")
      .map((line) => (line.startsWith("./") ? line.slice(2) : line))
      .map((line) => markDirectory(cwd, line))
      .join("\n");
  } catch (e: unknown) {
    // find exits 1 on errors (an unreadable path); a search path that does
    // not exist surfaces as the spawn's ENOENT (the cwd option). Both are
    // the old argument-form's "no results" outcome; the caller renders
    // "No files found".
    const err = e as { code?: number | string; status?: number };
    if (err.code === 1 || err.status === 1 || err.code === "ENOENT") {
      return "";
    }
    throw e;
  }
}

export class FindTool {
  static readonly TOOL_NAME = "find";
  // Worker-tagged: it spawns fd/find, and the plane is where spawned
  // children get the fence. Its result is capped against the wire frame
  // bound by the runner (capWireResult), not by a tool-side byte claim.
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, execution: "worker", tags: ["files"] };

  #maxResults: ConfigKnob<number>;
  private readonly maxOutputLines: number;

  constructor(options: FindToolOptions) {

    this.#maxResults = options.maxResults;
    this.maxOutputLines = options.maxOutputLines;
  }

  get maxResults(): number {
    return readKnob(this.#maxResults);
  }

  toToolDef() {
    return toolDef(
      FindTool.TOOL_NAME,
      "Find files and directories matching a glob pattern. Respects .gitignore and hidden files, so ignored trees never appear regardless of pattern.",
      {
        properties: {
          pattern: param(
            "string",
            'Glob pattern to match files against.',
          ),
          file_type: param(
            "string",
            'Filter by file type: "f" for files, "d" for directories, "e" for empty files.',
            { enum: ["f", "d", "e"] },
          ),
          max_results: param("integer", `Maximum number of results to return`, {
            minimum: 1,
            maximum: 10000,
            default: this.maxResults,
          }),
          path: param(
            "string",
            "Path to search in. Defaults to current directory. Path relative to the workspace root, or an absolute path inside a configured workspace root.",
          ),
        },
        required: ["pattern"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx: ToolContext): Promise<ToolResult> {
    const args = parseArgs(input, this.maxResults);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'pattern' string (optional: path, file_type, max_results, depth)",
      );
    }

    const { pattern, file_type, max_results, depth, path: searchPath } = args;
    let cwd = searchPath || ".";

    const workspace = ctx.get("workspace") as Workspace | null || null;
    if (workspace) {
      const target = resolveToolPath(cwd, workspace);
      if (!target.ok) return target.err;
      cwd = target.path;
    }

    const denied = workspace
      ? await deniedWorkspaceEntries(
          workspace,
          cwd,
          depth ?? (pattern.startsWith("-") ? 5 : Number.POSITIVE_INFINITY),
        )
      : [];
    const fdArgs = buildFdArgs(args, cwd, denied);

    let output: string;
    if (pattern.startsWith("-")) {
      // A dash-leading pattern cannot be passed to fd safely: fd's --glob
      // takes an optional value that clap refuses to bind to "--" args, so
      // the pattern would be parsed as flags ("--exec=rm" runs rm on every
      // file found). The find fallback is safe: -name/-path consume the
      // pattern unconditionally, so it stays a literal.
      output = await runFindFallback(pattern, file_type, cwd, depth, denied);
    } else {
      try {
        const { stdout } = await execFileAsync("fd", fdArgs, {
          cwd,
          maxBuffer: 10 * 1024 * 1024,
        });
        output = stdout;
      } catch {
        output = await runFindFallback(pattern, file_type, cwd, depth, denied);
      }
    }

    let files = output.trim().split("\n").filter(Boolean);
    if (workspace) {
      files = files.filter((line) => {
        const candidate = line.endsWith("/") ? line.slice(0, -1) : line;
        const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
        return isWorkspacePathAllowed(workspace, absolute);
      });
    }

    // Sort for deterministic output
    files.sort();

    const total_count = files.length;
    const truncated = total_count > max_results;
    if (truncated) {
      files = files.slice(0, max_results);
    }

    const display_count = files.length;
    const showing = truncated
      ? `1-${display_count} (of ${total_count} total)`
      : `1-${display_count}`;

    const content = files.length === 0
      ? `No files found matching '${pattern}' in ${cwd}. The pattern is a glob, not a regex (no '\\.' escaping needed; bare '*.ext' matches at any depth). Try a broader pattern, verify 'path' exists, or drop 'file_type'.`
      : files.join("\n");

    return ToolResult.ok(truncateOutput(content, this.maxOutputLines)).withEntries({
      pattern,
      path: cwd,
      total_count: String(total_count),
      showing,
      ...(truncated ? { truncated: "true" } : {}),
      ...(file_type ? { file_type } : {}),
    });
  }
}
