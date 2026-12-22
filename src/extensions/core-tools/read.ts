import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import {
  toolDef,
  param,
  ToolResult,
  parseToolInput,
  resolveToolPath,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { correctCommonPathMistakes } from "@utils/file-utils.ts";
import { isWorkspacePathAllowed } from "@utils/file-search.ts";
import type { Workspace } from "@utils/workspace.ts";
import { AssistantRetryableError } from "@core/error.ts";
import { ToolContext, type ConfigKnob, readKnob } from "@core/extensions/types.ts";

/**
 * Files at or below this size are read whole; larger files go through the streaming reader
 * so that a paginated read of a multi-GB log doesn't materialize the whole file in memory.
 */
const STREAM_READ_THRESHOLD = 1 * 1024 * 1024;
// A selected line is retained only up to this many UTF-8 bytes. The rest is
// counted and discarded while the file is scanned, with an explicit marker in
// the returned page rather than silently returning a partial line.
const MAX_LINE_BYTES = 1024 * 1024;
const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeLinePrefix(bytes: Buffer, backoff: boolean): { text: string; bytes: number } {
  if (!backoff) return { text: bytes.toString("utf8"), bytes: bytes.length };
  // A byte cap can land inside a codepoint. Back off only the incomplete
  // suffix; malformed interior bytes keep the usual replacement behavior.
  for (let cut = 0; cut <= 3; cut++) {
    const end = Math.max(0, bytes.length - cut);
    try {
      return { text: FATAL_UTF8.decode(bytes.subarray(0, end)), bytes: end };
    } catch {}
  }
  return { text: bytes.toString("utf8"), bytes: bytes.length };
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".base64": "application/octet-stream",
};

interface ReadToolOptions {
  // Scalar-or-reader knobs. Static scalars (the pooled runner,
  // test doubles) stay pinned; the extension entry passes readers so every
  // execute reads the live coreTools block.
  readLimit: ConfigKnob<number>;
  maxImageSize: ConfigKnob<number>;
}


interface ReadArgs {
  path: string | null;
  limit: number;
  offset: number;
}

export class ReadTool {
  static readonly TOOL_NAME = "read";
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, execution: "worker", tags: ["files"] };

  #readLimit: ConfigKnob<number>;
  #maxImageSize: ConfigKnob<number>;

  constructor(options: ReadToolOptions) {
    this.#readLimit = options.readLimit;
    this.#maxImageSize = options.maxImageSize;
  }

  // Resolved per use (each toToolDef/execute answers from the current store
  // generation; a scalar knob answers as pinned, byte-identically).
  get readLimit(): number {
    return readKnob(this.#readLimit);
  }

  get maxImageSize(): number {
    return readKnob(this.#maxImageSize);
  }

  toToolDef() {
    return toolDef(
      ReadTool.TOOL_NAME,
      `Read a file's contents with optional pagination. Supports text files (line-based extraction with offset/limit) and image files (jpeg, png, webp, base64). For directories, returns a depth-1 listing of the contents.`,
      {
        properties: {
          path: param(
            "string",
            "Path to the file to read. Path relative to the workspace root, or an absolute path inside a configured workspace root.",
          ),
          limit: param("integer", `Maximum number of lines to return`, {
            minimum: 1,
            maximum: 10000,
            default: this.readLimit,
          }),
          offset: param("integer", "Number of lines to skip", {
            minimum: 0,
            default: 0,
          }),
        },
        required: ["path"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx: ToolContext): Promise<ToolResult> {
    const args = parseArgs(input, this.readLimit);
    if (!args) {
      return ToolResult.err(
        "Error parsing arguments: expected a JSON object with a required 'path' string (optional: limit, offset)",
      );
    }

    const filePath = args.path;
    const limit = args.limit;
    const offset = args.offset;

    if (!filePath) {
      return ToolResult.err("path is required");
    }

    const workspace = ctx.get("workspace") as Workspace;

    const target = resolveToolPath(filePath, workspace);
    if (!target.ok) return target.err;
    const resolved = target.path;

    let stat: Stats | null = null;
    try {
      stat = await fs.stat(resolved);
    } catch {
      // stat failed — fall through to file-not-found handling below
    }

    if (stat?.isDirectory()) {
      const listing = await listDirectoryDepth1(resolved, workspace);
      return ToolResult.ok(
        `'${filePath}' is a directory. Here's a depth-1 listing:\n${listing}`,
      ).withEntries({
        path: resolved,
        type: "directory",
      });
    }

    try {
      await fs.access(resolved);
    } catch {
      throw AssistantRetryableError.WithHint(
        `File not found: ${filePath}`,
        "Check the path is correct. Maybe try reading the containing directory to list contents.",
      );
    }

    const mimeType = getImageMimeType(resolved);
    if (mimeType) {
      // Size comes from the stat above; if that stat raced and missed, 0
      // just skips the size check and the read below decides.
      return await readImage(resolved, mimeType, filePath, this.maxImageSize, stat?.size ?? 0);
    }

    // Large files stream: readLines() slurps the whole file, which is what a paginated read of a huge log would otherwise do on every call.
    if ((stat?.size ?? 0) > STREAM_READ_THRESHOLD) {
      return await readLinesStreamed(resolved, offset, limit);
    }

    return await readLines(resolved, offset, limit);
  }
}

function parseArgs(input: string | Record<string, unknown> | null, defaultLimit: number): ReadArgs | null {
  if (!input || (typeof input === "string" && input.trim().length === 0)) {
    return {
      path: null,
      limit: defaultLimit,
      offset: 0,
    };
  }

  const json = parseToolInput(input);
  if (!json) {
    return null; // null signals a parse failure
  }

  let filePath = json.path as string | undefined;
  if (!filePath || typeof filePath !== "string") {
    return null;
  }

  const limit =
    typeof json.limit === "number" && json.limit >= 1
      ? json.limit
      : defaultLimit;
  const offset =
    typeof json.offset === "number" && json.offset >= 0 ? json.offset : 0;

  [filePath] = correctCommonPathMistakes(filePath);

  return { path: filePath, limit, offset };
}

async function readLines(filePath: string, offset: number, limit: number): Promise<ToolResult> {
  try {
    const content = await fs.readFile(filePath, "utf-8");
    const lines = content.split("\n");
    const totalLines = lines.length;

    if (offset >= totalLines) {
      return ToolResult.ok(
        `File has ${totalLines} lines, offset ${offset} is beyond end.\n[empty]`,
      ).withEntries({
        path: filePath,
        total_lines: String(totalLines),
        offset: String(offset),
        limit: String(limit),
      });
    }

    const end = Math.min(offset + limit, totalLines);
    const selected = lines.slice(offset, end);
    const result = selected.length === 0 ? "[empty]" : selected.join("\n");

    return ToolResult.ok(result).withEntries({
      path: filePath,
      total_lines: String(totalLines),
      offset: String(offset),
      limit: String(limit),
      showing: `${offset + 1}-${end} (of ${totalLines} total)`,
    });
  } catch (e: unknown) {
    return ToolResult.err(`Failed to read file: ${(e as Error).message}`);
  }
}

/**
 * Single streaming pass for large files: counts every line (so `total_lines` and the offset-beyond-end message match readLines)
 * but retains only the requested window in memory. Line accounting mirrors `content.split("\n")` - each "\n" ends a line,
 * and whatever trails the last "\n" (even nothing, for a trailing newline) is a line.
 * The byte accumulator is capped independently of the file size: an unterminated
 * line is scanned to its newline or EOF without retaining its unbounded tail.
 */
async function readLinesStreamed(filePath: string, offset: number, limit: number): Promise<ToolResult> {
  try {
    let lineIndex = 0;
    let totalLines = 0;
    let cur: Buffer[] = [];
    let curBytes = 0;
    let curOmitted = 0;
    const window: Array<{ text: string; omittedBytes: number }> = [];

    const append = (chunk: Buffer) => {
      const room = Math.max(0, MAX_LINE_BYTES - curBytes);
      if (room > 0) {
        const kept = chunk.subarray(0, room);
        cur.push(kept);
        curBytes += kept.length;
      }
      if (chunk.length > room) curOmitted += chunk.length - room;
    };

    const finishLine = () => {
      if (lineIndex >= offset && window.length < limit) {
        const decoded = decodeLinePrefix(Buffer.concat(cur, curBytes), curOmitted > 0);
        const text = lineIndex === 0 && decoded.text.startsWith("\uFEFF")
          ? decoded.text.slice(1)
          : decoded.text;
        window.push({
          text,
          omittedBytes: curOmitted + curBytes - decoded.bytes,
        });
      }
      totalLines++;
      lineIndex++;
      cur = [];
      curBytes = 0;
      curOmitted = 0;
    };

    const stream = createReadStream(filePath);
    for await (const chunk of stream) {
      const bytes = chunk as Buffer;
      let start = 0;
      while (start < bytes.length) {
        const nl = bytes.indexOf(10, start);
        if (nl === -1) {
          append(bytes.subarray(start));
          break;
        }
        append(bytes.subarray(start, nl));
        finishLine();
        start = nl + 1;
      }
    }
    // Trailing partial line (or the empty line after a final "\n").
    finishLine();

    const entries = {
      path: filePath,
      total_lines: String(totalLines),
      offset: String(offset),
      limit: String(limit),
    };

    if (offset >= totalLines) {
      return ToolResult.ok(
        `File has ${totalLines} lines, offset ${offset} is beyond end.\n[empty]`,
      ).withEntries(entries);
    }

    const end = Math.min(offset + limit, totalLines);
    const truncated = window.some((line) => line.omittedBytes > 0);
    const result = window.length === 0
      ? "[empty]"
      : window.map((line) =>
          line.omittedBytes > 0
            ? `${line.text} --- [line truncated, ${line.omittedBytes} bytes omitted; per-line cap ${MAX_LINE_BYTES} bytes] ---`
            : line.text,
        ).join("\n");

    return ToolResult.ok(result).withEntries({
      ...entries,
      showing: `${offset + 1}-${end} (of ${totalLines} total)`,
      ...(truncated ? { truncated: "true", max_line_bytes: String(MAX_LINE_BYTES) } : {}),
    });
  } catch (e: unknown) {
    return ToolResult.err(`Failed to read file: ${(e as Error).message}`);
  }
}

async function listDirectoryDepth1(dirPath: string, workspace?: Workspace): Promise<string> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const sorted = entries
      .filter((entry) => !workspace || isWorkspacePathAllowed(workspace, path.join(dirPath, entry.name)))
      .map((entry) => {
        const suffix = entry.isDirectory() ? "/" : "";
        return `  ${entry.name}${suffix}`;
      })
      .sort();
    return sorted.join("\n");
  } catch {
    return "  (unable to read directory)";
  }
}

function getImageMimeType(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS[ext] ?? null;
}

async function readImage(filePath: string, mimeType: string, originalPath: string, maxImageSize: number, size: number): Promise<ToolResult> {
  try {
    if (size > maxImageSize) {
      return ToolResult.err(
        `Image file too large: ${(size / 1024 / 1024).toFixed(1)}MB (max ${maxImageSize / 1024 / 1024}MB)`,
      );
    }

    // Single read: binary images are base64-encoded; .base64 files are
    // already base64 text.
    const buffer = await fs.readFile(filePath);
    const data =
      mimeType === "application/octet-stream"
        ? buffer.toString("utf-8").trim()
        : buffer.toString("base64");

    const image = { type: "image_url", mimeType, data };

    return ToolResult.ok(
      `Image: ${originalPath} (${mimeType}, ${(size / 1024).toFixed(1)}KB)`,
    )
      .withImages([image])
      .withEntries({
        path: filePath,
        mime_type: mimeType,
        size: String(size),
      });
  } catch (e: unknown) {
    return ToolResult.err(`Failed to read image: ${(e as Error).message}`);
  }
}
