// notes-store (experimental): an in-session key-value store for the model --
// note/recall/notes tools plus a /notes chat command. Storage is a
// per-session snapshot sidecar under the data dir (store.ts header carries
// the full rationale, including why the session log is NOT the door);
// values are inert strings, stored and retrieved verbatim.
//
// The experimental tier is the opt-in (AGENTS.md): loaded only when the user
// adds `@experimental` to extensionPaths. No config knobs: the caps are
// constants and the tier itself is the gate, so an `enabled` flag here would
// be speculative surface (AGENTS.md).

import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { formatError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import type { CoreContext, ExtensionInstance } from "@core/extensions/types.ts";
import type { AgentCommandRegistry } from "@core/extensions/registries.ts";
import { NotesStoreRegistry, validateNoteKey } from "./store.ts";
import { NoteTool, NotesTool, RecallTool } from "./tools.ts";

export function create(_core: CoreContext): ExtensionInstance {
  // One registry per loaded extension == per process: the cache is keyed by
  // session id, so a webui host serves every session from one instance.
  const stores = new NotesStoreRegistry();

  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        registry.register(NoteTool.TOOL_NAME, new NoteTool(stores));
        registry.register(RecallTool.TOOL_NAME, new RecallTool(stores));
        registry.register(NotesTool.TOOL_NAME, new NotesTool(stores));
      },

      /**
       * Reclaim the in-memory store when a session's lifetime ends. The
       * sidecar stays on disk: a resumed session (same id) re-reads it, so
       * the drop only frees RAM. A note() in flight when the session ends
       * still lands its snapshot (the write chain holds the store); the
       * resume re-read sees it.
       */
      [HOOKS.SESSION_END]: ({ sessionId }: { sessionId?: string }) => {
        if (typeof sessionId === "string" && sessionId !== "") {
          stores.forget(sessionId);
        }
      },

      /**
       * /notes for inspecting the store from chat: no argument lists keys
       * and sizes; `/notes <key>` shows one value (an explicit ask -- the
       * notes TOOL never dumps values into context by default, this is the
       * user pulling one out). Registered through the command registry's
       * handler step (the loop/compaction/prompts pattern); the
       * command:dispatch pipeline hook is for intercepting OTHER commands.
       */
      [HOOKS.COMMANDS_REGISTER]: async ({ registry: commands }: { registry: AgentCommandRegistry }) => {
        commands.register("notes", {
          description:
            "List this session's notes store (/notes) or show one stored value (/notes <key>)",
          matches: (cmd: string) => cmd === "notes" || cmd.startsWith("notes "),
          handler: async (agent, cmdValue) => {
            const sessionId = typeof agent?.sessionId === "string" ? agent.sessionId : "";
            if (!sessionId) {
              return { action: ACTIONS.ERROR, error: "notes: no session context" };
            }
            try {
              const store = await stores.for(sessionId);
              const wanted = (cmdValue ?? "").slice("notes".length).trim();
              if (wanted !== "") {
                const keyErr = validateNoteKey(wanted);
                if (keyErr) return { action: ACTIONS.ERROR, error: keyErr };
                const value = store.get(wanted);
                if (value === undefined) {
                  return {
                    action: ACTIONS.ERROR,
                    error: `notes: no note stored under key "${wanted}"`,
                  };
                }
                return { action: ACTIONS.DISPLAY, content: value };
              }
              const entries = store.entries();
              const header = `notes store: ${store.count()} entries, ${store.totalBytes()} bytes total`;
              if (entries.length === 0) {
                return { action: ACTIONS.DISPLAY, content: `${header} (empty)` };
              }
              const lines = entries.map((e) => `  ${e.key}  (${e.bytes} bytes)`);
              return { action: ACTIONS.DISPLAY, content: [header, ...lines].join("\n") };
            } catch (e: unknown) {
              logger.warn(`[notes-store] /notes failed: ${formatError(e)}`);
              return { action: ACTIONS.ERROR, error: `notes: ${formatError(e)}` };
            }
          },
        });
      },
    },
  };
}
