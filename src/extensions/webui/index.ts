import { HOOKS } from "@core/hooks.ts";
import { createWebuiServer, type WebuiConfig } from "./server.ts";
import { CoreContext, ExtensionInstance, getExtensionConfig } from "@core/extensions/types.ts";
import { CliArgv } from "@core/config/index.ts";
import { formatError } from "@core/error.ts";

async function handleWebuiSubcommand(_cliArgs: CliArgv, core: CoreContext): Promise<number> {
  try {
    const config = getExtensionConfig<WebuiConfig>(core, "webui");
    const webui = await createWebuiServer(core, config);
    const { wsServer } = webui;

    await new Promise<void>((resolve) => {
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        wsServer.stopCleanupLoop();
        // Commit-point drain (SIGTERM and SIGINT alike): let in-flight turns
        // reach their next fsynced commit point (bounded at 10s), then
        // interrupt stragglers, so a planned restart never exits mid-write.
        await wsServer.drainSessions();
        // Through the server handle, never a captured listener: a port rebind
        // during this process's life replaced it, and dispose() is also what
        // takes the live-config hooks and the audit surface down (a stopped
        // server must not be the thing a later config write "applies" to).
        webui.dispose();
        wsServer.stopTaskManager();
        resolve();
      };

      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

    return 0;
  } catch (err) {
    console.error(`[webui] Failed to start server: ${formatError(err)}`);
    return 1;
  }
}

// Surface hint emitted into the system prompt for WebUI browser sessions. The
// extension autoloads in every session type, so the chunk is gated on the
// process actually serving `hotdog webui` (set by the subcommand handler).
// Keeping the decision a pure function of `serving` makes both branches
// testable without mutating process-wide state.
const WEBUI_SURFACE_CHUNK = {
  name: "webui-surface",
  priority: 100,
  content:
    "Assistant responses are rendered from markdown to html; surface URLs as markdown links ([label](url)) rather than bare text. When pointing at a file the user may want to open, link it as [label](file:///absolute/path) so it opens in the UI; paths must be absolute on this machine.",
};

/** WebUI surface chunk when serving, undefined otherwise (CLI sessions). */
export function webuiSurfaceChunk(serving: boolean) {
  return serving ? WEBUI_SURFACE_CHUNK : undefined;
}

let servingWebui = false;

/** Set by the `webui` subcommand handler; separate for testability. */
export function markServingWebui(): void {
  servingWebui = true;
}

export function create(_core: CoreContext): ExtensionInstance {
  return {
    hooks: {
      [HOOKS.CLI_SUBCOMMANDS_REGISTER]: async (registry) => {
        registry.register("webui", {
          description: "Start the WebUI server (HTTP + WebSocket + frontend)",
          handler: async (cliArgs, core) => {
            markServingWebui();
            return handleWebuiSubcommand(cliArgs, core);
          },
        });
      },
      [HOOKS.SYSTEM_PROMPT_BUILD]: async () => webuiSurfaceChunk(servingWebui),
    },
  };
}
