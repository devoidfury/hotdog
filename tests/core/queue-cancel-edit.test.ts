// Queue cancel/edit: the owner-facing capability over the EXISTING bus queue.
// Pins item identity, that cancel removes exactly one item, that edit replaces
// in place (position kept), and the honest refusal when an item already left
// the queue (dequeued into a turn, handed to the agent, or delivered).

import { describe, it, expect } from "bun:test";
import { MessageBus } from "@core/session/message-bus.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { MockLLMClient, buildStreamResponse } from "../helpers.ts";
import { createFixture } from "../mocks/fixtures.ts";

function createMockSessionManager(getAgent?: () => unknown) {
  return { getAgent: getAgent ?? (() => null) } as any;
}

function createMockSink(): { emit: (event: unknown) => void; _emitted: unknown[] } {
  const emitted: unknown[] = [];
  return { emit: (event) => emitted.push(event), _emitted: emitted };
}

function queueEvents(sink: { _emitted: unknown[] }): Array<Record<string, unknown>> {
  return sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE) as Array<
    Record<string, unknown>
  >;
}

/** A mock agent whose steer() parks items the way the real Agent does, with
 *  the addressed remove/edit seams the real Agent grew. */
function steerCapture() {
  const parked: Array<{ content: unknown; id?: string; settle: () => void }> = [];
  const agent: Record<string, unknown> = {
    cancel: () => {},
    resetCancel: () => {},
    run: async () => {},
    executeCommand: async () => null,
    getCommandRegistry: () => ({ match: () => null, get: () => null }),
    steer: (content: unknown, onDelivered?: () => void, opts?: { id?: string }) => {
      parked.push({ content, id: opts?.id, settle: () => onDelivered?.() });
    },
    removeSteering: (id: string) => {
      const i = parked.findIndex((p) => p.id === id);
      if (i < 0) return false;
      parked.splice(i, 1);
      return true;
    },
    editSteering: (id: string, content: unknown) => {
      const item = parked.find((p) => p.id === id);
      if (!item) return false;
      item.content = content;
      return true;
    },
  };
  return { agent, parked };
}

describe("MessageBus queue identity", () => {
  it("assigns each queued turn a unique id and exposes it in the view", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("first");
    bus.enqueue("second");
    expect(bus.queueView()).toEqual([
      { id: "q1", mode: "turn", text: "first" },
      { id: "q2", mode: "turn", text: "second" },
    ]);
  });

  it("excludes continuation turns from the view (no message to address)", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("real");
    bus.enqueue("", { continuation: true });
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "turn", text: "real" }]);
    expect(bus.queue.length).toBe(2);
  });
});

describe("MessageBus.cancelQueued()", () => {
  it("removes exactly the addressed item, keeping the others in order", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("one");
    bus.enqueue("two");
    bus.enqueue("three");
    expect(bus.cancelQueued("q2")).toBe(true);
    expect(bus.queue).toEqual(["one", "three"]);
    expect(bus.queueView().map((i) => i.id)).toEqual(["q1", "q3"]);
  });

  it("a harness-sourced untagged item stays visible and cancellable (the webui attachment shape)", () => {
    // handlers-send.ts enqueues webui sends WITH FILE ATTACHMENTS as
    // { source: "harness", images } with NO system tag -- the owner's own
    // message. The exclusion keys on the tag, never on source: if a view
    // predicate is ever re-keyed on source==="harness", this test fails and
    // the owner's attachment sends do not silently vanish from the box with
    // the suite green.
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink });
    const images = [{ data: "abc", mimeType: "image/png" }] as never;
    bus.enqueue([{ type: "untrusted", text: "look at this" }], { source: "harness", images });
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "turn", text: "look at this" }]);
    // The emitted frame carries it too: the box ingests frames, not the view.
    const frames = queueEvents(sink);
    expect(frames.at(-1)!.items).toEqual([{ id: "q1", mode: "turn", text: "look at this" }]);
    expect(bus.cancelQueued("q1")).toBe(true);
    expect(bus.queueView()).toEqual([]);
  });

  it("refuses an id that addresses nothing queued", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("one");
    expect(bus.cancelQueued("q9")).toBe(false);
    expect(bus.cancelQueued("q1")).toBe(true);
    // A second cancel of the same id is the same honest refusal.
    expect(bus.cancelQueued("q1")).toBe(false);
    expect(bus.queue).toEqual([]);
  });

  it("refuses an item already dequeued into a running turn", async () => {
    let releaseRun: (() => void) | null = null;
    const gate = new Promise<void>((r) => { releaseRun = r; });
    const agent = {
      cancel: () => {},
      resetCancel: () => {},
      run: async () => { await gate; },
      executeCommand: async () => null,
      getCommandRegistry: () => ({ match: () => null, get: () => null }),
    };
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    const loop = bus.run();
    bus.enqueue("running");
    bus.enqueue("waiting");
    // Let the loop dequeue "running" and park inside its run.
    await new Promise((r) => setTimeout(r, 5));
    expect(bus.queueView().map((i) => i.id)).toEqual(["q2"]);
    expect(bus.cancelQueued("q1")).toBe(false);
    expect(bus.cancelQueued("q2")).toBe(true);
    releaseRun!();
    bus.cancel();
    await loop;
  });
});

describe("MessageBus.editQueued()", () => {
  it("replaces the item's content in place, position kept", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("one");
    bus.enqueue("two");
    bus.enqueue("three");
    expect(bus.editQueued("q2", "TWO (edited)")).toBe(true);
    expect(bus.queue).toEqual(["one", "TWO (edited)", "three"]);
    expect(bus.queueView()).toEqual([
      { id: "q1", mode: "turn", text: "one" },
      { id: "q2", mode: "turn", text: "TWO (edited)" },
      { id: "q3", mode: "turn", text: "three" },
    ]);
  });

  it("keeps the item's images and provenance (the edit replaces the text)", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    const images = [{ data: "abc", mimeType: "image/png" }] as never;
    bus.enqueue([{ type: "untrusted", text: "look at this" }], { source: "harness", images });
    expect(bus.editQueued("q1", "actually, ignore it")).toBe(true);
    const item = bus.queueItems[0]!;
    expect(item.content).toBe("actually, ignore it");
    expect(item.source).toBe("harness");
    expect(item.images).toBe(images);
  });

  it("refuses an id that addresses nothing queued", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("one");
    expect(bus.editQueued("q9", "nope")).toBe(false);
    expect(bus.queue).toEqual(["one"]);
  });
});

describe("MessageBus queue ops on pending steers", () => {
  it("shows pending steers in the view with mode steer", async () => {
    const { agent } = steerCapture();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("mid-run thought", { steering: true });
    await bus.steeringPending;
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "steer", text: "mid-run thought" }]);
  });

  it("cancel during the INPUT pipeline suppresses delivery and settles the chip", async () => {
    const { agent, parked } = steerCapture();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    (agent.hooks as unknown) = {
      runHookPipeline: async () => { await gate; return {}; },
    };
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("too slow", { steering: true });
    // Let the chain task start: the item's pipeline is genuinely in flight
    // (a same-tick cancel would hit the pre-pipeline checkpoint instead).
    await new Promise((r) => setTimeout(r, 0));
    // The chain is inside the pipeline; the item still reads as queued.
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "steer", text: "too slow" }]);
    expect(bus.cancelQueued("q1")).toBe(true);
    expect(bus.queueView()).toEqual([]);
    release!();
    await bus.steeringPending;
    // The handoff checkpoint honored the cancel: the model never sees it.
    expect(parked).toEqual([]);
    const events = queueEvents(sink);
    expect((events[events.length - 1] as { pending: number }).pending).toBe(0);
  });

  it("cancel of a steer already in the agent's queue removes it THERE too", async () => {
    const { agent, parked } = steerCapture();
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("first", { steering: true });
    bus.enqueue("second", { steering: true });
    await bus.steeringPending;
    expect(parked.map((p) => p.id)).toEqual(["q1", "q2"]);
    // Cancelling the FIRST must not take the second with it.
    expect(bus.cancelQueued("q1")).toBe(true);
    expect(parked.map((p) => p.id)).toEqual(["q2"]);
    expect(bus.queueView()).toEqual([{ id: "q2", mode: "steer", text: "second" }]);
  });

  it("edit of a steer in the agent's queue replaces its content in place", async () => {
    const { agent, parked } = steerCapture();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("first", { steering: true });
    bus.enqueue("second", { steering: true });
    await bus.steeringPending;
    expect(bus.editQueued("q1", "first (edited)")).toBe(true);
    expect(parked.map((p) => p.content)).toEqual(["first (edited)", "second"]);
    expect(bus.queueView().map((i) => i.text)).toEqual(["first (edited)", "second"]);
  });

  it("edit before the pipeline runs: the edited text rides the pipeline", async () => {
    const seen: string[] = [];
    const { agent, parked } = steerCapture();
    (agent.hooks as unknown) = {
      runHookPipeline: async (_hook: string, data: unknown) => {
        const d = data as { text?: string };
        seen.push(d.text ?? "");
        return {};
      },
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    // A slow first steer occupies the chain; the second entry waits BEFORE
    // its pipeline starts, which is the window the edit lands in.
    let releaseFirst: (() => void) | null = null;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let firstSeen = false;
    (agent.hooks as { runHookPipeline: (h: string, d: unknown) => Promise<unknown> }).runHookPipeline =
      async (_hook: string, data: unknown) => {
        const d = data as { text?: string };
        if (!firstSeen) { firstSeen = true; await firstGate; }
        seen.push(d.text ?? "");
        return {};
      };
    bus.enqueue("slow first", { steering: true });
    bus.enqueue("draft second", { steering: true });
    expect(bus.editQueued("q2", "edited second")).toBe(true);
    releaseFirst!();
    await bus.steeringPending;
    expect(seen).toEqual(["slow first", "edited second"]);
    expect(parked.map((p) => p.content)).toEqual(["slow first", "edited second"]);
  });

  it("edit during the pipeline: the edited text overrides the transform verbatim", async () => {
    const { agent, parked } = steerCapture();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    (agent.hooks as unknown) = {
      runHookPipeline: async (_hook: string, data: unknown) => {
        await gate;
        const d = data as { action?: string; content?: string; text?: string };
        d.action = "transform";
        d.content = `[wrapped] ${d.text}`;
        return {};
      },
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("original", { steering: true });
    // Let the chain task start so the pipeline is genuinely in flight (an
    // edit in the SAME tick would land pre-pipeline and ride the transform).
    await new Promise((r) => setTimeout(r, 0));
    // The pipeline is in flight on "original"; the edit lands mid-await.
    expect(bus.editQueued("q1", "replacement")).toBe(true);
    release!();
    await bus.steeringPending;
    // The transform's output is stale; the user's replacement wins as-is.
    expect(parked.map((p) => p.content)).toEqual(["replacement"]);
  });

  it("a steer handed back as a turn mints a NEW id: the old one refuses", async () => {
    const { agent, parked } = steerCapture();
    agent.takeUndeliveredSteering = () => parked.splice(0);
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("steer me", { steering: true });
    await bus.steeringPending;
    const steerId = bus.queueView()[0]!.id;
    // The run-end handoff: the parked item rides back as a piped turn, and
    // its settle fires at the handoff (what _processMessage does).
    for (const item of (agent.takeUndeliveredSteering as () => unknown[])()) {
      const p = item as { content: string; settle: () => void };
      bus.enqueue(p.content, { piped: true });
      p.settle();
    }
    expect(bus.queueView()).toEqual([{ id: "q2", mode: "turn", text: "steer me" }]);
    expect(bus.cancelQueued(steerId)).toBe(false);
    expect(bus.cancelQueued("q2")).toBe(true);
    expect(bus.queue).toEqual([]);
    // The settle at the handoff cleared the chip view too.
    const events = queueEvents(sink);
    expect((events[events.length - 1] as { items: unknown[] }).items).toEqual([]);
  });

  it("interrupt clears the queue and re-attests the view", () => {
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink });
    bus.enqueue("doomed");
    bus.interrupt();
    expect(bus.queueView()).toEqual([]);
    const events = queueEvents(sink);
    expect((events[events.length - 1] as { items: unknown[] }).items).toEqual([]);
  });
});

describe("Agent steering remove/edit (real Agent)", () => {
  function agentFixture() {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: "Done.", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      ],
    });
    return createFixture({ mockLLM });
  }

  it("removeSteering takes exactly the addressed item; unknown ids refuse", () => {
    const { agent } = agentFixture();
    agent.steer("one", undefined, { id: "a" });
    agent.steer("two", undefined, { id: "b" });
    expect(agent.removeSteering("nope")).toBe(false);
    expect(agent.removeSteering("a")).toBe(true);
    expect(agent.steeringQueue.map((i) => i.content)).toEqual(["two"]);
    expect(agent.removeSteering("a")).toBe(false);
  });

  it("editSteering replaces the item's content in place, position kept", () => {
    const { agent } = agentFixture();
    agent.steer("one", undefined, { id: "a" });
    agent.steer("two", undefined, { id: "b" });
    expect(agent.editSteering("b", "TWO")).toBe(true);
    expect(agent.steeringQueue.map((i) => i.content)).toEqual(["one", "TWO"]);
    expect(agent.editSteering("zz", "x")).toBe(false);
  });

  it("a cancelled steer never reaches the context; an edited one does, with the new text", async () => {
    const { agent } = agentFixture();
    agent.steer("do not send", undefined, { id: "a" });
    agent.steer("draft", undefined, { id: "b" });
    expect(agent.removeSteering("a")).toBe(true);
    expect(agent.editSteering("b", "final wording")).toBe(true);
    await agent.run("go");
    const userTexts = agent.context.log
      .getAll()
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    expect(userTexts).toContain("go");
    expect(userTexts).toContain("final wording");
    expect(userTexts).not.toContain("do not send");
    expect(userTexts).not.toContain("draft");
  });
});