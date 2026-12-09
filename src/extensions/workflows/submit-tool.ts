/**
 * The `submit` tool -- the write path workflow node workers have into the
 * run dir.
 *
 * Node acceptance is mechanical: the declared accept files (plus the node's
 * `<id>.verdict`) must exist FRESH under the run dir when the gate runs. A
 * read-only profile (e.g. explorer) carries no file-write tools, so such a
 * node would run to completion and then fail the gate; `submit` gives it --
 * and any worker that prefers it -- one jailed write path.
 *
 * The run dir is bound harness-side at spawn time and is NEVER a tool
 * parameter: the engine's SpawnTaskOptions.runDir rides TaskManager's
 * per-spawn agentConfig (workflowRunDir) into the worker's agent.config,
 * and the tool reads the binding off the calling agent at execution time.
 * Outside a workflow-node spawn there is no binding: the tool hard-fails
 * before any fs touch, and the extension's PROVIDER_REQUEST handler keeps
 * it out of every other agent's request.
 *
 * Containment: absolute paths, `..` segments, symlinked ancestors resolving
 * outside the dir, and any symlink at the target are refused. The write is
 * atomic via createExclusive (@utils/fs-atomic), preceded by an rm so a
 * resubmit always lands a fresh file (the gate's freshness check keys on
 * mtime).
 */

import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { formatError } from "@core/error.ts";
import {
  toolDef,
  param,
  parseToolInput,
  ToolResult,
} from "@core/extensions/tool-utils.ts";
import type { ToolDef, ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/types.ts";
import { createExclusive } from "@utils/fs-atomic.ts";

export const WORKFLOW_SUBMIT_TOOL_NAME = "submit";

/** Cap on one submission's content, in bytes. Oversized payloads are refused before any fs touch. */
export const MAX_SUBMIT_BYTES = 10 * 1024 * 1024;

/**
 * The workflow run dir bound to the calling agent, or null when this is not
 * a workflow-node worker. The binding rides agent.config.workflowRunDir:
 * TaskManager stamps the engine's SpawnTaskOptions.runDir onto it at spawn,
 * the agent factory carries it into the agent's config view. Structural
 * read -- no Agent import, so test doubles and odd hosts answer null.
 */
export function boundWorkflowRunDir(ctx: ToolContext | undefined): string | null {
  const agent = ctx?.get("agent") as { config?: { workflowRunDir?: unknown } } | null | undefined;
  const dir = agent?.config?.workflowRunDir;
  return typeof dir === "string" && dir !== "" ? dir : null;
}

/** True when `child` is `root` or lives under it (separator-safe). */
function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

type Jailed = { ok: true; target: string } | { ok: false; error: string };

/**
 * Resolve `filename` inside the bound run dir. The root is canonicalized
 * (realpath) so a symlinked run-dir path still jails to its real location;
 * every existing ancestor of the target below the root is then resolved and
 * must stay inside it -- a symlinked directory component would otherwise
 * carry the write out of the dir. A symlink AT the target is refused whole
 * (the artifacts of a run are regular files); missing components are fine:
 * the write step mkdir -p's them, and only checked-existing components can
 * hide a link.
 */
async function jailToRunDir(runDir: string, filename: string): Promise<Jailed> {
  let root: string;
  try {
    root = await realpath(resolve(runDir));
  } catch (e: unknown) {
    return { ok: false, error: `run dir '${runDir}' is not usable: ${formatError(e)}` };
  }
  const parts = filename.split(/[\\/]/).filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) {
    return { ok: false, error: `'${filename}' is not a file path inside the run dir` };
  }
  let ancestor = root;
  for (const part of parts.slice(0, -1)) {
    ancestor = join(ancestor, part);
    let st;
    try {
      st = await lstat(ancestor);
    } catch {
      break; // missing: nothing deeper can exist yet; mkdir -p creates it
    }
    if (st.isSymbolicLink()) {
      let real: string;
      try {
        real = await realpath(ancestor);
      } catch (e: unknown) {
        return { ok: false, error: `symlink '${ancestor}' is not resolvable: ${formatError(e)}` };
      }
      if (!isInside(real, root)) {
        return { ok: false, error: `'${filename}' escapes the run dir via symlink '${ancestor}'` };
      }
    }
  }
  const target = join(root, ...parts);
  let targetSt;
  try {
    targetSt = await lstat(target);
  } catch {
    targetSt = null;
  }
  if (targetSt?.isSymbolicLink()) {
    return { ok: false, error: `'${filename}' is a symlink; run-dir artifacts must be regular files` };
  }
  return { ok: true, target };
}

export class WorkflowSubmitTool {
  static readonly TOOL_NAME = WORKFLOW_SUBMIT_TOOL_NAME;
  // pinned: the accept-file contract is the node's reason to exist; a
  // read-only profile's whitelist must not filter the tool out of a worker's
  // request (the structured_output precedent -- a contract tool's absence
  // breaks the run contract, not just the convenience). The extension's
  // PROVIDER_REQUEST handler keeps submit out of every non-worker request,
  // so the pin costs nothing outside workflow spawns.
  metadata: ToolMetadata = { sideEffects: true, difficulty: 1, pinned: true, tags: ["files"] };

  toToolDef(): ToolDef {
    return toolDef(
      WORKFLOW_SUBMIT_TOOL_NAME,
      [
        "Write a file into this workflow node's run directory. The run dir is bound harness-side at spawn time -- it is NOT a parameter.",
        "filename is relative to the run dir: absolute paths, '..' segments and symlinks are refused.",
        "Use it for the node's declared output files and its verdict file (<node-id>.verdict); resubmitting a filename replaces it with a fresh file.",
        `This tool only exists for workflow node workers. Content is capped at ${MAX_SUBMIT_BYTES} bytes (10MB).`,
      ].join(" "),
      {
        properties: {
          filename: param("string", "File path relative to the run dir (e.g. 'result.md' or 'sub/result.md')"),
          content: param("string", "Full file content to write (replaces any previous submission of the same filename)"),
        },
        required: ["filename", "content"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const runDir = boundWorkflowRunDir(ctx);
    if (!runDir) {
      // No binding: not a workflow-node worker. Hard-fail before any fs
      // touch -- the tool never becomes an arbitrary-location write.
      return ToolResult.err(
        "Error: submit is only available inside a workflow node run; no run dir is bound to this session.",
      );
    }
    const args = parseToolInput(input) ?? {};
    const filename = args.filename;
    const content = args.content;
    if (typeof filename !== "string" || filename.trim() === "") {
      return ToolResult.err("Error: filename is required (a non-empty string relative to the run dir)");
    }
    if (typeof content !== "string") {
      return ToolResult.err("Error: content is required (a string)");
    }
    if (isAbsolute(filename)) {
      return ToolResult.err(`Error: '${filename}' is absolute; filename must be relative to the run dir`);
    }
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_SUBMIT_BYTES) {
      return ToolResult.err(`Error: content is ${bytes} bytes; the cap is ${MAX_SUBMIT_BYTES} bytes`);
    }
    const jailed = await jailToRunDir(runDir, filename);
    if (!jailed.ok) return ToolResult.err(`Error: ${jailed.error}`);
    try {
      // Resubmit lands a FRESH file: drop the previous copy first so the
      // gate's mtime-freshness check sees this write, then create the new
      // one exclusively (atomic contents). The unlink->link window is the
      // known ceiling of composing the exclusive primitive; the gate reads
      // only at turn end and the node's own worker is the dir's writer.
      await mkdir(dirname(jailed.target), { recursive: true });
      await rm(jailed.target, { force: true });
      const created = await createExclusive(jailed.target, content);
      if (!created) {
        return ToolResult.err(`Error: '${jailed.target}' reappeared during the write; retry the submission`);
      }
    } catch (e: unknown) {
      return ToolResult.err(`Error: cannot write '${jailed.target}': ${formatError(e)}`);
    }
    return ToolResult.ok(`submitted ${jailed.target} (${bytes} bytes)`)
      .withEntries({ path: jailed.target, bytes });
  }
}