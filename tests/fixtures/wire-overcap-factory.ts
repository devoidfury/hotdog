// Oversized-result fixture for the runner frame-cap e2e
// (tests/core/tool-exec-frame-overflow.test.ts): a tool whose SUCCESSFUL
// answer is legal tool output well over MAX_FRAME_BYTES (the way find's or
// project_info's widest calls are), plus an image variant and a plain-value
// variant. Registered through a real descriptor, so the answer frame is the
// runner's real `capWireResult` output -- the entry must SURVIVE with an
// honest truncation, not overflow the broker-side decoder.

import { ToolResult } from "@core/extensions/tool-utils.ts";
import type { Tool } from "@core/extensions/tool-registry.ts";
import type { WireToolConfig } from "@core/tool-exec-protocol.ts";

interface OvercapArgs {
  bytes?: number;
  images?: boolean;
  plain?: boolean;
}

function overTool(): Tool {
  return {
    metadata: { sideEffects: false, difficulty: 1 },
    toToolDef: () => null,
    async execute(input: string | Record<string, unknown> | null) {
      const args = (input && typeof input === "object" ? input : {}) as OvercapArgs;
      const bytes = args.bytes ?? 5_000_000;
      let i = 0;
      const text = Array.from(
        { length: Math.ceil(bytes / 48) },
        () => `line ${++i} ${"p".repeat(42)}`,
      )
        .join("\n")
        .slice(0, bytes);
      if (args.plain) return text;
      const result = ToolResult.ok(text).withEntries({ wire_probe: "whole" });
      if (args.images) {
        result.images = [{ type: "image", mimeType: "image/png", data: "A".repeat(500_000) }];
      }
      return result;
    },
  };
}

export const WIRE_TOOL_FACTORIES: Record<string, (cfg: WireToolConfig) => Tool> = {
  over: () => overTool(),
};
