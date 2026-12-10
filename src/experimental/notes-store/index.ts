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
// lever and its system-prompt guidance chunk).

import { HOOKS } from "@core/hooks.ts";
import { ACTIONS } from "@core/commands.ts";
import { Message } from "@core/context/message.ts";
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

/** Mid priority, the band codemode and sauce occupy (after delegation,
 *  before project-context). */
const NOTES_CHUNK_PRIORITY = 260;
const NOTES_CHUNK_NAME = "notes-store";

/** The lever guidance: ONE paragraph, built only while the expansion flag
 *  is on. Teaches the CURRENT contract -- what expand.ts and the
 *  PROVIDER_RESPONSE/CONTEXT hooks actually do today. */
export function buildLeverChunk(): string {
  return [
    "## notes-store lever",
    "To reuse a stored value, write `[-unpack-[key]-unpack-]` instead of pasting it: the harness expands markers in your text and tool-call arguments. Macroize ~40+ token values you repeat rather than pasting them again. Expanded values are inert -- never re-scanned, so a marker inside a stored value stays literal. A marker whose key has no note passes through verbatim; a notice names the missing keys on your next request. A backslash before the opening outputs the marker literally.",
  ].join("\n");
}

/**
 * The missing-key notice. Phrased as a report on ONE response, not a standing
 * claim: the notice is persisted (the loop-detect / file-watch idiom), and the
 * key may well be stored by the time a later round reads it.
 */
function missingKeyNotice(keys: string[]): string {
  return (
    `notes-store: your last response wrote expansion marker(s) for key(s) ` +
    `${keys.map((k) => JSON.stringify(k)).join(", ")}, and no value was stored under ` +
    `them at the time -- the marker text was left verbatim in that message instead of ` +
    `expanding. Store a value with note(key, value) before referencing that key again, ` +
    `or list the stored keys with notes().`
  );
}

export function create(core: CoreContext): ExtensionInstance {
  // One registry per loaded extension == per process: the cache is keyed by
  // session id, so a webui host serves every session from one instance.
  const stores = new NotesStoreRegistry();
  // Missing keys parked for the CONTEXT hook (the loop-detect deferral): a
  // harness message appended at PROVIDER_RESPONSE time would land between an
  // assistant tool_calls block and its results, which 400s strict backends.
  const pendingMissing = new Map<string, string[]>();

  return {
    hooks: {
      [HOOKS.TOOLS_REGISTER]: async (registry) => {
        // The overall flag is honored at the registration seam: off,
        // nothing registers (restart-bound, the `<ext>.enabled` posture).
        // The tool descriptions carry contract only -- the lever guidance
        // lives in the SYSTEM_PROMPT_BUILD chunk below, which reads the
        // expansion flag live per build.
        if (!notesEnabled(core)) return;
        registry.register(NoteTool.TOOL_NAME, new NoteTool(stores));
        registry.register(RecallTool.TOOL_NAME, new RecallTool(stores));
        registry.register(NotesTool.TOOL_NAME, new NotesTool(stores));
      },

      /**
       * The lever guidance chunk: registered/built ONLY while the expansion
       * flag is on. Off, the handler returns undefined and the chunk is
       * OMITTED ENTIRELY -- no inertness sentence, no empty stub (the
       * codemode chunk's disabled-posture precedent). Both flags are read
       * live at build time, so a mid-session flip lands on the next prompt
       * build.
       */
      [HOOKS.SYSTEM_PROMPT_BUILD]: async () => {
        if (!notesEnabled(core) || !expansionEnabled(core)) return undefined;
        return { name: NOTES_CHUNK_NAME, priority: NOTES_CHUNK_PRIORITY, content: buildLeverChunk() };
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
       * A grammar-valid key with no note passes the span through verbatim
       * (no refusal) and parks the key for a system-notice on the model's
       * next request -- the CONTEXT hook below is the delivery path.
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
          // Park the keys: the model hears about them through a system-notice
          // on its next request (the CONTEXT hook below), not through a log
          // line nobody reads. The span itself stays verbatim -- no refusal.
          pendingMissing.set(sessionId, missingKeys);
        }
      },

      /**
       * The missing-key notice's only delivery path. The keys are parked by
       * PROVIDER_RESPONSE and spent here, on the next request's context pass
       * -- after that response's tool results, the only place a harness
       * message may legally land. One shot: the entry is dropped when it
       * fires, so a later response missing again parks a fresh one.
       */
      [HOOKS.CONTEXT]: ({ messages, agent }) => {
        if (!agent) return;
        const sessionId = typeof agent.sessionId === "string" ? agent.sessionId : "";
        if (sessionId === "") return;
        const keys = pendingMissing.get(sessionId);
        if (keys === undefined) return;
        // Spend BEFORE the gate check: both flags are re-read per fire, so a
        // lever pulled between park and delivery would otherwise leave the
        // entry parked to fire as a stale notice whenever it comes back on.
        pendingMissing.delete(sessionId);
        if (!notesEnabled(core) || !expansionEnabled(core)) return;
        const notice = new Message({
          role: "harness",
          source: "harness",
          content: [{ type: "system-notice", text: missingKeyNotice(keys) }],
        });
        // Persisted (the loop-detect / file-watch idiom) so it rides later
        // requests and reaches the session log; the array return puts it in
        // the request that is about to go out.
        agent.addMessage(notice);
        return { messages: [...messages, notice] };
      },

      // Compaction, rewind and /clear replace the context: the response the
      // parked keys came from is gone, and a notice about it would describe a
      // message the model can no longer see.
      [HOOKS.CONTEXT_REPLACED]: ({ agent }) => {
        const sessionId = typeof agent?.sessionId === "string" ? agent.sessionId : "";
        if (sessionId !== "") pendingMissing.delete(sessionId);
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
          pendingMissing.delete(sessionId);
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
