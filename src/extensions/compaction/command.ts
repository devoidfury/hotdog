/**
 * The `/compact` command surface: argument parsing, strategy switching,
 * the manual keep-N trim, strategy compaction, and the `--compact-debug`
 * dump. Registered from the COMMANDS_REGISTER hook; the extension's live
 * machinery arrives via CompactCommandDeps so config stays a per-run
 * read, never a captured block.
 */
import { ACTIONS } from "@core/commands.ts";
import { logger } from "@utils/logger.ts";
import { formatError } from "@core/error.ts";
import { sessionsDir } from "@core/session/session-log.ts";
import {
  getExtensionConfig,
  type CommandsRegisterPayload,
  type CoreContext,
} from "@core/extensions/types.ts";
import type { Agent } from "@core/agent.ts";
import type { ModelConfig } from "@core/config/providers.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CompactionStrategy, CompactionStrategyRegistry } from "./strategies.ts";
import { ensureUserTurnGuard, type CompactionSettings } from "./utils.ts";
import { completion } from "./completions.ts";

export interface CompactCommandDeps {
  core: CoreContext;
  registry: CompactionStrategyRegistry;
  /** The live settings view for one run (create()'s runSettings). */
  runSettings: (modelConfig?: ModelConfig | null) => CompactionSettings;
  /** Model config resolution, tolerant of duck-typed/embedded agents. */
  tryModelConfig: (agent: Agent) => ModelConfig | null;
  performCompaction: (
    agent: Agent,
    strategy: CompactionStrategy,
    s: CompactionSettings,
  ) => Promise<boolean>;
}

/**
 * `--compact-debug` / `compactDebug` config: dump settings and message
 * counts to compaction.out.json. Lives in the sessions dir so
 * HOTDOG_SESSIONS_DIR keeps test writes out of the user cache. Returns
 * false when the write failed -- the reply must not claim a file exists.
 */
async function writeCompactionDump(data: Record<string, unknown>): Promise<boolean> {
  const dir = sessionsDir();
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "compaction.out.json"), JSON.stringify(data, null, 2) + "\n");
    return true;
  } catch (err) {
    logger.warn(`[compaction] debug dump failed: ${formatError(err)}`);
    return false;
  }
}

async function handleCompactCommand(
  deps: CompactCommandDeps,
  agent: Agent,
  opts: { keep: number | null; debug: boolean },
): Promise<Record<string, unknown>> {
  const s = deps.runSettings(); // one live read for this command run
  const nonSystemMessages = agent.context.getNonSystem();
  const debug = opts.debug || deps.core.resolved?.compactDebug === true;

  if (nonSystemMessages.length <= 2) {
    return { action: ACTIONS.DISPLAY, content: "Not enough messages to compact." };
  }

  if (opts.keep !== null) {
    const systemMessages = agent.context.getSystem();
    // keep=0 keeps everything, as the old slice(-0) did (pinned behavior).
    const requested = opts.keep === 0 ? nonSystemMessages.length : opts.keep;
    // Back the boundary up over tool results so the kept window never
    // starts on a tool message whose parent assistant tool_calls was
    // dropped -- strict OpenAI-compatible backends reject that. Same rule
    // findFirstKeptIndex enforces for the strategies.
    let start = Math.max(0, nonSystemMessages.length - requested);
    while (start > 0 && nonSystemMessages[start]!.role === "tool") start--;
    const keptMessages = nonSystemMessages.slice(start);
    agent.replaceContext(ensureUserTurnGuard([...systemMessages, ...keptMessages], s.userTurnGuardPrompt));
    const keepContent = `Context compacted to ${keptMessages.length} messages.`;
    if (debug) {
      const written = await writeCompactionDump({
        ts: new Date().toISOString(),
        session_id: agent.sessionId ?? null,
        mode: "keep",
        keep_requested: opts.keep,
        strategy: null,
        settings: { ...s },
        messages: { before: nonSystemMessages.length, after: keptMessages.length },
      });
      if (written) {
        return { action: ACTIONS.DISPLAY, content: keepContent + "\n(Debug mode: debug file written.)" };
      }
    }
    return { action: ACTIONS.DISPLAY, content: keepContent };
  }

  const strategy = deps.registry.get(s.strategy) || deps.registry.getDefault();
  if (!strategy) {
    return { action: ACTIONS.ERROR, error: "No compaction strategy available." };
  }

  // A manual /compact orders compaction NOW -- it is not the
  // notice-first auto-trigger, so the baton pops (same directive the
  // overflow rescue uses). The window is the effective model config
  // when it resolves; duck-typed agents fall back to the core knob.
  const run = { ...deps.runSettings(deps.tryModelConfig(agent)), batonPopNow: true };

  if (!strategy.canCompact(nonSystemMessages, run)) {
    return { action: ACTIONS.DISPLAY, content: "Compaction not applicable with current settings." };
  }

  await deps.performCompaction(agent, strategy, run);

  const resultContent = `Context compacted using '${s.strategy}' strategy.`;
  if (debug) {
    const written = await writeCompactionDump({
      ts: new Date().toISOString(),
      session_id: agent.sessionId ?? null,
      mode: "strategy",
      keep_requested: null,
      strategy: s.strategy,
      settings: { ...run },
      messages: {
        before: nonSystemMessages.length,
        after: agent.context.getNonSystem().length,
      },
    });
    if (written) {
      return { action: ACTIONS.DISPLAY, content: resultContent + "\n(Debug mode: debug file written.)" };
    }
    return { action: ACTIONS.DISPLAY, content: resultContent + "\n(Debug dump failed; see logs.)" };
  }
  return { action: ACTIONS.DISPLAY, content: resultContent };
}

export function registerCompactCommand(
  registry: CommandsRegisterPayload["registry"],
  deps: CompactCommandDeps,
): void {
  const strategyNames = (): string => deps.registry.getAll().map((s) => s.name).join(", ");

  const setStrategy = (name: string) => {
    if (!deps.registry.get(name)) {
      return {
        action: ACTIONS.ERROR,
        error: `Unknown compaction strategy: '${name}'. Available: ${strategyNames()}`,
      };
    }
    // Command-side switch writes the CURRENT generation's block in place
    // (the notify/transaction wiring is separate): writing through the
    // live read keeps the current bag honest instead of mutating a
    // captured one.
    getExtensionConfig<CompactionSettings>(deps.core, "compaction").strategy = name;
    return { action: ACTIONS.DISPLAY, content: `Compaction strategy set to: ${name}` };
  };

  registry.register("compact", {
    description: "Compact context ([n] [--compact-debug]) or switch strategy (<strategy>, compact:<strategy>)",
    mutatesSession: true,
    matches: (cmd: string) =>
      cmd === "compact" || cmd.startsWith("compact ") || cmd.startsWith("compact:"),
    completion,
    handler: async (agent, cmdValue) => {
      const parts = (cmdValue || "").split(/\s+/).filter(Boolean);
      const head = parts[0] || "compact";
      const rest = parts.slice(1);
      const debug = rest.includes("--compact-debug");
      const args = rest.filter((p) => p !== "--compact-debug");

      if (head.startsWith("compact:")) {
        if (args.length > 0) {
          return {
            action: ACTIONS.ERROR,
            error: `Unexpected arguments: ${args.join(" ")}\nUsage: /compact:<strategy> (available: ${strategyNames()})`,
          };
        }
        return setStrategy(head.slice("compact:".length));
      }

      if (args.length === 0) {
        return await handleCompactCommand(deps, agent, { keep: null, debug });
      }

      const first = args[0] ?? "";
      if (deps.registry.get(first)) {
        if (args.length > 1) {
          return {
            action: ACTIONS.ERROR,
            error: `Unexpected arguments: ${args.slice(1).join(" ")}\nUsage: /compact <strategy> (available: ${strategyNames()})`,
          };
        }
        return setStrategy(first);
      }

      if (args.length === 1 && /^\d+$/.test(first)) {
        return await handleCompactCommand(deps, agent, {
          keep: parseInt(first, 10),
          debug,
        });
      }

      return {
        action: ACTIONS.ERROR,
        error: `Unknown argument: '${first}'\nUsage: /compact [n] [--compact-debug] | /compact <strategy> | /compact:<strategy>\nAvailable strategies: ${strategyNames()}`,
      };
    },
  });
}
