// The three notes-store tools. Each runs harness-side through the ordinary
// tool pipeline: the model passes JSON arguments and never touches a file
// itself, so a read-only-profile worker can use the store exactly as a
// write-enabled one does (profiles gate which tools are declared, not what
// a declared tool does inside the host).
//
// The session id comes from the tool context's agent (the handoff-tool
// pattern: duck-typed, no Agent import -- a context without a session is an
// error result, never a silent global store).

import {
  toolDef,
  param,
  parseToolInput,
  ToolResult,
} from "@core/extensions/tool-utils.ts";
import type { ToolMetadata } from "@core/extensions/tool-registry.ts";
import type { ToolContext } from "@core/extensions/types.ts";
import { formatError } from "@core/error.ts";
import {
  MAX_ENTRIES,
  TOTAL_MAX_BYTES,
  VALUE_MAX_BYTES,
  validateNoteKey,
  type NotesStoreRegistry,
} from "./store.ts";

const KEY_PARAM = param(
  "string",
  "Note key: [a-zA-Z][a-zA-Z0-9_.-]{0,63} (a letter first, then up to 63 letters, digits, underscore, dot, or dash).",
);

function sessionIdFrom(ctx: ToolContext | undefined): string | null {
  const agent = ctx?.get("agent") as { sessionId?: string } | undefined;
  return typeof agent?.sessionId === "string" && agent.sessionId !== ""
    ? agent.sessionId
    : null;
}

export class NoteTool {
  static readonly TOOL_NAME = "note";
  // note() writes the session sidecar; recall/notes stay read-only.
  metadata: ToolMetadata = { sideEffects: true, difficulty: 1, tags: ["utility"] };
  #registry: NotesStoreRegistry;
  // The expansion-lever guidance, gated on notesStore.expansionEnabled at
  // registration time (index.ts passes the flag): off, the description
  // never teaches the lever. Default on -- the shipped posture; the flag
  // is an opt-out.
  #leverGuidance: boolean;

  constructor(registry: NotesStoreRegistry, leverGuidance = true) {
    this.#registry = registry;
    this.#leverGuidance = leverGuidance;
  }

  toToolDef() {
    return toolDef(
      NoteTool.TOOL_NAME,
      "Store a string value under a key in this session's key-value notes store. Re-noting a key overwrites its value. " +
        (this.#leverGuidance
          ? "Values are stored and returned verbatim -- a stored value is never interpreted, so markers inside a value are inert text. " +
            "To reuse a stored value in your output, write the marker [-unpack-[key]-unpack-] instead of pasting it: the harness expands it in your text and tool-call arguments (best for values you would repeat, ~40+ tokens). The conversation log keeps the marker in your prose -- later rounds see the marker, not the value -- so call recall if you need the value again; a marker whose key has no note is left verbatim. "
          : "Values are stored and returned verbatim -- no template expansion or interpretation. ") +
        "Caps: value <= 65536 bytes, <= 200 entries and <= 1 MiB total per session. " +
        "The store is per-session: entries survive a session resume/restart and are never visible to other sessions. " +
        "recall reads one value back; notes lists keys and sizes.",
      {
        properties: {
          key: KEY_PARAM,
          value: param(
            "string",
            "The value to store, kept verbatim; up to 65536 UTF-8 bytes.",
          ),
        },
        required: ["key", "value"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err("Error parsing note arguments");
    }
    if (typeof args.key !== "string") {
      return ToolResult.err("'key' is required and must be a string");
    }
    if (typeof args.value !== "string") {
      return ToolResult.err("'value' is required and must be a string");
    }
    const sessionId = sessionIdFrom(ctx);
    if (!sessionId) {
      return ToolResult.err("notes-store: note requires a session context (no agent session id)");
    }
    try {
      const store = await this.#registry.for(sessionId);
      const err = await store.note(args.key, args.value);
      if (err) return ToolResult.err(err);
      const bytes = Buffer.byteLength(args.value, "utf8");
      return ToolResult.ok(
        `notes-store: stored "${args.key}" (${bytes} bytes); ${store.count()} notes, ${store.totalBytes()} bytes total`,
      ).withEntries({ key: args.key, value_bytes: String(bytes) });
    } catch (e: unknown) {
      return ToolResult.err(`notes-store: ${formatError(e)}`);
    }
  }
}

export class RecallTool {
  static readonly TOOL_NAME = "recall";
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, tags: ["utility"] };
  #registry: NotesStoreRegistry;
  // The expansion-lever guidance; same gate as NoteTool (index.ts, at
  // registration). Default on -- the shipped posture.
  #leverGuidance: boolean;

  constructor(registry: NotesStoreRegistry, leverGuidance = true) {
    this.#registry = registry;
    this.#leverGuidance = leverGuidance;
  }

  toToolDef() {
    return toolDef(
      RecallTool.TOOL_NAME,
      "Return the value stored under key in this session's notes store, verbatim. " +
        "Errors when the key holds no note; use notes to list the stored keys." +
        (this.#leverGuidance
          ? " To reference the value in later output instead of pasting it, write the [-unpack-[key]-unpack-] marker -- the harness expands it in your text and tool-call arguments."
          : ""),
      {
        properties: { key: KEY_PARAM },
        required: ["key"],
      },
    );
  }

  async execute(
    input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const args = parseToolInput(input);
    if (!args) {
      return ToolResult.err("Error parsing recall arguments");
    }
    if (typeof args.key !== "string") {
      return ToolResult.err("notes-store: key must be a non-empty string");
    }
    const keyErr = validateNoteKey(args.key);
    if (keyErr) return ToolResult.err(keyErr);
    const sessionId = sessionIdFrom(ctx);
    if (!sessionId) {
      return ToolResult.err("notes-store: recall requires a session context (no agent session id)");
    }
    try {
      const store = await this.#registry.for(sessionId);
      const value = store.get(args.key);
      if (value === undefined) {
        return ToolResult.err(`notes-store: no note stored under key "${args.key}"`).withHint(
          "call the notes tool to list the stored keys",
        );
      }
      return ToolResult.ok(value);
    } catch (e: unknown) {
      return ToolResult.err(`notes-store: ${formatError(e)}`);
    }
  }
}

export class NotesTool {
  static readonly TOOL_NAME = "notes";
  metadata: ToolMetadata = { sideEffects: false, difficulty: 1, tags: ["utility"] };
  #registry: NotesStoreRegistry;

  constructor(registry: NotesStoreRegistry) {
    this.#registry = registry;
  }

  toToolDef() {
    return toolDef(
      NotesTool.TOOL_NAME,
      "List this session's notes store: every key with its value size in bytes, plus the entry count and total. " +
        "Values are never included -- call recall for a single value.",
      { properties: {} },
    );
  }

  async execute(
    _input: string | Record<string, unknown> | null,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const sessionId = sessionIdFrom(ctx);
    if (!sessionId) {
      return ToolResult.err("notes-store: notes requires a session context (no agent session id)");
    }
    try {
      const store = await this.#registry.for(sessionId);
      return ToolResult.ok(
        JSON.stringify({
          count: store.count(),
          totalBytes: store.totalBytes(),
          caps: {
            maxEntries: MAX_ENTRIES,
            maxValueBytes: VALUE_MAX_BYTES,
            totalMaxBytes: TOTAL_MAX_BYTES,
          },
          entries: store.entries(),
        }),
      );
    } catch (e: unknown) {
      return ToolResult.err(`notes-store: ${formatError(e)}`);
    }
  }
}
