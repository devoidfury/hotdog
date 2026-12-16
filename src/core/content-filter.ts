// Generic synchronous content-filter primitive.
//
// Core owns the channel, payload, fail-closed pipeline and the helper call
// sites use. Extensions own every rule and pattern; core knows no secret
// shapes. A content filter handler is synchronous by contract: a handler that
// throws or returns a Promise aborts the chain (never falls back to the raw
// value).

import { HOOKS, type HookSystem } from "./hooks.ts";

export type ContentChannel =
  | "model.request"
  | "tool.result"
  | "session.log"
  | "ui.event"
  | "diagnostic"
  | "log";

export interface ContentFilterPayload {
  channel: ContentChannel;
  value: unknown;
  meta?: Record<string, unknown>;
}

export interface ContentFilterResult {
  value: unknown;
}

/**
 * Run the content:filter chain synchronously for one channel value.
 * Identity fast path when no handler is registered. A throwing handler, or a
 * handler returning a Promise, throws out of this helper (fail closed).
 */
export function applyContentFilter(
  hooks: HookSystem,
  channel: ContentChannel,
  value: unknown,
  meta?: Record<string, unknown>,
): unknown {
  if (!hooks || typeof hooks.handlerCount !== "function") return value;
  if (hooks.handlerCount(HOOKS.CONTENT_FILTER) === 0) return value;
  const payload: ContentFilterPayload = { channel, value, ...(meta ? { meta } : {}) };
  const result = hooks.runHookPipelineSync<ContentFilterResult | undefined, "content:filter">(
    HOOKS.CONTENT_FILTER,
    payload,
    { failOnError: true },
  );
  return result.data.value;
}
