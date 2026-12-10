// notes-store (experimental): an in-session key-value store for the model --
// note/recall/notes tools plus a /notes chat command. Storage is a
// per-session snapshot sidecar under the data dir (store.ts header carries
// the full rationale, including why the session log is NOT the door);
// values are inert strings, stored and retrieved verbatim. A
// provider:response hook expands `[-unpack-[key]-unpack-]` markers in
// the model's output against the store (expand.ts header carries that
// contract).
//
// The experimental tier is the OUTER opt-in (AGENTS.md): loaded only when
// the user adds `@experimental` to extensionPaths. The caps stay constants.
// The owner added two config toggles (2026-12-10, overruling the earlier
// "no knobs -- the tier itself is the gate" stance), both defaulting on --
// opt-outs under the tier, not additional opt-ins: `enabled` (the whole
// extension: tools + /notes + lever) and `expansionEnabled` (the expansion
// lever and its tool-description guidance).

import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { formatError } from "@core/error.ts";
import { logger } from "@utils/logger.ts";
import { getExtensionConfig, type CoreContext, type ExtensionInstance } from "@core/extensions/types.ts";
import type { AgentCommandRegistry } from "@core/extensions/registries.ts";
import { NotesStoreRegistry, validateNoteKey, type NotesStore } from "./store.ts";
import { expandMarkers, MARKER_OPEN, type NoteLookup } from "./expand.ts";
import { NoteTool, NotesTool, RecallTool } from "./tools.ts";

/**
 * The config key this extension's configSchema registers. Chosen per the
 * documented convention -- camelCase of the extension name
 * (docs/agents/extensions.md; the sessionLog/stringLength/coreTools keys).
 * The two knobs are flat properties inside the one object (the agents-md
 * enabled+autoload shape): the repo's extension schemas carry no typed
 * nested sub-objects, so the expansion flag is a sibling `expansionEnabled`,
 * not a nested `expansion.enabled`.
 */
const NOTES_CONFIG_KEY = "notesStore";

interface NotesConfig {
  enabled?: boolean;
  expansionEnabled?: boolean;
}

/** Point-of-use reads over the `notesStore` block (the codemode
 *  enablement/exec pattern): getExtensionConfig's own header -- a block
 *  captured at create() time belongs to that generation. */
function notesEnabled(core: CoreContext): boolean {
  return getExtensionConfig<NotesConfig>(core, NOTES_CONFIG_KEY).enabled !== false;
}

function expansionEnabled(core: CoreContext): boolean {
  return getExtensionConfig<NotesConfig>(core, NOTES_CONFIG_KEY).expansionEnabled !== false;
}

export function create(core: CoreContext): ExtensionInstance {
  // One registry per loaded extension == per process: the cache is keyed by
  // session id, so a webui host serves every session from one instance.
  const stores = new NotesStoreRegistry();

  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        // The overall flag is honored at the registration seam: off,
        // nothing registers (restart-bound, the `<ext>.enabled` posture). The
        // expansion flag rides into the tools here, at registration: the
        // lever guidance in the note/recall descriptions is built with it
        // in hand, so a dead lever is never taught to the model.
        if (!notesEnabled(core)) return;
        const lever = expansionEnabled(core);
        registry.register(NoteTool.TOOL_NAME, new NoteTool(stores, lever));
        registry.register(RecallTool.TOOL_NAME, new RecallTool(stores, lever));
        registry.register(NotesTool.TOOL_NAME, new NotesTool(stores));
      },

      /**
       * The expansion lever (expand.ts header carries the full contract):
       * `[-unpack-[key]-unpack-]` markers in the model's output expand
       * against this session's store -- assistant prose inline, tool-call
       * argument JSON with the inserted values JSON-escaped. Single pass,
       * values inert.
       * LOG RETENTION: response.fullText is NOT rewritten -- the persisted
       * assistant message (and every later round the model reads) carries
       * the raw marker, so the note's value never rides the assistant prose
       * back into context. The correction event gives live surfaces the
       * expanded body; tool-call arguments expand in place (the tool
       * receives the value, and the expanded arguments ride the message as
       * usual).
       * A grammar-valid key with no note WARNS and passes the span through
       * verbatim -- no refusal, the response proceeds.
       * Gated on both flags, re-read per fire (the codemode posture):
       * `notesStore.enabled` off or `notesStore.expansionEnabled` off, the
       * handler is inert -- markers pass through literally, no expansion
       * (the @experimental tier stays the outer gate).
       */
      [HOOKS.PROVIDER_RESPONSE]: async ({ response, agent }) => {
        if (!notesEnabled(core) || !expansionEnabled(core)) return;
        if (!agent || agent.cancelled) return;
        const sessionId = typeof agent.sessionId === "string" ? agent.sessionId : "";
        if (sessionId === "") return;
        // Hot-path guard: no marker opening anywhere means no store access.
        const toolCalls = response.finalToolCalls ?? [];
        const hasMarker =
          response.fullText.includes(MARKER_OPEN) ||
          toolCalls.some(
            (tc) =>
              typeof tc.function?.arguments === "string" &&
              tc.function.arguments.includes(MARKER_OPEN),
          );
        if (!hasMarker) return;
        let store: NotesStore;
        try {
          store = await stores.for(sessionId);
        } catch (e: unknown) {
          // Scratch state never blocks a session (the same posture as a
          // corrupt snapshot): skip the expansion, leave the text alone.
          logger.warn(
            `[notes-store] response expansion skipped, store open failed (session ${sessionId}): ${formatError(e)}`,
          );
          return;
        }
        const lookup: NoteLookup = (key) => store.get(key);
        const missingKeys: string[] = [];
        const collectMissing = (keys: string[]): void => {
          for (const key of keys) if (!missingKeys.includes(key)) missingKeys.push(key);
        };
        if (response.fullText.includes(MARKER_OPEN)) {
          const result = expandMarkers(response.fullText, lookup);
          collectMissing(result.missingKeys);
          // Live correction: the stream already emitted the raw markers, and
          // the LOG keeps them too (log retention -- fullText is never
          // rewritten), so this event is what live surfaces use to show the
          // expanded body. Emit only when the scanner actually changed the
          // text: undefined-key spans stay verbatim, but a consumed
          // escape-hatch backslash IS a change. The emitOutput guard is the
          // user-gate idiom: a hand-built agent (tests) may lack the method.
          if (
            result.text !== response.fullText &&
            typeof agent.emitOutput === "function"
          ) {
            agent.emitOutput("assistant_text_replaced", { content: result.text });
          }
        }
        for (const tc of toolCalls) {
          const rawArgs = tc.function?.arguments;
          if (typeof rawArgs !== "string" || !rawArgs.includes(MARKER_OPEN)) continue;
          const result = expandMarkers(rawArgs, lookup, { json: true });
          // Mutate in place (the tool-call-repair pattern): finalToolCalls
          // keeps its array, ids, and names; only the arguments change.
          tc.function.arguments = result.text;
          collectMissing(result.missingKeys);
        }
        if (missingKeys.length > 0) {
          // Warn, never refuse: the span stays verbatim and the response
          // proceeds. The model sees its own marker text in later rounds
          // (the log keeps it) -- that is the failure signal; this line is
          // for the harness log.
          logger.warn(
            `[notes-store] marker(s) reference unstored key(s) ${missingKeys.join(", ")}; left verbatim, response proceeds (session ${sessionId})`,
          );
        }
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
        if (!notesEnabled(core)) return;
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
