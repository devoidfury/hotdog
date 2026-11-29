/// <reference lib="dom" />
// The session-cost strip (header.tsx): renders ONLY while the module atom
// holds a server-attested costUsd. The frames below are the exact
// TOKEN_USAGE shapes the live channel and the log replay emit (replay
// rides the same router).

import { describe, it, expect, afterEach } from "bun:test";
import { createChat, sessionCostAtom, type ChatController } from "@extensions/webui/ui/chat/chat.ts";
import { setChat } from "@extensions/webui/ui/session.ts";
import { ChatHeader } from "@extensions/webui/ui/header.tsx";
import { mount, type DomNode } from "@utils/jsx";
import { FakeWebSocket, useFakeWebSocket } from "./index.ts";

useFakeWebSocket();

let chat: ChatController | null = null;
let stop: (() => void) | null = null;

function harness(): { ws: FakeWebSocket; host: Element } {
  const container = document.createElement("div");
  chat = createChat({ token: "tok", host: "test.host", getMessageListContainer: () => container });
  setChat(chat);
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  ws.fireOpen();
  chat.setSession("s1");
  const host = document.createElement("div");
  const m = mount(<ChatHeader copyFlash={false} onCopySessionId={() => {}} />, host as unknown as DomNode);
  stop?.();
  stop = sessionCostAtom.effect(() => m.render(<ChatHeader copyFlash={false} onCopySessionId={() => {}} />));
  return { ws, host };
}

const strip = (host: Element) => host.querySelector("#session-cost-strip");

const usage = (over: Record<string, unknown> = {}) => ({
  type: "tokenUsage",
  sessionId: "s1",
  sessionPromptTokens: 1000,
  sessionCachedTokens: 10,
  sessionCompletionTokens: 500,
  sessionTotalTokens: 1510,
  promptTokens: 100,
  cachedTokens: 10,
  completionTokens: 50,
  totalTokens: 160,
  ...over,
});

afterEach(() => {
  stop?.();
  stop = null;
  sessionCostAtom(null);
  chat?.disconnect();
  chat = null;
  setChat(null);
});

describe("#session-cost-strip", () => {
  it("dark without a costUsd on the frame; lit when the daemon attests one", () => {
    const { ws, host } = harness();
    ws.fireMessage(usage());
    expect(strip(host)).toBeNull();
    ws.fireMessage(usage({ costUsd: "$0.03" }));
    expect(strip(host)!.textContent).toBe("session cost: $0.03");
  });

  it("the newest frame is the running truth; a later UNPRICED frame goes dark", () => {
    const { ws, host } = harness();
    ws.fireMessage(usage({ costUsd: "$0.03" }));
    ws.fireMessage(usage({ costUsd: "$1.20" }));
    expect(strip(host)!.textContent).toBe("session cost: $1.20");
    // /model to an unmapped model: the next frame rides no costUsd.
    ws.fireMessage(usage());
    expect(strip(host)).toBeNull();
  });

  it("an empty-string costUsd renders nothing (garbage never lights the strip)", () => {
    const { ws, host } = harness();
    ws.fireMessage(usage({ costUsd: "" }));
    expect(strip(host)).toBeNull();
  });

  it("another session's frame never touches the strip", () => {
    const { ws, host } = harness();
    ws.fireMessage(usage({ sessionId: "s2", costUsd: "$9.99" }));
    expect(strip(host)).toBeNull();
    expect(sessionCostAtom()).toBeNull();
  });

  it("switching sessions kills the stale line; the new session's replay burst restores it", () => {
    const { ws, host } = harness();
    ws.fireMessage(usage({ costUsd: "$0.03" }));
    expect(strip(host)).not.toBeNull();
    chat!.switchSession("s2");
    expect(strip(host)).toBeNull();
    // The browsed session's replayed frames re-attest the cost.
    ws.fireMessage(usage({ sessionId: "s2", costUsd: "$2.50" }));
    expect(strip(host)!.textContent).toBe("session cost: $2.50");
  });
});
