import { estimateMessageTokens } from "./utils.ts";
import type { Message } from "@core/context/message.ts";
import type { Agent } from "@core/agent.ts";

/**
 * Context watermark: the provider's billed prompt size (promptTokens +
 * cachedTokens) of an ACCEPTED request is ground truth for what the local
 * chars/4 lens cannot see (system prompt, tool schemas, tokenizer density,
 * provider-side image billing). Anchored on every accepted response
 * (provider:response), it lives while the anchored context is still a
 * byte-prefix of the live one, and
 *
 *   watermark = billedTotal + image-aware local estimate of appends
 *
 * is the honest floor for what the NEXT request costs (a 400 carries no
 * bill, so an anchor always predates the bloat). Invalidity is VERIFIED
 * lazily on every read (no hooks to forget): length, object-identity
 * probes, and exact per-message anchored weights kill shrink/replace/
 * non-prefix mutations; fork/restart is clean via the WeakMap. Ceiling:
 * a weight-identical rewrite at an unprobed index survives -- the anchor
 * vouches for SIZE, which such a rewrite preserves. Dead anchors fall
 * back to the pure local estimate until the next accepted response
 * re-anchors.
 */
interface WatermarkAnchor {
  /** The accepted response's billed prompt: net promptTokens + cachedTokens. */
  billedTotal: number;
  /** context.getMessages().length at the moment that request was sent. */
  count: number;
  /** Local image-aware weight of every anchored message, index-aligned. */
  prefixWeights: number[];
  /** Object-identity samples spread across the anchored prefix. */
  probes: Array<{ index: number; ref: Message }>;
}

/** Probe sampling density: ~every 1/N-th anchored message + the last. */
const WATERMARK_PROBE_STEP = 8;

export class WatermarkTracker {
  private anchors = new WeakMap<object, WatermarkAnchor>();

  /**
   * Re-anchor on an accepted provider response. billedTotal is read from
   * THIS response's usage, not from getTokenUsage: the provider:response
   * seam runs before core records the usage, so the tracker still holds the
   * PREVIOUS call. The raw `prompt_tokens` already contains the cached
   * portion (TokenTracker stores net = raw - cached and consumers add
   * cachedTokens back), so raw prompt_tokens IS promptTokens + cachedTokens.
   * A response with no usage (some streaming backends) leaves any previous
   * anchor untouched: it still vouches for its prefix, and the tracker
   * learned nothing new either.
   */
  anchor(
    agent: Agent,
    response: { usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null } | null | undefined,
  ): void {
    const billedTotal = response?.usage?.prompt_tokens ?? 0;
    if (!(billedTotal > 0)) return;
    const context = agent.context.getMessages();
    const probes: Array<{ index: number; ref: Message }> = [];
    const step = Math.max(1, Math.floor(context.length / WATERMARK_PROBE_STEP));
    for (let index = 0; index < context.length; index += step) {
      probes.push({ index, ref: context[index]! });
    }
    if (context.length > 0 && (context.length - 1) % step !== 0) {
      // The LAST anchored message: any deletion inside the anchored range
      // shifts it, and a shift is exactly the non-prefix mutation the
      // watermark must not ride.
      probes.push({ index: context.length - 1, ref: context[context.length - 1]! });
    }
    this.anchors.set(agent, {
      billedTotal,
      count: context.length,
      prefixWeights: context.map((m) => estimateMessageTokens(m)),
      probes,
    });
  }

  /**
   * Live watermark for this agent, or null when no anchor is alive (read
   * AFTER the check: invalid anchors are deleted, so a failed verification
   * costs the probe pass once, never again). Every context-size number the
   * trigger and the rescue loop keep is max(localEstimate, this).
   */
  tokens(agent: Agent): number | null {
    const anchor = this.anchors.get(agent);
    if (!anchor) return null;
    const current = agent.context.getMessages();
    // Shrink (compaction, trim, drop, rewind, baton pop): a shorter context
    // cannot carry the billed number.
    if (current.length < anchor.count) {
      this.anchors.delete(agent);
      return null;
    }
    for (const probe of anchor.probes) {
      if (current[probe.index] !== probe.ref) {
        this.anchors.delete(agent);
        return null;
      }
    }
    let appendedWeight = 0;
    for (let i = 0; i < current.length; i++) {
      const weight = estimateMessageTokens(current[i]!);
      if (i < anchor.count) {
        // Replace (image downgrade, any byte rewrite): the anchored message
        // no longer weighs what the provider billed it for.
        if (weight !== anchor.prefixWeights[i]) {
          this.anchors.delete(agent);
          return null;
        }
      } else {
        appendedWeight += weight;
      }
    }
    return anchor.billedTotal + appendedWeight;
  }
}
