import { execFile } from "node:child_process";
import util from "node:util";
import { toolDef, param, ToolResult, truncateOutput, parseToolInput, resolveToolPath } from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { correctCommonPathMistakes } from "@utils/file-utils.ts";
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

function buildFdArgs(args: FindArgs): string[] {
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

async function runFindFallback(pattern: string, fileType: string | null, cwd: string, depth: number | undefined): Promise<string> {
  // glob change ** -> * for find compatibility
  let namePattern = pattern;
  if (namePattern.includes("**")) {
    namePattern = namePattern.replace("**", "*");
  }

  // If pattern contains `/`, use -path instead of -name (matches
  // against the full relative path).
  const usePath = namePattern.includes("/") && namePattern !== pattern;

  // The caller's depth bound when given, else the fallback's own cap.
  let findArgs = [cwd, "-maxdepth", String(depth ?? 5)];
  if (usePath) {
    findArgs.push("-path", namePattern);
  } else {
    findArgs.push("-name", namePattern);
  }

  if (fileType === "f" || fileType === "file") {
    findArgs.push("-type", "f");
  } else if (fileType === "d" || fileType === "directory") {
    findArgs.push("-type", "d");
  } else if (fileType === "e" || fileType === "empty") {
    findArgs.push("-empty");
  }

  try {
    const { stdout } = await execFileAsync("find", findArgs, {
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (e: unknown) {
    // find returns exit code 1 when no matches found
    const err = e as { code?: number; status?: number };
    if (err.code === 1 || err.status === 1) {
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

    const fdArgs = buildFdArgs(args);

    let output: string;
    if (pattern.startsWith("-")) {
      // A dash-leading pattern cannot be passed to fd safely: fd's --glob
      // takes an optional value that clap refuses to bind to "--" args, so
      // the pattern would be parsed as flags ("--exec=rm" runs rm on every
      // file found). The find fallback is safe: -name/-path consume the
      // pattern unconditionally, so it stays a literal.
      output = await runFindFallback(pattern, file_type, cwd, depth);
    } else {
      try {
        const { stdout } = await execFileAsync("fd", fdArgs, {
          cwd,
          maxBuffer: 10 * 1024 * 1024,
        });
        output = stdout;
      } catch {
        output = await runFindFallback(pattern, file_type, cwd, depth);
      }
    }

    let files = output.trim().split("\n").filter(Boolean);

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
