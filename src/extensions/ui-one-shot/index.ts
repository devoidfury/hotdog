import { formatError } from "@core/error.ts";
import { HOOKS } from "@core/hooks.ts";
import { Message } from "@core/context/message.ts";
import { formatToolResult } from "@core/extensions/tool-utils.ts";
import { CliSubcommandRegistryLike } from "@core/extensions/registries.ts";
import { logger } from "@utils/logger.ts";
import { CliOutputSink } from "@utils/cli/cli.ts";
import type { LlmClient } from "@core/llm-client/client.ts";
import { buildTaskConfigOptions, SessionManager, type AgentLike } from "@core/session/index.ts";
import { createAgentFactory } from "@core/agent-factory.ts";
import { restoreSessionIntoAgent } from "@core/session/session-log.ts";
import { resumeHeldCall, type HeldResumeAgent } from "@core/session/held-calls.ts";
import { getSessionRow } from "@core/session/session-index.ts";
import { registerTaskManagerService } from "../subagents/index.ts";
import { OneShotChannel } from "./oneshot-channel.ts";
import { JsonlEventWriter, resultRecord } from "../ui-rpc/protocol.ts";
import { StructuredOutputTool, resolveOutputSchema, STRUCTURED_OUTPUT_TOOL_NAME } from "./structured-output.ts";
import type { CoreContext, ExtensionInstance, ResolvedConfig } from "@core/extensions/types.ts";
import type { PaletteOptions } from "@utils/cli/colors.ts";
import type { CoreConfigWithExtensions, CliArgv } from "@core/config/index.ts";
import type { ModelConfig } from "@core/config/providers.ts";

/** Per-run capture for `--json-schema` mode. */
interface StructuredRun {
  payload: Record<string, unknown> | null;
}

async function runOneShot(
  cli: CliArgv,
  core: CoreContext,
  resolved: ResolvedConfig,
  config: CoreConfigWithExtensions,
  modelRegistry: Record<string, ModelConfig>,
  sink: CliOutputSink | JsonlEventWriter | null,
  buildAgent: (agentConfig: Record<string, unknown>) => Promise<AgentLike>,
  llmClient: LlmClient,
  structured: StructuredRun | null,
): Promise<number> {
  const sessionManager = await SessionManager.create({
    hooks: core.hooks,
    extensions: core.extensions,
    buildAgent,
    initialConfig: cli,
    llmClient: llmClient,
    modelRegistry,
    coreConfig: config,
    taskConfig: buildTaskConfigOptions(resolved),
    // Mirrors the interactive CLI: without it the TaskManager cannot resolve
    // worker profiles from the config directory.
    profileManager: resolved.profileManager,
  });

  // Publish the TaskManager for lazy lookup by subagent tools; extensions
  // (and their tools) were loaded before this session existed.
  registerTaskManagerService(core, sessionManager.getTaskManager());

  // Machine mode: stdout is records only -- no bare newline, no "Session:" trailer.
  const isJsonl = sink instanceof JsonlEventWriter;

  // One turn is the whole contract in every one-shot mode. The bus loop
  // otherwise only ends on cancel(), so end the main session's first stopped
  // turn by cancelling the bus; that resolves runUntilCancelled
  // deterministically rather than relying on event-loop drain, so the payload
  // / result record / exit code below always run. Subagent TURN_ENDs are
  // filtered by session id.
  const mainSessionId = sessionManager.sessionId();
  core.hooks.on(HOOKS.TURN_END, ({ stopped, agent }: { stopped: boolean; agent?: { sessionId?: string } }) => {
    if (!stopped || !mainSessionId) return;
    if (agent?.sessionId && agent.sessionId !== mainSessionId) return;
    sessionManager.cancel(mainSessionId);
  });

  // Constructed for side-effect: attach() subscribes the sink to session events.
  // In --json schema mode there is no sink(structured), raw JSON is printed at the end instead, so skip the channel and all normal stdout.
  if (sink) {
    new OneShotChannel({
      sessionManager,
      sessionId: sessionManager.sessionId()!,
      sink,
    });
  }

  const promptText = cli.prompt || (Array.isArray(cli.args) ? cli.args.join(" ") : "");
  sessionManager.enqueue(sessionManager.sessionId()!, promptText);

  let exitCode = 0;
  try {
    const bus = sessionManager.getBus(sessionManager.sessionId()!);
    if (bus) {
      await bus.runUntilCancelled();
      // The bus swallows a failed turn into an isRunError event and keeps the
      // loop alive for interactive hosts. A one-shot run has no later turn to
      // recover in, so the run's failure is this process's exit status -- the
      // documented 1 (or the error's own code) instead of a false success.
      const runError = bus.lastRunError;
      if (runError != null) exitCode = (runError as { exitCode?: number }).exitCode ?? 1;
    }
    if (!structured && !isJsonl) console.log("\n");
  } catch (e: unknown) {
    logger.error(formatError(e));
    exitCode = (e as { exitCode?: number }).exitCode ?? 1;
  } finally {
    if (isJsonl) {
      sink!.writeRecord(resultRecord(sessionManager.sessionId(), exitCode));
    } else if (!structured) {
      const oneShotSessionId = sessionManager.sessionId();
      if (oneShotSessionId) {
        console.log(`Session: ${oneShotSessionId}`);
      }
    }
    sessionManager.getTaskManager()?.stop();
    await core.extensions.cleanup();
  }

  if (structured) {
    if (structured.payload === null) {
      logger.error(
        "run ended without a valid " + STRUCTURED_OUTPUT_TOOL_NAME + " tool call",
      );
      exitCode = exitCode || 1;
    } else {
      console.log(JSON.stringify(structured.payload));
    }
  }

  return exitCode;
}

async function handlePromptSubcommand(
  cli: CliArgv,
  core: CoreContext,
): Promise<number> {
  const { config } = core;
  const resolved = core.resolved!;

  const modelRegistry = resolved.modelRegistry;

  const jsonEvents = cli.jsonEvents === true;
  // Two stdout contracts cannot share one stdout.
  if (jsonEvents && (cli as Record<string, unknown>).jsonSchema) {
    console.error("--json-events cannot be combined with --json-schema");
    return 1;
  }

  // --json-schema: register the synthetic terminal tool and capture its payload. When present, the normal CLI sink is dropped so stdout carries only the bare JSON.
  let structured: StructuredRun | null = null;
  const schemaArg = (cli as Record<string, unknown>).jsonSchema;
  if (typeof schemaArg === "string" && schemaArg.trim().length > 0) {
    const { schema, error } = await resolveOutputSchema(schemaArg);
    if (!schema) {
      console.error(`--json-schema: ${error}`);
      return 1;
    }
    structured = { payload: null };
    const capture = structured;
    const tool = new StructuredOutputTool(schema, (payload) => {
      capture.payload = payload;
    });
    core.toolRegistry.register(STRUCTURED_OUTPUT_TOOL_NAME, tool);
  }

  let sink: CliOutputSink | JsonlEventWriter | null = null;
  if (jsonEvents) {
    sink = new JsonlEventWriter();
  } else if (!structured) {
    const palette = await CliOutputSink.resolve(
      cli.colors !== false,
      (cli.theme || config.theme || "dark") as string,
      (config.colors as PaletteOptions) || null,
    );
    sink = new CliOutputSink({
      ...resolved,
      palette,
      toolCallDisplayFormat: resolved.toolCallDisplayFormat,
      toolOutputFmt: resolved.toolOutputFmt,
      // Same as the interactive CLI: -p must not echo the user's prompt back.
      hideUserMessage: true,
      // Same display-hints wiring as the interactive CLI, declared parts included.
      argDisplay: (toolName) => core.toolRegistry.getMetadata(toolName)?.argDisplay,
      display: (toolName) => core.toolRegistry.getMetadata(toolName)?.display,
    });
  }

  const llmClient = core.createLlmClient();

  const factory = createAgentFactory(core, { resolved, config, llmClient });

  // `-s <id>` on a one-shot run means "continue that session": the factory
  // adopts the id (initialConfig is the CLI argv), so replay the existing
  // log into the fresh agent. Without this the run appends to a log the
  // model never read. Same helper as the interactive CLI's resume.
  const buildAgent: (agentConfig: Record<string, unknown>) => Promise<AgentLike> = async (agentConfig) => {
    const agent = await factory(agentConfig);
    const { pendingQuestions, profile } = await restoreSessionIntoAgent(agent, cli.sessionId as string | undefined);
    // Restore the profile the session ended on so the resumed agent runs with
    // the same tools / model / body it had before the crash.
    if (profile && resolved.profileManager) {
      const profiles = resolved.profileManager.getProfilesForSwitch();
      const p = profiles[profile];
      if (p) agent.applyProfile(profile, p);
    }
    // Model precedence on resume: explicit -m > the model the index attests from the log (what the session actually ran on; wins over a profile-implied model from applyProfile above) > profile/boot default.
    if (cli.sessionId && agent.sessionId === cli.sessionId) {
      const cliModel = typeof cli.model === "string" && cli.model ? cli.model : null;
      const attestedModel = getSessionRow(cli.sessionId)?.model ?? null;
      if (!cliModel && attestedModel) {
        agent.model = attestedModel;
      } else if (!cliModel && !attestedModel) {
        // stderr, not stdout: --json-schema keeps stdout bare JSON.
        console.error(
          `Resuming ${cli.sessionId} with no model attested in its log (legacy log or an index rebuilt from one): ` +
            `continuing on the default model (${agent.model}). Pass -m <model> if that is wrong.`,
        );
      }
    }
    // No human on a one-shot resume: ordinary question holds close honestly as
    // unanswered (error tool result); approval and elicitation holds resolve
    // through the shared resume path (durable allow still runs the tool, deny
    // blocks honestly, an open approval prompt fails closed on the missing UI,
    // and elicitations never inject an answer as the tool result).
    for (const q of pendingQuestions) {
      if (q.kind !== undefined) {
        await resumeHeldCall(agent as unknown as HeldResumeAgent, q);
        continue;
      }
      agent.addMessage(
        new Message({
          role: "tool",
          content: [
            formatToolResult(
              "User is not connected (non-interactive resume); this question was not answered.",
              "question",
              false,
            ),
          ],
          toolCallId: q.toolCallId,
          source: "tool",
        }),
      );
    }
    return agent;
  };

  return await runOneShot(
    cli,
    core,
    resolved as ResolvedConfig,
    config,
    modelRegistry as Record<string, ModelConfig>,
    sink,
    buildAgent,
    llmClient,
    structured,
  );
}

export function create(core: CoreContext): ExtensionInstance {
  return {
    hooks: core.hooks
      ? {
          // The `-p/--prompt` flag selects this subcommand declaratively
          // (extension.json "isSubcommand"), so it resolves before extensions
          // load and `main()` can bail early when nothing will run.
          [HOOKS.CLI_SUBCOMMANDS_REGISTER]: async (registry: CliSubcommandRegistryLike) => {
            registry.register("prompt", {
              description:
                "One-shot prompt mode — run a single prompt and exit",
              handler: handlePromptSubcommand,
            });
          },
        }
      : undefined,
  };
}
