// Direct seam tests for the WatermarkTracker
// (src/extensions/compaction/watermark.ts): the anchor lifecycle -- anchor
// on billed acceptance, verification kills (shrink / identity / weight),
// appends ride the estimate, and the size-vouches ceiling. Hook-level
// behavior stays pinned in compaction-watermark.test.ts; these tests pin
// the tracker's own interface.

import { describe, it, expect } from "bun:test";
import { Message } from "@core/context/message.ts";
import { estimateMessageTokens } from "@extensions/compaction/utils.ts";
import { WatermarkTracker } from "@extensions/compaction/watermark.ts";
import type { Agent } from "@core/agent.ts";

function msg(content: string): Message {
  return new Message({ role: "user", content });
}

/** The tracker only reads agent.context.getMessages(); a stub is honest. */
function stubAgent(messages: Message[]): Agent {
  return { context: { getMessages: () => messages } } as unknown as Agent;
}

const accepted = (promptTokens: number) => ({ usage: { prompt_tokens: promptTokens } });

describe("WatermarkTracker.anchor", () => {
  it("a usage-less or zero-billed response anchors nothing", () => {
    const t = new WatermarkTracker();
    const agent = stubAgent([msg("hi")]);
    t.anchor(agent, null);
    t.anchor(agent, { usage: {} });
    t.anchor(agent, accepted(0));
    expect(t.tokens(agent)).toBeNull();
  });

  it("with no appends the watermark IS the billed size", () => {
    const t = new WatermarkTracker();
    const agent = stubAgent([msg("hi"), msg("there")]);
    t.anchor(agent, accepted(9000));
    expect(t.tokens(agent)).toBe(9000);
  });

  it("appends ride the image-aware local estimate", () => {
    const t = new WatermarkTracker();
    const messages = [msg("a".repeat(400))];
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));

    messages.push(msg("b".repeat(800)));
    expect(t.tokens(agent)).toBe(9000 + estimateMessageTokens(messages[1]!));
  });

  it("the latest accepted response replaces the anchor", () => {
    const t = new WatermarkTracker();
    const messages = [msg("hi")];
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));
    t.anchor(agent, accepted(3000));
    expect(t.tokens(agent)).toBe(3000);
  });
});

describe("WatermarkTracker invalidation", () => {
  it("a shrink kills the anchor -- once, then stays null", () => {
    const t = new WatermarkTracker();
    const messages = [msg("one"), msg("two"), msg("three")];
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));
    expect(t.tokens(agent)).toBe(9000);

    messages.pop(); // rewind / compaction / baton pop
    expect(t.tokens(agent)).toBeNull();
    // Dead anchors are deleted: re-growing cannot resurrect the billed number.
    messages.push(msg("four"));
    expect(t.tokens(agent)).toBeNull();
  });

  it("a weight-changing rewrite at an anchored index kills the anchor", () => {
    const t = new WatermarkTracker();
    const messages = [msg("small"), msg("x")];
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));

    messages[0] = msg("large".repeat(50)); // image downgrade, byte rewrite
    expect(t.tokens(agent)).toBeNull();
  });

  it("an object-identity swap at a PROBED index kills the anchor (same bytes)", () => {
    const t = new WatermarkTracker();
    const messages = Array.from({ length: 16 }, (_, i) => msg(`m${i}`));
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));

    messages[0] = msg("m0"); // identical content, different object
    expect(t.tokens(agent)).toBeNull();
  });

  it("ceiling: a weight-identical rewrite at an UNPROBED index survives", () => {
    const t = new WatermarkTracker();
    const messages = Array.from({ length: 16 }, (_, i) => msg(`m${i}`));
    const agent = stubAgent(messages);
    t.anchor(agent, accepted(9000));

    // Density: ~every 1/8-th message + the last -- index 3 is unprobed.
    messages[3] = msg("m3");
    expect(t.tokens(agent)).toBe(9000);
  });
});
