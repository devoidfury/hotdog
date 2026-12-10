// Wire-shape tests for the live assistant-text correction frame (the
// notes-store expansion lever's post-stream text rewrite). The frame replaces the
// open streaming row's body wholesale: { type, sessionId, content } is the
// whole payload -- no meta, no delta, and (by design) no persistence: the
// log keeps the RAW marker (log retention), so replay never sends this
// frame.

import { describe, it, expect } from "bun:test";
import { toS2CMessage } from "@extensions/websocket/wire-messages.ts";
import { S2C } from "@extensions/websocket/protocol.ts";
import { OUTPUT_EVENT, type AssistantTextReplacedEvent } from "@core/context/output.ts";

function event(content: string): AssistantTextReplacedEvent {
  return { type: OUTPUT_EVENT.ASSISTANT_TEXT_REPLACED, content };
}

describe("S2C.assistantTextReplaced", () => {
  it("pins the wire name", () => {
    expect(S2C.ASSISTANT_TEXT_REPLACED).toBe("assistantTextReplaced");
  });

  it("maps the event onto the frame: whole corrected body, no meta fields", () => {
    const msg = toS2CMessage(event("Say hello there now."), "s1");
    expect(msg).toEqual({
      type: "assistantTextReplaced",
      sessionId: "s1",
      content: "Say hello there now.",
    });
  });

  it("carries an empty correction verbatim (the whole body replaced)", () => {
    // A correction to "" is a real (if degenerate) replacement, not a
    // dropped frame: the wire shape stays { type, sessionId, content }.
    const msg = toS2CMessage(event(""), "s1");
    expect(msg).toEqual({ type: "assistantTextReplaced", sessionId: "s1", content: "" });
  });
});