import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import util from "node:util";
import { toolDef, param, ToolResult, parseToolInput, resolveToolPath } from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { correctCommonPathMistakes } from "@utils/file-utils.ts";
import type { Workspace } from "@utils/workspace.ts";
import { compileGitignore } from "@utils/gitignore.ts";
import { isWorkspacePathAllowed } from "@utils/file-search.ts";
import { ToolContext, type ConfigKnob, readKnob } from "@core/extensions/types.ts";

const execFileAsync = util.promisify(execFile);

const DEFAULT_DU_DEPTH = 1;

/** du output section: sizes table, leading "./" stripped (root stays "."). */
function pushDirSection(lines: string[], dirSizes: [string, string][]): void {
  if (dirSizes.length === 0) return;
  lines.push("── Directories ────────────────────────");
  for (const [size, dirPath] of dirSizes) {
    const displayPath = dirPath === "." ? "." : dirPath.replace(/^\.\//, "");
    lines.push(`${size}  ${displayPath}`);
  }
  lines.push("");
}

export class ProjectInfoTool {
  static readonly TOOL_NAME = "project_info";
  // Worker-tagged: it spawns git/du, and the plane is where spawned
  // children get the fence. Its (potentially large: file lists, git status,
  // du trees) result is capped by the runner against the wire frame bound.
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, execution: "worker", tags: ["files"] };

  /** File-listing ceiling, plumbed from coreTools.grepMaxResults.
   *  Scalar-or-reader; live per execute through the getter. */
  #maxFiles: ConfigKnob<number>;

  constructor(options: { maxFiles: ConfigKnob<number> }) {
    this.#maxFiles = options.maxFiles;
  }

  get maxFiles(): number {
    return readKnob(this.#maxFiles);
  }

  toToolDef() {
    return toolDef(
      ProjectInfoTool.TOOL_NAME,
      "Get a compact overview of the project structure, file list, sizes, and git status for a directory.",
      {
        properties: {
          path: param(
            "string",
            "Path to the directory to analyze. Defaults to current directory. Path relative to the workspace root, or an absolute path inside a configured workspace root.",
          ),
          max_depth: param("integer", "Max directory depth for du.", {
            maximum: 5,
            default: DEFAULT_DU_DEPTH,
          }),
          max_files: param("integer", "Max files to list.", {
            default: this.maxFiles,
          }),
        },
        required: [],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx: ToolContext): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object (optional: path, max_depth, max_files)",
      );
    }

    const rawPath = args.path;
    let cwd = typeof rawPath === "string" && rawPath ? rawPath : ".";
    // Validate because values reach du as CLI args / an invalid max_depth causes du to fail.
    const maxDepth =
      typeof args.max_depth === "number" && Number.isInteger(args.max_depth) && args.max_depth >= 0
        ? args.max_depth
        : DEFAULT_DU_DEPTH;
    const maxFiles =
      typeof args.max_files === "number" && Number.isInteger(args.max_files) && args.max_files >= 1
        ? args.max_files
        : this.maxFiles;

    [cwd] = correctCommonPathMistakes(cwd);

    const workspace = ctx.get("workspace") as Workspace;

    const target = resolveToolPath(cwd, workspace, `Error: invalid path ${cwd}`);
    if (!target.ok) return target.err;
    const workdir = target.path;

    let dirExists: boolean;
    try {
      const stats = await fs.stat(workdir);
      dirExists = stats.isDirectory();
    } catch {
      dirExists = false;
    }

    if (!dirExists) {
      return ToolResult.err(`=== Project Info ===\nDirectory not found: ${cwd}`);
    }

    let gitFiles: string[];
    try {
      const { stdout } = await execFileAsync(
        "git",
        [
          "ls-files",
          "--cached",
          "--modified",
          "--other",
          "--exclude-standard",
          "--deduplicate",
          "-z",
        ],
        { cwd: workdir, maxBuffer: 10 * 1024 * 1024 },
      );
      gitFiles = stdout
        .split("\u0000")
        .filter((l: string) => l.trim())
        .filter((file) => isWorkspacePathAllowed(workspace, path.resolve(workdir, file)))
        .sort();
    } catch {
      // Not a git repo or git unavailable — partial info
      return this._partialInfo(workdir, workdir, maxDepth, maxFiles, workspace);
    }

    if (gitFiles.length === 0) {
      return ToolResult.ok("=== Project Info ===\nNo files found.").withEntries({
        path: workdir,
        file_count: "0",
      });
    }

    const branch = await this._getGitBranch(workdir);
    const lastCommit = await this._getLastCommitTime(workdir);
    const gitStatus = await this._getGitStatus(workdir, workspace);
    const langs = this._countByLanguage(gitFiles);
    const gitignoreFilter = await this._loadGitignoreFilter(workdir);
    const dirSizes = await this._getDirSizes(maxDepth, workdir, gitignoreFilter, workspace);

    const lines: string[] = [];
    lines.push("=== Project Info ===");

    const gitInfo = branch ? `git (${branch})` : "git";
    const commitInfo = lastCommit ? `, last commit: ${lastCommit}` : "";
    lines.push(
      `Dir: ${workdir} | Files: ${gitFiles.length} | ${gitInfo}:${commitInfo}`,
    );
    lines.push("");

    lines.push("── Files ──────────────────────────────");
    const displayFiles = gitFiles.slice(0, maxFiles);
    for (const f of displayFiles) {
      lines.push(`  ${f}`);
    }
    if (gitFiles.length > maxFiles) {
      lines.push(
        `  ... and ${gitFiles.length - maxFiles} more (use max_files to show more)`,
      );
    }
    lines.push("");


    pushDirSection(lines, dirSizes);

    if (gitStatus.length > 0) {
      lines.push("── Git Status ─────────────────────────");
      for (const [status, file] of gitStatus) {
        lines.push(`${status}  ${file}`);
      }
      lines.push("");
    }


    if (langs.length > 0) {
      lines.push("── Languages ──────────────────────────");
      for (const [lang, count] of langs) {
        const pct = ((count / gitFiles.length) * 100).toFixed(0).padStart(4);
        lines.push(`${lang}: ${count} files (${pct}%)`);
      }
      lines.push("");
    }

    return ToolResult.ok(lines.join("\n")).withEntries({
      path: workdir,
      file_count: String(gitFiles.length),
      ...(branch ? { branch } : {}),
      ...(lastCommit ? { last_commit: lastCommit } : {}),
    });
  }

  private async _partialInfo(
    workdir: string,
    cwd: string,
    maxDepth: number,
    maxFiles: number,
    workspace: Workspace,
  ): Promise<ToolResult> {
    const lines: string[] = [];
    lines.push("=== Project Info ===");
    lines.push(`Dir: ${workdir} (not a git repo)`);
    lines.push("");

    const files = await this._listFilesRecursively(cwd, maxDepth, maxFiles, workspace);
    if (files.length > 0) {
      lines.push("── Files ──────────────────────────────");
      for (const f of files) {
        lines.push(`  ${f}`);
      }
      lines.push("");
    }


    const gitignoreFilter = await this._loadGitignoreFilter(cwd, []);
    const dirSizes = await this._getDirSizes(maxDepth, cwd, gitignoreFilter, workspace);
    pushDirSection(lines, dirSizes);


    if (files.length > 0) {
      const langs = this._countByLanguage(files);
      if (langs.length > 0) {
        lines.push("── Languages ──────────────────────────");
        for (const [lang, count] of langs) {
          const pct = ((count / files.length) * 100).toFixed(0).padStart(4);
          lines.push(`${lang}: ${count} files (${pct}%)`);
        }
        lines.push("");
      }
    }

    return ToolResult.ok(lines.join("\n")).withEntries({
      path: workdir,
      file_count: String(files.length),
      git_repo: "false",
    });
  }

  private async _listFilesRecursively(
    base: string,
    maxDepth: number,
    maxFiles: number,
    workspace: Workspace,
  ): Promise<string[]> {
    const results: string[] = [];
    await this._walkDir(base, base, 0, maxDepth, results, maxFiles, workspace);
    return results;
  }

  private async _walkDir(
    dir: string,
    base: string,
    depth: number,
    maxDepth: number,
    results: string[],
    maxFiles: number,
    workspace: Workspace,
  ): Promise<void> {
    if (depth > maxDepth || results.length >= maxFiles) return;
    if (!isWorkspacePathAllowed(workspace, dir)) return;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (results.length >= maxFiles) break;
        if (entry.name.startsWith(".")) continue;
        const fullPath = path.join(dir, entry.name);
        if (!isWorkspacePathAllowed(workspace, fullPath)) continue;
        if (entry.isFile()) {
          const relPath = path.relative(base, fullPath);
          results.push(relPath);
        } else if (entry.isDirectory()) {
          await this._walkDir(fullPath, base, depth + 1, maxDepth, results, maxFiles, workspace);
        }
      }
    } catch {
      // Skip unreadable dirs
    }
  }

  private async _getGitBranch(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["rev-parse", "--abbrev-ref", "HEAD"],
        {
          cwd,
          maxBuffer: 1024 * 1024,
        },
      );
      return stdout.trim();
    } catch {
      return null;
    }
  }

  private async _getLastCommitTime(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["log", "-1", "--format=%ar"],
        {
          cwd,
          maxBuffer: 1024 * 1024,
        },
      );
      return stdout.trim();
    } catch {
      return null;
    }
  }

  private async _getGitStatus(cwd: string, workspace: Workspace): Promise<[string, string][]> {
    try {
      const { stdout } = await execFileAsync("git", ["status", "--short", "-z"], {
        cwd,
        maxBuffer: 10 * 1024 * 1024,
      });
      const records = stdout.split("\u0000").filter(Boolean);
      const result: [string, string][] = [];
      for (let i = 0; i < records.length; i++) {
        const record = records[i]!;
        const status = record.slice(0, 2).trim();
        const file = record.slice(3);
        if (!file) continue;
        if (/[RC]/.test(status) && i + 1 < records.length) {
          const other = records[++i]!;
          if (
            isWorkspacePathAllowed(workspace, path.resolve(cwd, file)) &&
            isWorkspacePathAllowed(workspace, path.resolve(cwd, other))
          ) {
            result.push([status, `${other} -> ${file}`]);
          }
        } else if (isWorkspacePathAllowed(workspace, path.resolve(cwd, file))) {
          result.push([status, file]);
        }
      }
      return result;
    } catch {
      return [];
    }
  }

  private async _getDirSizes(
    maxDepth: number,
    cwd: string,
    shouldInclude: ((path: string) => boolean) | undefined,
    workspace: Workspace,
  ): Promise<[string, string][]> {
    try {
      const { stdout } = await execFileAsync(
        "du",
        // `-d` not `--max-depth`: macOS (BSD) du has no GNU long opts; `-d`/`-h`
        // are the common set and byte-identical to `--max-depth` on GNU.
        ["-d", String(maxDepth), "-h", "."],
        { cwd, maxBuffer: 10 * 1024 * 1024 },
      );
      let entries = stdout
        .split("\n")
        .filter((l: string) => l.trim())
        .map((l: string) => {
          const parts = l.split("\t");
          return [parts[0] || "", parts[1] || ""] as [string, string];
        });

      entries = entries.filter(([, dirPath]) =>
        isWorkspacePathAllowed(workspace, path.resolve(cwd, dirPath)),
      );
      if (shouldInclude) {
        entries = entries.filter(([, dirPath]) => shouldInclude(dirPath));
      }

      return entries;
    } catch {
      return [];
    }
  }

  private async _loadGitignoreFilter(
    cwd: string,
    implicitPatterns: string[] = [".git"],
  ): Promise<((path: string) => boolean) | undefined> {
    try {
      const gitignorePath = path.join(cwd, ".gitignore");
      const content = await fs.readFile(gitignorePath, "utf-8");
      return compileGitignore(content, { implicitPatterns });
    } catch {
      // No .gitignore file — use implicit patterns only
      if (implicitPatterns.length > 0) {
        return compileGitignore("", { implicitPatterns });
      }
      return undefined;
    }
  }

  private _countByLanguage(files: string[]): [string, number][] {
    const counts: Record<string, number> = {};
    for (const file of files) {
      const ext = file.split(".").pop();
      const lang = extensionToLanguage(ext);
      counts[lang] = (counts[lang] || 0) + 1;
    }
    return Object.entries(counts).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
  }
}

function extensionToLanguage(ext: string | undefined): string {
  const map: Record<string, string> = {
    rs: "Rust",
    py: "Python",
    js: "JavaScript",
    mjs: "JavaScript",
    cjs: "JavaScript",
    ts: "TypeScript",
    tsx: "TypeScript",
    "d.ts": "TypeScript",
    go: "Go",
    java: "Java",
    cpp: "C++",
    cc: "C++",
    cxx: "C++",
    c: "C",
    h: "C/C++ Header",
    rb: "Ruby",
    php: "PHP",
    swift: "Swift",
    kt: "Kotlin",
    kts: "Kotlin",
    scala: "Scala",
    ex: "Elixir",
    exs: "Elixir",
    erl: "Erlang",
    hrl: "Erlang",
    hs: "Haskell",
    toml: "TOML",
    yaml: "YAML",
    yml: "YAML",
    json: "JSON",
    xml: "XML",
    html: "HTML",
    htm: "HTML",
    css: "CSS",
    scss: "CSS",
    sass: "CSS",
    md: "Markdown",
    mdx: "Markdown",
    sh: "Shell",
    dockerfile: "Dockerfile",
    tf: "HCL",
    proto: "Protobuf",
    sql: "SQL",
    env: "Env",
  };
  return ext ? (map[ext] || "Other") : "Other";
}
