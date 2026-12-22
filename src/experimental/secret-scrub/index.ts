// secret-scrub extension: one content:filter handler over every channel plus
// the logger's synchronous line filter. Config is read once at load
// (restart-bound); enabled=false keeps the module out of the load set.

import { HOOKS } from "@core/hooks.ts";
import { applyContentFilter, type ContentChannel } from "@core/content-filter.ts";
import { getExtensionConfig, type CoreContext, type ExtensionInstance } from "@core/extensions/types.ts";
import { setLogFilter } from "@utils/logger.ts";
import { compileScrubber, type SecretScrubConfig } from "./scrubber.ts";

export function create(core: CoreContext): ExtensionInstance {
  const config = getExtensionConfig<SecretScrubConfig>(core, "secretScrub");
  if (config.enabled === false) return {};

  const compiled = compileScrubber(config);

  const handler = (payload: {
    channel: ContentChannel;
    value: unknown;
    meta?: Record<string, unknown>;
  }): { value: unknown } => {
    switch (payload.channel) {
      case "log":
        return {
          value: typeof payload.value === "string" ? compiled.scrubString(payload.value) : compiled.scrubValue(payload.value),
        };
      case "model.request":
      case "tool.result":
      case "session.log":
      case "ui.event":
      case "diagnostic":
        return { value: compiled.scrubValue(payload.value) };
      default:
        return { value: compiled.scrubValue(payload.value) };
    }
  };

  const removeHook = core.hooks.on(HOOKS.CONTENT_FILTER, handler, { source: "secret-scrub" });
  setLogFilter((line, meta) => applyContentFilter(core.hooks, "log", line, meta) as string);

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    setLogFilter(null);
    removeHook();
  };

  return {
    hooks: {
      [HOOKS.SHUTDOWN_CLEANUP]: () => cleanup(),
    },
    shutdown: async () => cleanup(),
    infoPanel: () => ({
      name: "secret-scrub",
      sections: [
        {
          fields: [
            { key: "builtin_value_rules", value: compiled.builtinValueRules },
            { key: "custom_rules", value: compiled.userRules.length },
            { key: "extra_key_patterns", value: compiled.extraKeyPatterns.length },
          ],
        },
      ],
    }),
  };
}
