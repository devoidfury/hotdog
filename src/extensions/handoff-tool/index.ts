import fs from "node:fs/promises";
import { cwd } from "node:process";
import { HOOKS } from "@core/hooks.ts";
import {
  toolDef,
  param,
  ToolResult,
  parseToolInput,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import { CoreContext, ExtensionInstance, ToolContext, getExtensionConfig } from "@core/extensions/types.ts";
import { ConfigError } from "@core/error.ts";
import { Workspace } from "@utils/workspace.ts";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

interface HandoffPayload {
  content: string;
  failedAttempts?: string[];
  files?: string[];
}

export class HandoffTool {
  static readonly TOOL_NAME = "handoff";
  metadata: ToolMetadata = { sideEffects: true, difficulty: 3, tags: ["manager"] };

  constructor(private pending: Map<string, HandoffPayload>) {}

  toToolDef() {
    return toolDef(
      HandoffTool.TOOL_NAME,
      "Transition to a new phase by clearing context and restarting with a prepared plan. Use when transitioning work phase, examples: planning → execution, research → implementation, analysis → action, or need fresh focus on essential context, or when asked to prepare a plan and execute. Be thorough yet concise. Don't paste file contents, and don't over-describe what's inside the files.",
      {
        properties: {
          content: param(
            "string",
            "The handoff content - a clear summary of the task and instructions for the next phase.",
          ),
          failedAttempts: param(
            "array",
            "Optional list of approaches tried that failed, saying what was attempted and why it did not work, to avoid repeating dead-ends. Omit anything not relevant to remaining work.",
            {
              items: { type: "string" },
            },
          ),
          files: param(
            "array",
            "Optional list of file paths relevant to the next phase.",
            {
              items: { type: "string" },
            },
          ),
        },
        required: ["content"],
      },
    );
  }

  async execute(input: string | Record<string, unknown> | null, ctx?: ToolContext): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args || !args.content || typeof args.content !== "string") {
      return ToolResult.err("Handoff requires a non-empty 'content' field");
    }

    const payload: HandoffPayload = {
      content: args.content,
      failedAttempts: Array.isArray(args.failedAttempts)
        ? (args.failedAttempts as string[]).filter((f) => typeof f === "string")
        : undefined,
      files: Array.isArray(args.files)
        ? (args.files as string[]).filter((f) => typeof f === "string")
        : undefined,
    };

    // Defer the actual context clear + enqueue to the TURN_END hook so tool
    // results are added to the conversation before it gets cleared.
    const agent = ctx?.get("agent") as { sessionId?: string } | undefined;
    const sessionId = agent?.sessionId || "default";
    this.pending.set(sessionId, payload);

    return ToolResult.stop(
      `Handoff prepared. Context will be cleared and the agent will restart with your plan.\n\n` +
        `Your handoff content has been captured and will be the starting point for the next phase.`,
    ).withEntries({
      status: "handoff_ready",
    });
  }
}

// ── Extension Entry Point ──────────────────────────────────────────────────

export function create(core: CoreContext): ExtensionInstance {
  // The boot gate ONLY (X/P1: false-at-boot means the extension does not
  // exist; untouched). The one live knob, autoIncludeFilesUnderBytes, is read
  // per handoff below -- nothing else from the block is captured here.
  const config = getExtensionConfig<{ enabled?: boolean }>(core, "handoffTool");

  if (config.enabled === false) {
    return {};
  }

  // autoIncludeFilesUnderBytes is read PER HANDOFF (at the point
  // of use in collectFiles), no longer captured at create(). FAIL-LOUD
  // doctrine kept, moved with the read: an invalid value REFUSES the
  // file-carrying handoff with a ConfigError that surfaces as the TURN_END
  // "Handoff error: ..." emission BEFORE any context is cleared -- never a
  // silent default, never a zeroed feature (a handoff with no files uses no
  // bytes limit and is untouched, honestly: the value is not consulted).
  // The old boot-time throw is retired by the migration (a
  // captured boot value is exactly what per-handoff reads remove); a bad live write lands
  // on the NEXT file-carrying handoff instead of at startup.
  const resolveAutoIncludeBytes = (): number => {
    const raw = getExtensionConfig<{ autoIncludeFilesUnderBytes?: number }>(
      core,
      "handoffTool",
    ).autoIncludeFilesUnderBytes;
    // The resolved config always carries the schema default from
    // extension.json; fail loudly if it is missing or invalid rather than
    // silently falling back to a second copy of the default here.
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new ConfigError(
        `handoffTool.autoIncludeFilesUnderBytes must be a non-negative number, got: ${String(raw)}`,
      );
    }
    return raw;
  };

  // Keyed by session id: the tool instance is shared across all sessions
  // (e.g. multiple webui clients), so pending handoffs must be namespaced.
  const pending = new Map<string, HandoffPayload>();

  const handoffTool = new HandoffTool(pending);

  // Inlines files that exist and are small enough as file-include wrapper
  // parts (the same shape the file-attachment extension and webui uploads
  // use); everything else (too large, missing, binary, a directory, or
  // rejected by the workspace boundary) is listed with a note. Per-file
  // failures are swallowed so a bad path can never break the handoff.
  async function collectFiles(
    files: string[],
    workspace: Workspace,
  ): Promise<{ includes: Array<Record<string, unknown>>; notes: string[] }> {
    // ONE per-handoff read: the value the whole file pass enforces,
    // resolved at use. An invalid published value throws ConfigError from
    // here; the TURN_END catch renders it as the loud "Handoff error" line
    // with the session and its context fully intact (refusal, not default).
    const autoIncludeBytes = resolveAutoIncludeBytes();
    const includes: Array<Record<string, unknown>> = [];
    const notes: string[] = [];
    // Dedup by resolved path: the model can list the same file twice, or
    // via different notations ("a/b" and "./a/b"); inlining it twice only
    // burns context.
    const seen = new Set<string>();

    for (const file of files) {
      let resolved: string;
      try {
        resolved = workspace.resolveSafe(file);
      } catch {
        notes.push(`- ${file} (path rejected)`);
        continue;
      }
      if (seen.has(resolved)) continue;
      seen.add(resolved);

      let stats;
      try {
        stats = await fs.stat(resolved);
      } catch {
        notes.push(`- ${file} (not found)`);
        continue;
      }

      if (stats.isDirectory()) {
        notes.push(`- ${file} (directory)`);
        continue;
      }
      // autoIncludeBytes of 0 means "never inline", including 0-byte files.
      if (autoIncludeBytes <= 0 || stats.size > autoIncludeBytes) {
        notes.push(`- ${file} (${formatBytes(stats.size)})`);
        continue;
      }

      let content: string;
      try {
        content = await fs.readFile(resolved, "utf-8");
      } catch {
        notes.push(`- ${file} (unreadable)`);
        continue;
      }
      if (content.includes("\u0000")) {
        notes.push(`- ${file} (${formatBytes(stats.size)}, binary)`);
        continue;
      }

      includes.push({ type: "file-include", path: file, content });
    }

    return { includes, notes };
  }

  // Formats the handoff payload as the first user message of the fresh
  // conversation, as semantic content parts (see context/wrappers.ts): the
  // harness framing is `text`, the model-authored plan/failed-attempts ride
  // `untrusted` parts (mangled at the wire regardless of the message's
  // provenance), and inlined files ride `file-include` wrapper parts so the
  // wire frames them per the format's trust spec and every sink can split
  // them out as attachments. No hand-rolled fences.
  async function buildHandoffMessage(
    payload: HandoffPayload,
    workspace: Workspace,
  ): Promise<Array<Record<string, unknown>>> {
    const parts: Array<Record<string, unknown>> = [];

    parts.push({ type: "text", text: "## Plan\n" });
    parts.push({ type: "untrusted", text: payload.content });

    if (payload.failedAttempts && payload.failedAttempts.length > 0) {
      parts.push({ type: "text", text: "\n\n## Tried and Failed\n" });
      // Dead ends are model-authored too, and the lines interpolate them.
      parts.push({
        type: "untrusted",
        text: payload.failedAttempts.map((f) => `- ${f}`).join("\n"),
      });
    }

    if (payload.files && payload.files.length > 0) {
      const { includes, notes } = await collectFiles(payload.files, workspace);
      parts.push({ type: "text", text: "\n\n## Relevant Files\n" });
      for (const file of includes) {
        parts.push(file);
        parts.push({ type: "text", text: "\n" });
      }
      if (notes.length > 0) {
        // The notes interpolate model-listed paths, so they ride untrusted.
        parts.push({ type: "untrusted", text: `\n${notes.join("\n")}` });
      }
    }

    parts.push({
      type: "text",
      text: "\n\n_This conversation started from a handoff. The plan above was prepared in a previous phase. Proceed with execution._",
    });

    return parts;
  }

  return {
    // Claim the turn before default-priority continuation handlers (loop).
    hookPriorities: { [HOOKS.TURN_END]: 10 },
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register("handoff", handoffTool);
      },

      [HOOKS.TURN_END]: async ({ stopped, cancelled, agent, toolResults, claimTurn }) => {
        if (!agent) {
          return;
        }

        // Keyed by agent session id to match the tool's pending map.
        const sessionId = agent.sessionId || "default";

        // A cancelled turn leaves a stale pending handoff; drop it so a later
        // turn in this session can't accidentally consume it.
        if (cancelled) {
          pending.delete(sessionId);
          return;
        }

        if (!stopped || !pending.has(sessionId)) {
          return;
        }

        const handoffCalled = toolResults?.some((tr) => tr.toolName === "handoff");
        if (!handoffCalled) {
          return;
        }

        // Own this turn's continuation before any await (the claim must be
        // visible to handlers notified after us). Pending stays: a later
        // handoff call can still claim.
        if (claimTurn && !claimTurn()) {
          return;
        }

        const handoff = pending.get(sessionId)!;
        pending.delete(sessionId); // Clear immediately to avoid re-processing

        try {
          // Build everything BEFORE touching the session: if workspace
          // construction or message building throws, we must not have
          // cleared context with no replacement message enqueued.
          // Same boundary as the file tools: configured roots (denylist
          // from config, or the built-in default) or the process CWD.
          const roots = agent.config?.workspaceRoots ?? [];
          const base = roots.length > 0 ? roots : [cwd()];
          const deny = agent.config?.workspaceDeny;
          const workspace = deny != null ? new Workspace(base, deny) : new Workspace(base);

          const message = await buildHandoffMessage(handoff, workspace);

          await agent.clearContext();
          await agent.ensureSystemPrompt();
          // Harness provenance is the only way the wrapper parts survive the
          // bus queue boundary (sanitizeQueuedContent); the model-authored
          // pieces ride `untrusted` parts inside it, mangled at the wire.
          // The system tag keeps the handoff turn out of the user's queue
          // box (it is a harness transition, not a message they sent). No
          // steering: this fires at the TURN_END of a turn that just cleared
          // its context, so the handoff needs a turn of its own. `steering:
          // true` would not fall through (TURN_END fires inside Agent.run, so
          // the bus can still be isRunning) -- it would just park in the dying
          // turn and ride back through takeUndeliveredSteering.
          agent.enqueue(message, { source: "harness", system: true });
        } catch (e: unknown) {
          // Emit instead of rethrowing so a failure mid-transition doesn't
          // break the agent loop.
          const errorMsg = e instanceof Error ? e.message : String(e);
          agent.emitOutput("command_result", {
            content: `Handoff error: ${errorMsg}`,
          });
        }
      },

      // A dead session must not keep its pending handoff alive: in a
      // long-lived host the map grows with every session, and a reused
      // session id would inherit a stale plan. Same reclaim hook user-gate
      // uses.
      [HOOKS.SESSION_END]: ({ sessionId }: { sessionId: string }) => {
        pending.delete(sessionId);
      },
    },

    // Expose for external use / testing
    HandoffTool,
  };
}
