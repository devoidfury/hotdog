import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import util from "node:util";
import { join, extname, resolve } from "node:path";
import { AssistantRetryableError, ToolError } from "@core/error.ts";
import {
  toolDef,
  param,
  ToolResult,
  truncateOutput,
  parseToolInput,
  resolveToolPath,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { correctCommonPathMistakes } from "@utils/file-utils.ts";
import { isWorkspacePathAllowed } from "@utils/file-search.ts";
import type { Workspace } from "@utils/workspace.ts";
import { ToolContext, type ConfigKnob, readKnob } from "@core/extensions/types.ts";

const execFileAsync = util.promisify(execFile);

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cargo",
  "target",
  "vendor",
  ".venv",
  "__pycache__",
]);

// The native walker is the fallback when rg is unavailable. Keep its input
// work and retained output bounded; a cap-cut answer says so instead of
// presenting a partial match total as a complete one.
const MAX_NATIVE_FILE_BYTES = 1024 * 1024;
const MAX_NATIVE_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_NATIVE_OUTPUT_BYTES = 1024 * 1024;
const MAX_NATIVE_ENTRIES = 10_000;

interface NativeBudget {
  bytes: number;
  entries: number;
  outputBytes: number;
  scanTruncated: boolean;
  outputTruncated: boolean;
}

interface GrepResult {
  display: string;
  totalMatches: number;
  truncated?: boolean;
  partial?: boolean;
}

const TYPE_EXTENSIONS: Record<string, string[]> = {
  rust: ["rs"],
  rs: ["rs"],
  ts: ["ts", "tsx"],
  typescript: ["ts", "tsx"],
  py: ["py"],
  python: ["py"],
  js: ["js", "jsx"],
  javascript: ["js", "jsx"],
  go: ["go"],
  java: ["java"],
  c: ["c", "h"],
  cpp: ["cpp", "cxx", "cc", "hpp", "hxx"],
  cxx: ["cpp", "cxx", "cc", "hpp", "hxx"],
  cc: ["cpp", "cxx", "cc", "hpp", "hxx"],
  rb: ["rb"],
  ruby: ["rb"],
  sh: ["sh", "bash"],
  bash: ["sh", "bash"],
  shell: ["sh", "bash"],
  yaml: ["yaml", "yml"],
  yml: ["yaml", "yml"],
  json: ["json"],
  md: ["md"],
  markdown: ["md"],
  toml: ["toml"],
  xml: ["xml"],
  html: ["html", "htm"],
  htm: ["html", "htm"],
  css: ["css", "scss", "less"],
  scss: ["css", "scss", "less"],
  less: ["css", "scss", "less"],
};

interface GrepToolOptions {
  /** Scalar-or-reader; the extension entry reads the live coreTools block per execute. */
  maxResults: ConfigKnob<number>;
  /** Internal line-shaping constant (the maxToolOutputLines config key is removed); a plain scalar, not a knob. */
  maxOutputLines: number;
}


interface GrepArgs {
  pattern: string;
  path: string | undefined;
  maxResults: number;
  context: number;
  type: string | null;
  ignoreCase: boolean;
}

function typeToExtensions(typeName: string): string[] {
  const name = typeName.toLowerCase();
  return TYPE_EXTENSIONS[name] || [typeName];
}

function matchesType(fileExt: string, typeFilter: string | null): boolean {
  if (!typeFilter || typeFilter === "all") return true;
  const extensions = typeToExtensions(typeFilter);
  return extensions.length === 0 || extensions.includes(fileExt);
}

async function isBinary(filePath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(filePath, "r");
    // Only the first 512 bytes matter for NUL detection; don't read the
    // whole file into memory.
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(512), 0, 512, 0);
    return buffer.subarray(0, bytesRead).indexOf(0) !== -1;
  } catch {
    return true;
  } finally {
    await handle?.close();
  }
}

async function readFilePrefix(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; bytesRead: number; truncated: boolean }> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const stats = await handle.stat();
    const target = Math.min(maxBytes, stats.size);
    const buffer = Buffer.alloc(target);
    let bytesRead = 0;
    while (bytesRead < target) {
      const result = await handle.read(buffer, bytesRead, target - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    return {
      content: buffer.subarray(0, bytesRead).toString("utf8"),
      bytesRead,
      truncated: bytesRead < stats.size,
    };
  } catch {
    return { content: "", bytesRead: 0, truncated: false };
  } finally {
    await handle?.close();
  }
}

async function searchFile(
  filePath: string,
  re: RegExp,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  outputLines: string[],
  totalMatches: { count: number },
  budget: NativeBudget,
  workspace: Workspace | null,
): Promise<void> {
  if (workspace && !isWorkspacePathAllowed(workspace, filePath)) return;
  if (budget.entries >= MAX_NATIVE_ENTRIES || budget.bytes >= MAX_NATIVE_SCAN_BYTES) {
    budget.scanTruncated = true;
    return;
  }
  budget.entries++;

  const ext = extname(filePath).slice(1);
  if (!matchesType(ext, typeFilter)) return;

  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(filePath);
  } catch {
    return;
  }
  if (!stats.isFile() || (await isBinary(filePath))) return;

  const remaining = Math.min(MAX_NATIVE_FILE_BYTES, MAX_NATIVE_SCAN_BYTES - budget.bytes);
  const prefix = await readFilePrefix(filePath, remaining);
  budget.bytes += prefix.bytesRead;
  if (prefix.truncated) budget.scanTruncated = true;

  const lines = prefix.content.split("\n");
  const pathStr = filePath;
  const pushOutput = (line: string) => {
    if (budget.outputTruncated) return;
    const bytes = Buffer.byteLength(line) + (outputLines.length > 0 ? 1 : 0);
    if (budget.outputBytes + bytes > MAX_NATIVE_OUTPUT_BYTES) {
      budget.outputTruncated = true;
      return;
    }
    outputLines.push(line);
    budget.outputBytes += bytes;
  };

  // The output cap limits what is displayed; the match count keeps going
  // while the native scan budget remains, so complete scans retain exact totals.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !re.test(line)) continue;

    re.lastIndex = 0;
    totalMatches.count++;

    if (outputLines.length >= maxResults) continue;

    const lineNum = i + 1;

    const start = context > 0 ? Math.max(1, lineNum - context) : lineNum;
    for (let ctxLine = start; ctxLine < lineNum; ctxLine++) {
      const idx = ctxLine - 1;
      if (idx < lines.length) {
        pushOutput(`${pathStr}:${ctxLine}:${lines[idx]}`);
      }
    }

    pushOutput(`${pathStr}:${lineNum}:${line}`);

    const end =
      context > 0 ? Math.min(lines.length, lineNum + context) : lineNum;
    for (let ctxLine = lineNum + 1; ctxLine <= end; ctxLine++) {
      const idx = ctxLine - 1;
      if (idx < lines.length) {
        pushOutput(`${pathStr}:${ctxLine}:${lines[idx]}`);
      }
    }
  }
}

async function walkAndSearch(
  path: string,
  re: RegExp,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  outputLines: string[],
  totalMatches: { count: number },
  budget: NativeBudget,
  workspace: Workspace | null,
): Promise<void> {
  if (workspace && !isWorkspacePathAllowed(workspace, path)) return;
  if (budget.entries >= MAX_NATIVE_ENTRIES || budget.bytes >= MAX_NATIVE_SCAN_BYTES) {
    budget.scanTruncated = true;
    return;
  }
  try {
    const stats = await fs.stat(path);
    if (stats.isFile()) {
      await searchFile(
        path,
        re,
        maxResults,
        context,
        typeFilter,
        outputLines,
        totalMatches,
        budget,
        workspace,
      );
      return;
    }
    if (!stats.isDirectory()) {
      return;
    }
    budget.entries++;
  } catch {
    return;
  }

  const entries = await fs.readdir(path, { withFileTypes: true });

  // Continue past maxResults only while the work budget remains. A cap-cut
  // walk attests partial totals rather than walking an unbounded tree.
  for (const entry of entries) {
    const fullPath = join(path, entry.name);
    if (workspace && !isWorkspacePathAllowed(workspace, fullPath)) continue;

    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    if (budget.entries >= MAX_NATIVE_ENTRIES || budget.bytes >= MAX_NATIVE_SCAN_BYTES) {
      budget.scanTruncated = true;
      return;
    }
    if (entry.isDirectory()) {
      await walkAndSearch(
        fullPath,
        re,
        maxResults,
        context,
        typeFilter,
        outputLines,
        totalMatches,
        budget,
        workspace,
      );
    } else if (entry.isFile()) {
      await searchFile(
        fullPath,
        re,
        maxResults,
        context,
        typeFilter,
        outputLines,
        totalMatches,
        budget,
        workspace,
      );
    }
  }
}

export async function grepNative(
  pattern: string,
  searchDir: string,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  ignoreCase: boolean,
  workspace: Workspace | null = null,
): Promise<GrepResult> {
  const re = new RegExp(pattern, ignoreCase ? "i" : "");

  const outputLines: string[] = [];
  const totalMatches = { count: 0 };
  const budget: NativeBudget = {
    bytes: 0,
    entries: 0,
    outputBytes: 0,
    scanTruncated: false,
    outputTruncated: false,
  };

  await walkAndSearch(
    searchDir,
    re,
    maxResults,
    context,
    typeFilter,
    outputLines,
    totalMatches,
    budget,
    workspace,
  );

  const notices: string[] = [];
  if (budget.scanTruncated) {
    notices.push(
      `scan truncated at the ${MAX_NATIVE_FILE_BYTES}-byte file and ${MAX_NATIVE_SCAN_BYTES}-byte total caps; match totals are partial`,
    );
  }
  if (budget.outputTruncated) {
    notices.push(`output truncated at the ${MAX_NATIVE_OUTPUT_BYTES}-byte cap`);
  }
  const notice = notices.length > 0 ? `--- [native search ${notices.join("; ")}] ---` : "";
  const display = [notice, outputLines.join("\n")].filter(Boolean).join("\n");
  return {
    display,
    totalMatches: totalMatches.count,
    truncated: notices.length > 0,
    partial: budget.scanTruncated,
  };
}

function parseRgEvents(
  stdout: string,
  maxResults: number,
  outputLines: string[],
): number {
  let totalMatches = 0;
  const lines = stdout.trim().split("\n").filter(Boolean);
  for (const line of lines) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const data = event.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") continue;

    if (event.type === "summary") {
      const stats = data.stats as Record<string, unknown> | undefined;
      const matched = stats?.matched_lines;
      if (typeof matched === "number") totalMatches += matched;
      continue;
    }
    if (event.type !== "match" && event.type !== "context") continue;
    if (outputLines.length >= maxResults) continue;

    const pathObj = data.path as Record<string, unknown> | undefined;
    const path = (pathObj?.text as string) || (data.absolute_path as string) || "";
    const linesObj = data.lines as Record<string, unknown> | undefined;
    const text = ((linesObj?.text as string) || "").replace(/\r?\n$/, "");
    const lineNum = (data.line_number as number) || 0;
    outputLines.push(`${path}:${lineNum}:${text}`);
  }
  return totalMatches;
}

async function grepWithRgUnscoped(
  pattern: string,
  searchDir: string,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  ignoreCase: boolean,
): Promise<{ display: string; totalMatches: number }> {
  const absSearchDir = resolve(searchDir);
  const args = ["--json", "--no-heading", "--color", "never"];

  if (context > 0) {
    args.push(`-C${context}`);
  }

  if (ignoreCase) {
    args.push("-i");
  }

  if (typeFilter && typeFilter !== "all") {
    const extensions = typeToExtensions(typeFilter);
    for (const ext of extensions) {
      args.push(`--glob=*.${ext}`);
    }
  }

  // "--" ends option parsing: the model-supplied pattern must never be
  // parsed as an rg flag (e.g. "--pre=/bin/sh" makes rg pipe every scanned
  // file through sh -- argument-injection RCE). With the separator the
  // pattern is always positional.
  args.push("--", pattern, absSearchDir);

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("rg", args, {
      maxBuffer: 10 * 1024 * 1024,
      cwd: absSearchDir,
    }));
  } catch (e: unknown) {
    // rg exits 1 when nothing matches - normal, not an error. execFile rejects on it,
    // so without this check every no-match search would fall through to the native walker.
    // Only real failures (spawn errors, rg error exit 2) trigger the fallback.
    if ((e as { code?: unknown })?.code === 1) {
      return { display: "", totalMatches: 0 };
    }
    throw ToolError.NotAvailable("ripgrep");
  }

  const outputLines: string[] = [];
  const totalMatches = parseRgEvents(stdout, maxResults, outputLines);
  return { display: outputLines.join("\n"), totalMatches };
}

async function runRg(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("rg", args, {
      maxBuffer: 10 * 1024 * 1024,
      cwd,
    });
    return stdout;
  } catch (e: unknown) {
    if ((e as { code?: unknown })?.code === 1) return "";
    throw ToolError.NotAvailable("ripgrep");
  }
}

function rgTypeArgs(typeFilter: string | null): string[] {
  if (!typeFilter || typeFilter === "all") return [];
  return typeToExtensions(typeFilter).map((ext) => `--glob=*.${ext}`);
}

async function grepWithRgWorkspace(
  pattern: string,
  searchDir: string,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  ignoreCase: boolean,
  workspace: Workspace,
): Promise<{ display: string; totalMatches: number }> {
  const absolute = resolve(searchDir);
  if (!isWorkspacePathAllowed(workspace, absolute)) return { display: "", totalMatches: 0 };

  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(absolute);
  } catch {
    return { display: "", totalMatches: 0 };
  }

  const searchArgs = ["--json", "--no-heading", "--color", "never"];
  if (context > 0) searchArgs.push(`-C${context}`);
  if (ignoreCase) searchArgs.push("-i");
  const typeArgs = rgTypeArgs(typeFilter);

  if (stats.isFile()) {
    const stdout = await runRg(
      [...searchArgs, ...typeArgs, "--", pattern, absolute],
      resolve(absolute, ".."),
    );
    const outputLines: string[] = [];
    const totalMatches = parseRgEvents(stdout, maxResults, outputLines);
    return { display: outputLines.join("\n"), totalMatches };
  }

  // Enumerate without reading file contents, then search only the entries
  // that passed resolveSafe. Explicit file arguments bypass rg's ignore
  // layer, so the enumeration is the one place ignore and type filtering
  // are applied. Batches keep large trees below the OS argv limit.
  const listing = await runRg(["--files", "--null", ...typeArgs, "--", absolute], absolute);
  const allowed = listing
    .split("\u0000")
    .filter(Boolean)
    .map((file) => resolve(absolute, file))
    .filter((file) => isWorkspacePathAllowed(workspace, file));
  if (allowed.length === 0) return { display: "", totalMatches: 0 };

  const batches: string[][] = [];
  let batch: string[] = [];
  let batchBytes = 0;
  for (const file of allowed) {
    const size = Buffer.byteLength(file) + 1;
    if (batch.length > 0 && (batch.length >= 256 || batchBytes + size > 128 * 1024)) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(file);
    batchBytes += size;
  }
  if (batch.length > 0) batches.push(batch);

  const outputLines: string[] = [];
  let totalMatches = 0;
  for (const files of batches) {
    const stdout = await runRg([...searchArgs, "--", pattern, ...files], absolute);
    totalMatches += parseRgEvents(stdout, maxResults, outputLines);
  }
  return { display: outputLines.join("\n"), totalMatches };
}

async function grepWithRg(
  pattern: string,
  searchDir: string,
  maxResults: number,
  context: number,
  typeFilter: string | null,
  ignoreCase: boolean,
  workspace: Workspace | null = null,
): Promise<{ display: string; totalMatches: number }> {
  if (workspace) {
    return grepWithRgWorkspace(pattern, searchDir, maxResults, context, typeFilter, ignoreCase, workspace);
  }
  return grepWithRgUnscoped(pattern, searchDir, maxResults, context, typeFilter, ignoreCase);
}

function parseArgs(
  input: string | Record<string, unknown> | null,
  defaultMaxResults: number,
): GrepArgs | null {
  const json = parseToolInput(input);
  if (!json) return null;

  let pattern = json.pattern as string | undefined;
  if (!pattern || typeof pattern !== "string") {
    return null;
  }

  let path = typeof json.path === "string" ? json.path : undefined;
  const maxResults =
    typeof json.max_results === "number" && json.max_results >= 1
      ? json.max_results
      : defaultMaxResults;
  const context =
    typeof json.context === "number" && json.context >= 0 ? json.context : 0;
  const type = typeof json.type === "string" ? json.type : null;
  const ignoreCase = json.ignore_case === true;

  [pattern, path] = correctCommonPathMistakes(pattern, path);

  return { pattern, path, maxResults, context, type, ignoreCase };
}

export class GrepTool {
  static readonly TOOL_NAME = "grep";
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, execution: "worker", tags: ["files"] };

  #maxResults: ConfigKnob<number>;
  private readonly maxOutputLines: number;

  constructor(options: GrepToolOptions) {

    this.#maxResults = options.maxResults;
    this.maxOutputLines = options.maxOutputLines;
  }

  get maxResults(): number {
    return readKnob(this.#maxResults);
  }

  toToolDef() {
    return toolDef(
      GrepTool.TOOL_NAME,
      "Search file contents for a pattern. Supports regex, file type filtering, case-insensitive matching, and context lines. Binary files are skipped. Returns matching lines with file paths.",
      {
        properties: {
          pattern: param("string", "Search pattern regex."),
          path: param(
            "string",
            "File or directory to search. Defaults to current working directory. Path relative to the workspace root, or an absolute path inside a configured workspace root.",
          ),
          type: param(
            "string",
            "File type filter. Examples - rust, ts, py, js, all",
          ),
          max_results: param("integer", `Maximum results to return.`, {
            minimum: 1,
            maximum: 10000,
            default: this.maxResults,
          }),
          context: param(
            "integer",
            "Number of context lines before and after match.",
            {
              default: 0,
            },
          ),
          ignore_case: param(
            "boolean",
            "Case-insensitive matching. Defaults false.",
            {
              default: false,
            },
          ),
        },
        required: ["pattern"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const args = parseArgs(input, this.maxResults);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'pattern' string (optional: path, type, max_results, context, ignore_case)",
      );
    }

    const { pattern, path: searchPath, maxResults, context, type, ignoreCase } = args;

    // Models sometimes emit "/subpath" when they meant "./subpath"; detect and fix that here.
    const modelForgotPathPrefix =
      searchPath?.startsWith("/") &&
      !(await fs.exists(searchPath)) &&
      await fs.exists(`.${searchPath}`);
    let searchDir = modelForgotPathPrefix
      ? `.${searchPath}`
      : searchPath || ".";

    const workspace = ctx.get("workspace") as Workspace | null || null;
    if (workspace) {
      const target = resolveToolPath(searchDir, workspace);
      if (!target.ok) return target.err;
      searchDir = target.path;
    }

    try {
      new RegExp(pattern);
    } catch (e: unknown) {
      throw AssistantRetryableError.WithHint(
        `Invalid regex pattern: ${(e as Error).message}`,
        "Fix the regex syntax. Common issues: unescaped special characters, mismatched brackets, invalid escape sequences.",
      );
    }

    let result: GrepResult;
    try {
      result = await grepWithRg(pattern, searchDir, maxResults, context, type, ignoreCase, workspace);
    } catch {
      result = await grepNative(pattern, searchDir, maxResults, context, type, ignoreCase, workspace);
    }

    const { display, totalMatches } = result;
    const truncated = totalMatches > maxResults || result.truncated === true;

    if (totalMatches === 0 && !result.truncated) {
      return ToolResult.ok(
        ignoreCase
          ? "No matches found. The case-insensitive search found nothing; try a simpler or shorter pattern, drop the type filter, or widen the search path."
          : "No matches found. If the pattern is a literal string, escape regex metacharacters (e.g. '(' as '\\('); you can also try ignore_case: true, dropping the type filter, or widening the search path.",
      );
    }

    const content = truncateOutput(display, this.maxOutputLines);

    const metadata = new Map<string, string>();
    metadata.set("path", searchDir);
    metadata.set("pattern", pattern);
    metadata.set("results", result.partial ? `${totalMatches}+` : String(totalMatches));

    if (truncated) {
      metadata.set("truncated", "true");
      metadata.set("max_results", String(maxResults));
    }

    if (context > 0) {
      metadata.set("context", String(context));
    }

    if (type) {
      metadata.set("type", type);
    }

    if (ignoreCase) {
      metadata.set("ignore_case", "true");
    }

    return ToolResult.ok(content).withEntries(Object.fromEntries(metadata));
  }
}
