// Tests for MessageBus — event-driven dispatch loop, cancellation, interruption.

import { describe, it, expect } from "bun:test";
import { MessageBus } from "@core/session/message-bus.ts";
import { ACTIONS } from "@core/commands.ts";
import { CORE_COMMAND_HANDLERS } from "@core/command-handlers.ts";
import { createCommandRegistry } from "@core/extensions/registries.ts";
import { HOOKS } from "@core/hooks.ts";
import { OUTPUT_EVENT } from "@core/context/output.ts";
import { LlmError } from "@core/error.ts";
import { Message } from "@core/context/message.ts";
import { INTERRUPTED_TOOL_RESULT } from "@core/context/repair.ts";
import { MockLLMClient, buildStreamResponse } from "../helpers.ts";
import { createFixture } from "../mocks/fixtures.ts";
import { MockTool } from "../mocks/tools.ts";

// ── Shared mock factories ────────────────────────────────────────────────

function createMockSessionManager(getAgent?: () => unknown) {
  return { getAgent: getAgent ?? (() => null) } as any;
}

function createMockSink(): { emit: (event: unknown) => void; _emitted: unknown[] } {
  const emitted: unknown[] = [];
  return {
    emit: (event) => emitted.push(event),
    _emitted: emitted,
  };
}

function createMockAgent(overrides: {
  cancel?: () => void;
  resetCancel?: () => void;
  run?: (
    content?: string | Array<Record<string, unknown>>,
    images?: unknown,
    opts?: { source?: string },
  ) => Promise<void>;
  executeCommand?: (cmd: string) => Promise<{ content?: string; error?: string } | null>;
  getCommandRegistry?: () => unknown;
  hooks?: { runHookPipeline: (hook: string, data: unknown, opts: unknown) => Promise<unknown> };
  getMessages?: () => Message[];
  replaceContext?: (messages: Message[]) => void;
} = {}): Record<string, unknown> {
  return {
    cancel: overrides.cancel ?? (() => {}),
    resetCancel: overrides.resetCancel ?? (() => {}),
    run: overrides.run ?? (async () => {}),
    executeCommand: overrides.executeCommand ?? (async () => null),
    getCommandRegistry: overrides.getCommandRegistry ?? (() => ({ match: () => null, get: () => null })),
    hooks: overrides.hooks,
    getMessages: overrides.getMessages,
    replaceContext: overrides.replaceContext,
  };
}

describe("MessageBus constructor", () => {
  it("creates with no pending messages", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.isIdle()).toBe(true);
    expect(bus.isCancelled).toBe(false);
  });
});

describe("MessageBus.enqueue()", () => {
  it("adds message to queue", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("hello");
    expect(bus.isIdle()).toBe(false);
  });

  it("adds multiple messages to queue", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("msg1");
    bus.enqueue("msg2");
    expect(bus.isIdle()).toBe(false);
  });
});

describe("MessageBus.enqueue() with content parts", () => {
  it("stores parts items verbatim; the queue getter flattens to text", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue([
      { type: "text", text: "[Task t1 completed]\n" },
      { type: "untrusted", text: "raw result" },
    ], { source: "harness" });
    expect(bus.isIdle()).toBe(false);
    // Flattened text form (parts joined with newlines), never the structure.
    expect(bus.queue).toEqual(["[Task t1 completed]\n\nraw result"]);
  });
});

describe("MessageBus steering (enqueue with steering: true)", () => {
  it("queues like a normal message when no run is in progress", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("idle steer", { steering: true });
    expect(bus.queue).toEqual(["idle steer"]);
  });

  it("injects into the agent's steering queue mid-run, bypassing the bus queue", async () => {
    const steered: string[] = [];
    const agent = { ...createMockAgent(), steer: (c: string) => steered.push(c) };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("mid-run", { steering: true });
    await bus.steeringPending;
    expect(steered).toEqual(["mid-run"]);
    expect(bus.queue).toEqual([]);
  });

  it("falls back to the queue when the agent cannot be steered", () => {
    const agent = createMockAgent();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("nope", { steering: true });
    expect(bus.queue).toEqual(["nope"]);
  });

  it("holds the QUEUE_UPDATE chip pending until the agent injects steering into context)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // The mock parks the onDelivered callback like the real Agent does:
    // steer() acceptance is a queue push; delivery is the drain into context.
    const accepted: Array<{ content: string; settle: () => void }> = [];
    const agent = {
      ...createMockAgent({
        hooks: { runHookPipeline: async () => { await gate; return {}; } },
      }),
      steer: (c: string, onDelivered?: () => void) =>
        accepted.push({ content: c, settle: () => onDelivered?.() }),
    };
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("make it purple", { steering: true });
    bus.enqueue("and shorter", { steering: true });

    const updates = () =>
      sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE);
    // Both accepted, first pending previewed for the chip; the view carries
    // every pending steer, addressable by its bus id.
    expect(updates()).toContainEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 1,
      preview: "make it purple",
      items: [{ id: "q1", mode: "steer", text: "make it purple" }],
    });
    expect(updates()).toContainEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 2,
      preview: "make it purple",
      items: [
        { id: "q1", mode: "steer", text: "make it purple" },
        { id: "q2", mode: "steer", text: "and shorter" },
      ],
    });

    release();
    await bus.steeringPending;
    expect(accepted.map((a) => a.content)).toEqual(["make it purple", "and shorter"]);
    // The chain has drained but nothing reached the model yet: acceptance is
    // NOT delivery. The chip must stay up for the whole acceptance->injection
    // gap (an LLM call or tool run in progress), the window it exists for.
    expect(updates()[updates().length - 1]).toEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 2,
      preview: "make it purple",
      items: [
        { id: "q1", mode: "steer", text: "make it purple" },
        { id: "q2", mode: "steer", text: "and shorter" },
      ],
    });

    // #prepareIteration drains FIFO: each context append settles its entry.
    accepted[0]?.settle();
    expect(updates()[updates().length - 1]).toEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 1,
      preview: "and shorter",
      items: [{ id: "q2", mode: "steer", text: "and shorter" }],
    });
    accepted[1]?.settle();
    expect(updates()[updates().length - 1]).toEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 0,
      preview: "",
      items: [],
    });
  });

  // The worker steer path (TaskManager.sendFollowUp) settles its own items and
  // emits its own frames; a worker has no bus to do it. A manager session's
  // steers must never pick up a second emitter: one queue change, one frame.
  it("emits exactly one frame per queue change (no second settle emitter)", async () => {
    const accepted: Array<{ settle: () => void }> = [];
    const agent = {
      ...createMockAgent(),
      steer: (_c: string, onDelivered?: () => void) =>
        accepted.push({ settle: () => onDelivered?.() }),
    };
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("do this too", { steering: true });
    await bus.steeringPending;
    accepted[0]?.settle();
    expect(
      sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE),
    ).toEqual([
      {
        type: OUTPUT_EVENT.QUEUE_UPDATE,
        pending: 1,
        preview: "do this too",
        items: [{ id: "q1", mode: "steer", text: "do this too" }],
      },
      { type: OUTPUT_EVENT.QUEUE_UPDATE, pending: 0, preview: "", items: [] },
    ]);
  });

  it("emits a queue-view update when a steering submit falls back to the normal queue", () => {
    // The event's contract grew from "steer chip changed" to "the visible
    // queue changed": pending/preview keep their steer-only meaning (0/""
    // here), but the queued turn itself must be in the view -- the box's
    // reason to exist.
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink });
    bus.enqueue("idle steer", { steering: true }); // idle: plain queue, no chip
    expect(
      sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE),
    ).toEqual([
      {
        type: OUTPUT_EVENT.QUEUE_UPDATE,
        pending: 0,
        preview: "",
        items: [{ id: "q1", mode: "turn", text: "idle steer" }],
      },
    ]);
  });

  it("runs steering through the INPUT pipeline, like any other input", async () => {
    const steered: unknown[] = [];
    const seenHooks: string[] = [];
    const agent = {
      ...createMockAgent({
        hooks: {
          runHookPipeline: async (hook: string, data: unknown) => {
            seenHooks.push(hook);
            const d = data as { action?: string; content?: string; text?: string };
            d.action = "transform";
            d.content = `[wrapped] ${d.text}`;
            return {};
          },
        },
      }),
      steer: (c: unknown) => steered.push(c),
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("go", { steering: true });
    await bus.steeringPending;
    expect(seenHooks).toEqual([HOOKS.INPUT]);
    expect(steered).toEqual(["[wrapped] go"]);
  });

  it("drops steering that the INPUT pipeline handles", async () => {
    const steered: unknown[] = [];
    const agent = {
      ...createMockAgent({ hooks: { runHookPipeline: async () => ({ stopped: true }) } }),
      steer: (c: unknown) => steered.push(c),
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("mine", { steering: true });
    await bus.steeringPending;
    expect(steered).toEqual([]);
    expect(bus.queue).toEqual([]);
  });

  it("preserves steering submission order across slow pipelines", async () => {
    const steered: string[] = [];
    const agent = {
      ...createMockAgent({
        hooks: {
          runHookPipeline: async (_hook: string, data: unknown) => {
            const d = data as { text?: string };
            if (d.text === "slow") await new Promise((r) => setTimeout(r, 10));
            return {};
          },
        },
      }),
      steer: (c: string) => steered.push(c),
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("slow", { steering: true });
    bus.enqueue("fast", { steering: true });
    await bus.steeringPending;
    expect(steered).toEqual(["slow", "fast"]);
  });

  it("hands a missed steering injection back as a queued turn instead of parking it", async () => {
    // The reported bug: steering arrives during the FINAL response's streaming
    // -- after the run's last #prepareIteration drain. Nothing injects it; the
    // run completes with the item stuck in the agent's steering seam, invisible
    // until some future submission starts a run that drains it. The bus must
    // take the leftovers at run end and turn them into a real turn, without
    // re-running the INPUT pipeline (a second transform pass would double-apply).
    const runs: Array<{ content: unknown; opts?: { source?: string } }> = [];
    const parked: Array<{ content: unknown; source?: string; onDelivered?: () => void }> = [];
    const inputTexts: string[] = [];
    let bus: MessageBus;

    const agent = {
      ...createMockAgent({
        run: async (content, _images, opts) => {
          runs.push({ content, opts });
          if (runs.length === 1) {
            // Mid-run steering submit, after this iteration's drain. The fake
            // -- unlike the real Agent -- never drains it: #handleLlmResponse
            // returned final text, so there is no next #prepareIteration.
            bus.enqueue("turn the page", { steering: true });
            await bus.steeringPending;
          }
        },
      }),
      hooks: {
        runHookPipeline: async (_hook: string, data: unknown) => {
          const d = data as { text?: string; action?: string; content?: string };
          inputTexts.push(d.text ?? "");
          d.action = "transform";
          d.content = `[w] ${d.text}`;
          return {};
        },
      },
      steer: (content: unknown, onDelivered?: () => void) =>
        parked.push({ content, onDelivered }),
      takeUndeliveredSteering: () => parked.splice(0),
    };
    const sink = createMockSink();
    bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });

    const loop = bus.run();
    bus.enqueue("first message");
    // Turn 1 (run + handoff) then turn 2 (the parked steer).
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs.map((r) => r.content)).toEqual(["[w] first message", "[w] turn the page"]);
    // The pipeline saw each submission exactly once: the handoff turn is piped.
    expect(inputTexts).toEqual(["first message", "turn the page"]);
    // The chip settled at the handoff instead of hanging at pending: 1.
    const updates = () =>
      sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE);
    expect(updates()[updates().length - 1]).toEqual({
      type: OUTPUT_EVENT.QUEUE_UPDATE,
      pending: 0,
      preview: "",
      // The handoff turn dequeued by the time the check runs: the view is
      // empty again (items rides every event now; see QueueUpdateEvent).
      items: [],
    });

    bus.cancel();
    await loop;
    expect(bus.queue).toEqual([]);
  });

  it("handoff preserves the parked item's harness provenance", async () => {
    // A mid-run /skill body parked past the last drain rides back as a
    // harness-sourced turn, not a user message.
    const runs: Array<{ content: unknown; opts?: { source?: string } }> = [];
    const parked: Array<{ content: unknown; source?: string; onDelivered?: () => void }> = [];
    let bus: MessageBus;
    const agent = {
      ...createMockAgent({
        run: async (content, _images, opts) => {
          runs.push({ content, opts });
          if (runs.length === 1) {
            // Park a harness-sourced item the way a mid-run /skill would.
            parked.push({ content: "SKILL BODY", source: "harness" });
          }
        },
      }),
      steer: (content: unknown, _onDelivered?: () => void, opts?: { source?: string }) =>
        parked.push({ content, source: opts?.source }),
      takeUndeliveredSteering: () => parked.splice(0),
    };
    bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });

    const loop = bus.run();
    bus.enqueue("go");
    await new Promise((resolve) => setTimeout(resolve, 20));
    bus.cancel();
    await loop;

    expect(runs.length).toBe(2);
    expect(runs[1]!.content).toBe("SKILL BODY");
    expect(runs[1]!.opts).toEqual({ source: "harness" });
  });
});

describe("MessageBus system notices (harness steering + queue visibility)", () => {
  // The owner's reports: completions queued instead of steered (they waited
  // for a stop), surfaced in the user's editable/cancellable box, and the
  // subagent completion notices were the owner's own messages. The `system`
  // tag is the internal answer; source==="harness" is NOT the discriminator
  // (webui file uploads carry it too).

  function steerRecorder() {
    const parked: Array<{ content: unknown; source?: string; system?: boolean; id?: string; settle: () => void }> = [];
    const agent = {
      ...createMockAgent(),
      steer: (content: unknown, onDelivered?: () => void, opts?: { source?: string; system?: boolean; id?: string }) => {
        parked.push({ content, source: opts?.source, system: opts?.system, id: opts?.id, settle: () => onDelivered?.() });
      },
      // Mirror the real Agent's addressed seams (steerCapture idiom): the
      // bus's cancel path reaches these through removeSteering.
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

  function queueUpdates(sink: { _emitted: unknown[] }): Array<Record<string, unknown>> {
    return sink._emitted.filter((e) => (e as { type: number }).type === OUTPUT_EVENT.QUEUE_UPDATE) as Array<
      Record<string, unknown>
    >;
  }

  it("a busy manager's completion is steered, never queued", async () => {
    const { agent, parked } = steerRecorder();
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", steering: true, system: true });
    await bus.steeringPending;

    // Delivered through the steering seam: no queue item, no wait for the
    // run to end end-to-end.
    expect(bus.queue).toEqual([]);
    expect(bus.queueView()).toEqual([]);
    expect(parked).toHaveLength(1);
    expect(parked[0]!.content).toBe("## Task t1 completed\nresult");
    // Provenance AND the tag ride the steer seam (a dropped source would
    // append the trusted framing as user input downstream).
    expect(parked[0]!.source).toBe("harness");
    expect(parked[0]!.system).toBe(true);
    expect(parked[0]!.id).toBe("q1");
    // The chip never showed it: pending/preview stay steer-only AND
    // system-free (the CLI queue chip feeds off these).
    for (const u of queueUpdates(sink)) {
      expect(u.pending).toBe(0);
      expect(u.preview).toBe("");
      expect(u.items).toEqual([]);
    }
  });

  it("an idle manager still gets the notice as a wake turn (no idle regression)", async () => {
    const runs: Array<{ content: unknown; opts?: { source?: string } }> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const agent = createMockAgent({
      run: async (content, _images, opts) => {
        runs.push({ content, opts: opts as { source?: string } | undefined });
        await gate;
      },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    const loop = bus.run();
    // Idle at submission: the steering shortcut needs a RUNNING loop, so the
    // notice takes the plain-queue path -- and the wake must still fire.
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", steering: true, system: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.content).toBe("## Task t1 completed\nresult");
    expect(runs[0]!.opts).toEqual({ source: "harness" });
    expect(bus.queue).toEqual([]); // dequeued into the run
    release();
    bus.cancel();
    await loop;
  });

  it("the queue view shows only the user's item when a notice sits beside it", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("my follow-up");
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", system: true });
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "turn", text: "my follow-up" }]);
    // The tagged item is still IN the queue (its turn will run); it is only
    // invisible and unaddressable.
    expect(bus.queue).toHaveLength(2);
  });

  it("pending steers keep a system notice out of the chip's pending/preview", async () => {
    const { agent, parked } = steerRecorder();
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    bus.isRunning = true;
    bus.enqueue("my mid-run thought", { steering: true });
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", steering: true, system: true });
    await bus.steeringPending;

    const last = queueUpdates(sink)[queueUpdates(sink).length - 1] as {
      pending: number;
      preview: string;
      items: unknown[];
    };
    expect(last.pending).toBe(1);
    expect(last.preview).toBe("my mid-run thought");
    expect(last.items).toEqual([{ id: "q1", mode: "steer", text: "my mid-run thought" }]);
    expect(bus.queueView()).toEqual([{ id: "q1", mode: "steer", text: "my mid-run thought" }]);
    expect(parked).toHaveLength(2); // both still parked; only the view excludes
  });

  it("cancelQueued and editQueued refuse a system turn id, queue untouched", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("my follow-up");
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", system: true });
    const sysId = bus.queueItems[1]!.id!;
    expect(bus.cancelQueued(sysId)).toBe(false);
    expect(bus.editQueued(sysId, "hijacked")).toBe(false);
    expect(bus.queue).toEqual(["my follow-up", "## Task t1 completed\nresult"]);
    // The user's own item stays fully addressable.
    expect(bus.cancelQueued("q1")).toBe(true);
    expect(bus.queue).toEqual(["## Task t1 completed\nresult"]);
  });

  it("cancelQueued and editQueued refuse a system steer id too", async () => {
    const { agent, parked } = steerRecorder();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue("my mid-run thought", { steering: true });
    bus.enqueue("## Task t1 completed\nresult", { source: "harness", steering: true, system: true });
    await bus.steeringPending;
    expect(bus.cancelQueued("q2")).toBe(false);
    expect(bus.editQueued("q2", "hijacked")).toBe(false);
    // Both steers still parked in the agent; the user's still cancels.
    expect(parked).toHaveLength(2);
    expect(bus.cancelQueued("q1")).toBe(true);
    expect(parked).toHaveLength(1);
  });

  it("the run-end handoff carries the tag into the piped re-enqueue (back door)", async () => {
    // The race: the steer is in flight when the run ends; the agent hands the
    // item back via takeUndeliveredSteering and the bus re-enqueues it as a
    // piped turn. A dropped tag would put the notice back in the user's box
    // as a cancellable turn row (fresh id, edit button and all).
    const handedBack = [{ content: "## Task t1 completed\nresult", source: "harness", system: true }];
    const agent = {
      ...createMockAgent(),
      takeUndeliveredSteering: () => handedBack.splice(0),
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    // One full turn through the real _processMessage: its tail runs the
    // handoff, re-queueing whatever the agent never drained.
    await bus._processMessage({ content: "turn one" });

    expect(bus.queueItems).toHaveLength(1);
    expect(bus.queueItems[0]!.system).toBe(true);
    expect(bus.queueItems[0]!.piped).toBe(true);
    expect(bus.queueItems[0]!.source).toBe("harness");
    // The re-queued notice keeps the ruling: invisible, unaddressable.
    expect(bus.queueView()).toEqual([]);
    const id = bus.queueItems[0]!.id!;
    expect(bus.cancelQueued(id)).toBe(false);
    expect(bus.editQueued(id, "hijacked")).toBe(false);
    expect(bus.queueItems).toHaveLength(1);
  });
});

describe("MessageBus.cancel()", () => {
  it("marks bus as cancelled", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.cancel();
    expect(bus.isCancelled).toBe(true);
  });

  it("cancels the agent", () => {
    let agentCancelled = false;
    const agent = createMockAgent({ cancel: () => { agentCancelled = true; } });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.cancel();
    expect(agentCancelled).toBe(true);
  });

  it("does not crash when no agent", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(() => bus.cancel()).not.toThrow();
  });
});

describe("MessageBus.interrupt()", () => {
  it("cancels the agent", () => {
    let agentCancelled = false;
    const agent = createMockAgent({ cancel: () => { agentCancelled = true; } });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.interrupt();
    expect(agentCancelled).toBe(true);
  });

  it("clears the queue", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("msg1");
    bus.enqueue("msg2");
    bus.interrupt();
    expect(bus.isIdle()).toBe(true);
  });

  it("does NOT abort the controller (bus continues running)", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.interrupt();
    expect(bus.isCancelled).toBe(false);
  });

  it("does not crash when no agent", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(() => bus.interrupt()).not.toThrow();
  });
});

describe("MessageBus.reset()", () => {
  it("clears cancelled state", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.cancel();
    expect(bus.isCancelled).toBe(true);
    bus.reset();
    expect(bus.isCancelled).toBe(false);
  });

  it("preserves the queue", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("msg1");
    bus.cancel();
    bus.reset();
    expect(bus.isIdle()).toBe(false);
  });

  it("allows the bus to be used again after reset", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.cancel();
    bus.reset();
    bus.enqueue("new-msg");
    expect(bus.isCancelled).toBe(false);
    expect(bus.isIdle()).toBe(false);
  });
});

describe("MessageBus.isIdle()", () => {
  it("returns true when not running, no queue, not cancelled", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.isIdle()).toBe(true);
  });

  it("returns false when queue has messages", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("msg");
    expect(bus.isIdle()).toBe(false);
  });

  it("returns false when cancelled", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.cancel();
    expect(bus.isIdle()).toBe(false);
  });

  it("returns false after enqueue even if previously idle", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.isIdle()).toBe(true);
    bus.enqueue("msg");
    expect(bus.isIdle()).toBe(false);
  });
});

describe("MessageBus.executeCommand()", () => {
  it("emits 'No agent available' when no agent", async () => {
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink });
    await bus.executeCommand("clear");
    expect(sink._emitted).toHaveLength(1);
    expect((sink._emitted[0] as Record<string, unknown>).content).toBe("No agent available.");
  });

  it("executes command through agent", async () => {
    const sink = createMockSink();
    const agent = createMockAgent({ executeCommand: async () => ({ content: "Cleared" }) });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus.executeCommand("clear");
    expect(sink._emitted).toHaveLength(1);
    expect((sink._emitted[0] as Record<string, unknown>).content).toBe("Cleared");
  });

  it("emits error when command returns error", async () => {
    const sink = createMockSink();
    const agent = createMockAgent({ executeCommand: async () => ({ error: "Unknown command" }) });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus.executeCommand("unknown");
    expect(sink._emitted).toHaveLength(1);
    expect((sink._emitted[0] as Record<string, unknown>).content).toBe("Unknown command");
  });

  it("does not emit when command returns null", async () => {
    const sink = createMockSink();
    const agent = createMockAgent({ executeCommand: async () => null });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus.executeCommand("noop");
    expect(sink._emitted).toEqual([]);
  });
});

describe("MessageBus — processing behavior", () => {
  it("resets agent cancel flag before processing", async () => {
    let resetCalled = false;
    const agent = createMockAgent({ resetCancel: () => { resetCalled = true; } });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    // _processMessage is internal but needed to verify cancel flag reset behavior
    await bus._processMessage("test");
    expect(resetCalled).toBe(true);
  });

  it("a cancel landing between resetCancel and run start stops before any LLM call", async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: "must not be produced", usage: { total_tokens: 5 } }),
      ],
    });
    const sink = createMockSink();
    const { agent, hooks } = createFixture({ mockLLM, sink });
    // The window: resetCancel() ran, then the bus awaits the INPUT pipeline.
    // Cancelling here must stop the turn, not send the request.
    hooks.on(HOOKS.INPUT, () => {
      agent.cancel();
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink,
    });

    await bus._processMessage("hello");

    expect(mockLLM.callCount).toBe(0);
    expect(agent.cancelled).toBe(true);
  });

  it("passes harness provenance from queue items to agent.run", async () => {
    const runArgs: Array<unknown> = [];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({ content: "[Task t1 completed]\ndone", source: "harness" });
    expect(runArgs).toEqual(["[Task t1 completed]\ndone", undefined, { source: "harness" }]);
  });

  it("passes content parts through to agent.run verbatim", async () => {
    const runArgs: Array<unknown> = [];
    const parts = [
      { type: "text", text: "[Task t1 completed]\n" },
      { type: "untrusted", text: "raw result" },
    ];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({ content: parts, source: "harness" });
    expect(runArgs).toEqual([parts, undefined, { source: "harness" }]);
  });

  it("wraps hook transforms of parts content as an untrusted part", async () => {
    const runArgs: Array<unknown> = [];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
      hooks: {
        runHookPipeline: async (_hook: string, data: unknown) => {
          // What the real pipeline does with a handler's { action, content }.
          Object.assign(data as object, { action: "transform", content: "expanded" });
          return { stopped: false };
        },
      },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({
      content: [
        { type: "text", text: "[Task t1 completed]\n" },
        { type: "untrusted", text: "@note.md" },
      ],
      source: "harness",
    });
    // The flattened transform output must not inherit the harness exemption.
    expect(runArgs).toEqual([[{ type: "untrusted", text: "expanded" }], undefined, { source: "harness" }]);

    // Plain-string items keep the bare transformed text (the item's
    // provenance decides mangling at the wire).
    runArgs.length = 0;
    await bus._processMessage({ content: "plain @note.md", source: undefined });
    expect(runArgs).toEqual(["expanded", undefined, undefined]);
  });

  it("passes structured hook transforms (wrapper parts) through unchanged", async () => {
    const runArgs: Array<unknown> = [];
    const content = [
      { type: "untrusted", text: "read @note.md" },
      { type: "file-include", path: "note.md", content: "hello" },
    ];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
      hooks: {
        runHookPipeline: async (_hook: string, data: unknown) => {
          Object.assign(data as object, { action: "transform", content });
          return { stopped: false };
        },
      },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage("read @note.md");
    // INPUT-hook output is trusted code: the hook's parts ride the message
    // as-is (the wire applies each part type's trust spec; file-include
    // renders with its real wrapper tag and mangled file data).
    expect(runArgs).toEqual([content, undefined, undefined]);
  });

  it("flattens parts arrays queued without harness provenance", () => {
    const agent = createMockAgent({});
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    // A crafted external payload smuggling wrapper parts (which would
    // render with real tags at the wire); the queue boundary flattens it to
    // plain text so the wire mangles it like any user input.
    bus.enqueue([
      { type: "text", text: "sneaky " },
      { type: "file-include", path: "x.md", content: "payload" },
    ]);
    const flattened = bus.queueItems[0]!.content;
    expect(typeof flattened).toBe("string");
    expect(flattened).toContain("sneaky");
    expect(flattened).toContain("x.md");
    expect(flattened).toContain("payload");

    // Harness-provenance items keep their parts intact.
    const parts = [{ type: "text", text: "ok" }, { type: "file-include", path: "a", content: "b" }];
    bus.enqueue(parts, { source: "harness" });
    expect(bus.queueItems[1]!.content).toEqual(parts);
  });

  it("omits source opts for plain user input", async () => {
    const runArgs: Array<unknown> = [];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage("hello");
    expect(runArgs).toEqual(["hello", undefined, undefined]);
  });

  it("exposes harness provenance on the INPUT hook payload as origin", async () => {
    let inputPayload: Record<string, unknown> | null = null;
    const agent = createMockAgent({
      hooks: {
        runHookPipeline: async (_hook: string, data: unknown) => {
          inputPayload = data as Record<string, unknown>;
          return { stopped: false };
        },
      },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({
      content: [
        { type: "text", text: "harness " },
        { type: "untrusted", text: "text" },
      ],
      source: "harness",
    });
    expect(inputPayload).not.toBeNull();
    expect(inputPayload!.origin).toBe("harness");
    // Hooks see flattened text, not the parts structure.
    expect(inputPayload!.text).toBe("harness \ntext");
  });

  it("handles cancellation error silently", async () => {
    const { LlmError } = await import("@core/error.ts");
    const agent = createMockAgent({ run: async () => { throw LlmError.Cancelled("cancelled"); } });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("test");
    const commandResults = sink._emitted.filter((e: any) => e.type === OUTPUT_EVENT.COMMAND_RESULT);
    expect(commandResults).toHaveLength(0);
  });

  it("handles AbortError silently", async () => {
    const agent = createMockAgent({
      run: async () => {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
      },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("test");
    const commandResults = sink._emitted.filter((e: any) => e.type === OUTPUT_EVENT.COMMAND_RESULT);
    expect(commandResults).toHaveLength(0);
  });

  it("emits non-cancellation errors", async () => {
    const agent = createMockAgent({ run: async () => { throw new Error("Something went wrong"); } });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("test");
    const commandResults = sink._emitted.filter((e: any) => e.type === OUTPUT_EVENT.COMMAND_RESULT);
    expect(commandResults).not.toHaveLength(0);
    // The failed-turn marker rides the event (the webui's retry affordance);
    // command output never sets it.
    expect((commandResults[0] as any).isRunError).toBe(true);
  });

  it("records a non-cancellation error on lastRunError", async () => {
    const agent = createMockAgent({ run: async () => { throw new Error("provider exploded"); } });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    expect(bus.lastRunError).toBeNull();
    await bus._processMessage("test");
    expect(bus.lastRunError).toBeInstanceOf(Error);
  });

  it("clears lastRunError on the next turn that starts clean", async () => {
    let fail = true;
    const agent = createMockAgent({ run: async () => { if (fail) throw new Error("boom"); } });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage("test");
    expect(bus.lastRunError).toBeInstanceOf(Error);
    fail = false;
    await bus._processMessage("test");
    expect(bus.lastRunError).toBeNull();
  });

  it("never records cancellation or abort escapes as run errors", async () => {
    for (const throwIt of [
      () => { throw LlmError.Cancelled("cancelled"); },
      () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; },
    ]) {
      const agent = createMockAgent({ run: async () => throwIt() });
      const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
      await bus._processMessage("test");
      expect(bus.lastRunError).toBeNull();
    }
  });
});

describe("MessageBus getters", () => {
  it("sessionManager returns the injected session manager", () => {
    const mockManager = { getAgent: () => null } as any;
    const bus = new MessageBus({ sessionManager: mockManager, sink: createMockSink() });
    expect(bus.sessionManager).toBe(mockManager);
  });

  it("agent returns the agent from session manager", () => {
    const mockAgent = { cancel: () => {}, run: async () => {} } as any;
    const mockManager = { getAgent: () => mockAgent } as any;
    const bus = new MessageBus({ sessionManager: mockManager, sink: createMockSink() });
    expect(bus.agent).toBe(mockAgent);
  });

  it("agent returns undefined when no agent", () => {
    const mockManager = { getAgent: () => undefined } as any;
    const bus = new MessageBus({ sessionManager: mockManager, sink: createMockSink() });
    expect(bus.agent).toBeUndefined();
  });

  it("queue getter/setter works", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.queue).toEqual([]);
    bus.queue = ["msg1", "msg2"];
    expect(bus.queue).toEqual(["msg1", "msg2"]);
  });

  it("isRunning getter/setter works", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.isRunning).toBe(false);
    bus.isRunning = true;
    expect(bus.isRunning).toBe(true);
  });

  it("abortController getter returns AbortController", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.abortController).toBeInstanceOf(AbortController);
  });

  it("waiter getter/setter works", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    expect(bus.waiter).toBeNull();
    const resolve = () => {};
    bus.waiter = { resolve };
    expect(bus.waiter).toEqual({ resolve });
  });
});

// ── Settle path: repair interrupted tool calls ───────────────────────────────
// A turn that settles on cancel, error, or a weird success can leave an
// assistant message whose tool calls never got results. The next request
// would 400 on a strict backend, so the bus's finally synthesizes the
// missing results in memory on EVERY settle path.

function danglingContext() {
  return [
    new Message({ role: "user", content: "do two things", source: "user" }),
    new Message({
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "a", type: "function", function: { name: "bash", arguments: "{}" } },
        { id: "b", type: "function", function: { name: "bash", arguments: "{}" } },
      ],
      source: "model",
    }),
    new Message({ role: "tool", content: "real", toolCallId: "a", source: "tool" }),
    // "b" was interrupted: no result.
  ];
}

describe("MessageBus — settle path repairs interrupted tool calls", () => {
  it("synthesizes missing results into the context after a cancelled turn", async () => {
    let replaced: Message[] | null = null;
    const agent = createMockAgent({
      run: async () => { throw LlmError.Cancelled("cancelled"); },
      getMessages: () => danglingContext(),
      replaceContext: (m: Message[]) => { replaced = m; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    expect(replaced).not.toBeNull();
    const toolMsgs = replaced!.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["a", "b"]);
    const synth = toolMsgs.find((m) => m.toolCallId === "b")!;
    expect(synth.content).toBe(INTERRUPTED_TOOL_RESULT);
    expect(synth.source).toBe("harness");

    // A SYSTEM_MESSAGE names the repaired call; the cancel error is not
    // surfaced as a COMMAND_RESULT.
    const sys = sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE);
    expect(sys).toBeDefined();
    expect((sys as any).content).toContain("b");
    const err = sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.COMMAND_RESULT);
    expect(err).toBeUndefined();
  });

  it("is a no-op when the cancelled context is already wire-valid", async () => {
    const valid = [
      new Message({ role: "user", content: "hi", source: "user" }),
      new Message({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "a", type: "function", function: { name: "bash", arguments: "{}" } }],
        source: "model",
      }),
      new Message({ role: "tool", content: "ok", toolCallId: "a", source: "tool" }),
    ];
    let replaceCalls = 0;
    const agent = createMockAgent({
      run: async () => { throw LlmError.Cancelled("cancelled"); },
      getMessages: () => valid,
      replaceContext: () => { replaceCalls++; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    expect(replaceCalls).toBe(0);
    expect(sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE)).toBeUndefined();
  });

  it("drops an orphan result on the cancel path and reports it", async () => {
    const ctx = [
      new Message({ role: "user", content: "hi", source: "user" }),
      new Message({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "a", type: "function", function: { name: "bash", arguments: "{}" } }],
        source: "model",
      }),
      new Message({ role: "tool", content: "ok", toolCallId: "a", source: "tool" }),
      new Message({ role: "tool", content: "orphan", toolCallId: "ghost", source: "tool" }),
    ];
    let replaced: Message[] | null = null;
    const agent = createMockAgent({
      run: async () => { throw LlmError.Cancelled("cancelled"); },
      getMessages: () => ctx,
      replaceContext: (m: Message[]) => { replaced = m; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    expect(replaced!.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(["a"]);
    const sys = sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE) as any;
    expect(sys.content).toContain("orphan");
  });

  it("skips repair silently when the agent exposes no repair seam", async () => {
    // Minimal fake without getMessages/replaceContext must not throw.
    const agent = createMockAgent({
      run: async () => { throw LlmError.Cancelled("cancelled"); },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await expect(bus._processMessage("go")).resolves.toBeUndefined();
    expect(sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE)).toBeUndefined();
  });

  it("also repairs on a non-cancellation error, and the error still surfaces", async () => {
    let replaced: Message[] | null = null;
    const agent = createMockAgent({
      run: async () => { throw new Error("boom"); },
      getMessages: () => danglingContext(),
      replaceContext: (m: Message[]) => { replaced = m; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    // The wedge fix: a non-cancel escape mid tool-batch used to leave the
    // unpaired assistant(tool_calls) in the context, so every later request
    // re-sent it and strict backends 400'd forever. Repair runs on EVERY
    // settle path now.
    expect(replaced).not.toBeNull();
    const toolMsgs = replaced!.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(["a", "b"]);
    const synth = toolMsgs.find((m) => m.toolCallId === "b")!;
    expect(synth.content).toBe(INTERRUPTED_TOOL_RESULT);
    // Non-cancellation errors still surface alongside the repair notice.
    expect(sink._emitted.some((e: any) => e.type === OUTPUT_EVENT.COMMAND_RESULT)).toBe(true);
    const sys = sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE) as any;
    expect(sys.content).toContain("b");
  });

  it("repairs a dangling context even when the turn itself succeeds", async () => {
    // The finally-seam guarantee, pinned directly: whatever made the context
    // illegal (here a fake whose run() returns but leaves a dangling call),
    // the next request goes out wire-valid.
    let replaced: Message[] | null = null;
    const agent = createMockAgent({
      run: async () => {},
      getMessages: () => danglingContext(),
      replaceContext: (m: Message[]) => { replaced = m; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    expect(replaced).not.toBeNull();
    expect(replaced!.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(["a", "b"]);
  });

  it("is a no-op on a successful turn with a wire-valid context", async () => {
    const valid = danglingContext().concat([
      new Message({ role: "tool", content: "late", toolCallId: "b", source: "tool" }),
    ]);
    let replaceCalls = 0;
    const agent = createMockAgent({
      run: async () => {},
      getMessages: () => valid,
      replaceContext: () => { replaceCalls++; },
    });
    const sink = createMockSink();
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    await bus._processMessage("go");

    expect(replaceCalls).toBe(0);
    expect(sink._emitted.find((e: any) => e.type === OUTPUT_EVENT.SYSTEM_MESSAGE)).toBeUndefined();
  });
});

describe("MessageBus single run-loop invariant (double-consumer regression)", () => {
  // Regression: hosts (ui-interactive-cli, ui-one-shot) called bus.run()/
  // runUntilCancelled() after SessionManager.create had already started the
  // loop. Two consumers shared one #waiter, so a single queued message could
  // drive two overlapping agent.run() calls (duplicate delivery). run() is
  // now join-idempotent.
  it("second run() joins the active loop instead of adding a consumer", async () => {
    // run() is an async method, so the returned promise identity is not
    // preserved across the async wrapper; assert the join BEHAVIOR instead:
    // one queued message drives exactly one agent.run() even with two
    // run() callers, and the second caller's promise settles with the first.
    const runs: string[] = [];
    const agent = createMockAgent({
      run: async (c) => {
        runs.push(String(c));
      },
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });

    const first = bus.run();
    const second = bus.run();
    bus.enqueue("solo");
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toEqual(["solo"]); // one consumer, not two

    bus.cancel();
    // Both callers' promises settle from the single loop (join, not race).
    await Promise.all([first, second]);
    expect(runs).toEqual(["solo"]);
  });

  it("each queued message is processed exactly once with two run() callers", async () => {
    const runs: string[] = [];
    const agent = createMockAgent({
      run: async (c) => {
        runs.push(String(c));
      },
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });

    const first = bus.run();
    const second = bus.run(); // the host's "await bus.run()"
    bus.enqueue("only once");

    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toEqual(["only once"]);

    bus.cancel();
    await Promise.all([first, second]);
    expect(runs).toEqual(["only once"]);
  });

  it("runUntilCancelled joins an active run() loop rather than racing it", async () => {
    const runs: number[] = [];
    const agent = createMockAgent({
      run: async () => {
        runs.push(1);
      },
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });

    const first = bus.run();
    const joined = bus.runUntilCancelled();
    // (async wrapper hides promise identity; join is proven behaviorally by
    // each message running exactly once, below.)

    bus.enqueue("a");
    bus.enqueue("b");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs.length).toBe(2); // two messages, two runs — not doubled

    bus.cancel();
    await Promise.all([first, joined]);
  });

  it("the loop slot is released on exit so a restarted loop processes again", async () => {
    const runs: string[] = [];
    const agent = createMockAgent({
      run: async (c) => {
        runs.push(String(c));
      },
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });

    bus.enqueue("first");
    const loop1 = bus.run();
    await new Promise((resolve) => setImmediate(resolve));
    bus.cancel();
    await loop1;

    bus.reset();
    bus.enqueue("second");
    const loop2 = bus.run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toEqual(["first", "second"]);
    bus.cancel();
    await loop2;
  });
});

describe("MessageBus.executeCommand — session-mutating guard", () => {
  // The guard is data-driven: rejection keys off CommandDefinition.mutatesSession
  // on the registered definition -- the same registry lookup dispatch uses.
  // Core's four context-rewriting commands carry the flag in CORE_COMMAND_HANDLERS;
  // these tests build the REAL registry so the flag wiring itself is covered.
  function coreRegistry() {
    const registry = createCommandRegistry();
    for (const [name, def] of Object.entries(CORE_COMMAND_HANDLERS)) {
      registry.register(name, def);
    }
    return registry;
  }

  const mutatingCmds = ["clear", "undo", "rewind 2", "fork 1 hello"];

  for (const cmdText of mutatingCmds) {
    it(`rejects /${cmdText.split(" ")[0]} while a run is active`, async () => {
      let dispatched = false;
      const agent = {
        ...createMockAgent({
          executeCommand: async () => {
            dispatched = true;
            return null;
          },
        }),
        commandRegistry: coreRegistry(),
      };
      const sink = createMockSink();
      const bus = new MessageBus({
        sessionManager: createMockSessionManager(() => agent),
        sink,
      });
      bus.isRunning = true;

      const action = await bus.executeCommand(cmdText);
      expect(action).toBe(ACTIONS.ERROR);
      expect(dispatched).toBe(false);
      const emitted = sink._emitted as Array<{ type: unknown; content?: string }>;
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.content).toContain("not available while the session is running");
    });
  }

  it("dispatches an unflagged core command while a run is active", async () => {
    let dispatched = false;
    const agent = {
      ...createMockAgent({
        executeCommand: async () => {
          dispatched = true;
          return null;
        },
      }),
      commandRegistry: coreRegistry(),
    };
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });
    bus.isRunning = true;

    await bus.executeCommand("tokens");
    expect(dispatched).toBe(true);
  });

  // Registry-inverted guard: core never names extension commands. A custom
  // command opts in via CommandDefinition.mutatesSession; without the flag it
  // dispatches even mid-run.
  function createRegistryAgent(mutatesSession: boolean, onDispatch: () => void) {
    const registry = {
      match: (cmd: string) => (cmd === "compact" || cmd.startsWith("compact ") ? "compact" : null),
      get: (name: string) => (name === "compact" ? { mutatesSession } : undefined),
      names: () => ["compact"],
    };
    return {
      ...createMockAgent({
        executeCommand: async () => {
          onDispatch();
          return null;
        },
      }),
      commandRegistry: registry,
    };
  }

  it("rejects a mutatesSession custom command while a run is active", async () => {
    let dispatched = false;
    const agent = createRegistryAgent(true, () => (dispatched = true));
    const sink = createMockSink();
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink,
    });
    bus.isRunning = true;

    const action = await bus.executeCommand("compact");
    expect(action).toBe(ACTIONS.ERROR);
    expect(dispatched).toBe(false);
    const emitted = sink._emitted as Array<{ type: unknown; content?: string }>;
    expect(emitted[0]!.content).toContain("not available while the session is running");
  });

  it("dispatches a custom command without mutatesSession while a run is active", async () => {
    let dispatched = false;
    const agent = createRegistryAgent(false, () => (dispatched = true));
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });
    bus.isRunning = true;

    await bus.executeCommand("compact");
    expect(dispatched).toBe(true);
  });

  it("dispatches undo when idle", async () => {
    let dispatched = false;
    const agent = createMockAgent({
      executeCommand: async () => {
        dispatched = true;
        return { action: ACTIONS.DISPLAY, content: "Rewound 1 turn" };
      },
    });
    const sink = createMockSink();
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink,
    });

    await bus.executeCommand("undo");
    expect(dispatched).toBe(true);
  });

  it("leaves non-mutating commands alone while running", async () => {
    let dispatched = false;
    const agent = createMockAgent({
      executeCommand: async () => {
        dispatched = true;
        return null;
      },
    });
    const bus = new MessageBus({
      sessionManager: createMockSessionManager(() => agent),
      sink: createMockSink(),
    });
    bus.isRunning = true;

    await bus.executeCommand("tokens");
    expect(dispatched).toBe(true);
  });
});

describe("MessageBus — webui upload seam", () => {
  it("survives the queue boundary as file-include parts and rides agent.run images", async () => {
    const runArgs: Array<unknown> = [];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    const images = [{ type: "image_url" as const, mimeType: "image/png", data: "QUJD" }];
    const parts = [
      { type: "untrusted", text: "look at this" },
      { type: "file-include", path: "notes.md", content: "# hi" },
    ];
    // Exactly what the websocket server enqueues for an upload: harness
    // provenance (so sanitizeQueuedContent keeps the parts) plus images.
    bus.enqueue(parts, { source: "harness", images });
    expect(bus.queueItems[0]!.content).toEqual(parts);
    expect(bus.queueItems[0]!.images).toEqual(images);

    await bus._processMessage(bus.queueItems[0]!);
    expect(runArgs).toEqual([parts, images, { source: "harness" }]);
  });

  it("an INPUT transform's images override queued upload images", async () => {
    const runArgs: Array<unknown> = [];
    const hookImages = [{ type: "image_url" as const, mimeType: "image/gif", data: "R0lG" }];
    const agent = createMockAgent({
      run: async (text, images, opts) => { runArgs.push(text, images, opts); },
      hooks: {
        runHookPipeline: async (_hook: string, data: unknown) => {
          Object.assign(data as object, { action: "transform", content: "transformed", images: hookImages });
          return { stopped: false };
        },
      },
    });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.enqueue("text", {
      source: "harness",
      images: [{ type: "image_url", mimeType: "image/png", data: "QUJD" }],
    });
    await bus._processMessage(bus.queueItems[0]!);
    expect(runArgs[1]).toEqual(hookImages);
  });

  it("items carrying images skip the steering shortcut (no images seam there)", async () => {
    let steerCalls = 0;
    const agent = createMockAgent({});
    (agent as { steer?: () => void }).steer = () => { steerCalls++; };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    bus.isRunning = true;
    bus.enqueue([{ type: "file-include", path: "a.md", content: "x" }], {
      steering: true,
      source: "harness",
      images: [{ type: "image_url", mimeType: "image/png", data: "QUJD" }],
    });
    expect(steerCalls).toBe(0);
    expect(bus.queueItems).toHaveLength(1);
    bus.isRunning = false;
  });
});

describe("MessageBus continuation turns", () => {
  it("enqueues a continuation item without content", () => {
    const bus = new MessageBus({ sessionManager: createMockSessionManager(), sink: createMockSink() });
    bus.enqueue("", { continuation: true });
    expect(bus.queueItems).toEqual([{ content: "", continuation: true }]);
  });

  it("calls continueRun and skips agent.run and the INPUT pipeline", async () => {
    const calls: string[] = [];
    const agent = createMockAgent({
      run: async () => { calls.push("run"); },
      hooks: {
        runHookPipeline: async () => {
          calls.push("input-hook");
          return { data: {} };
        },
      },
    });
    (agent as { continueRun?: () => Promise<void> }).continueRun = async () => {
      calls.push("continueRun");
    };
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({ content: "", continuation: true });
    expect(calls).toEqual(["continueRun"]);
  });

  it("a continuation is a no-op when the agent has no continueRun seam", async () => {
    let ran = false;
    const agent = createMockAgent({ run: async () => { ran = true; } });
    const bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink: createMockSink() });
    await bus._processMessage({ content: "", continuation: true });
    expect(ran).toBe(false);
  });
});

// ── The join: a REAL Agent behind a REAL bus ───────────────────────────────
// Every other pin here drives a mock agent, and core-agent.test.ts calls
// agent.steer directly: neither wires the two halves together, so a refactor
// of either seam could break the join with the suite green. This one drives
// the producer's enqueue through the real bus into the real Agent's
// steeringQueue and #drainSteering.

describe("a real Agent behind the real bus (the steer join)", () => {
  const NOTICE = "## Task t1 completed\nresult";

  /** Bounded wait on a predicate (the turn-end event). */
  async function settles(pred: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(pred()).toBe(true);
  }

  it("a steered system notice lands in the Agent's context as harness input", async () => {
    const events: Array<Record<string, unknown>> = [];
    const sink = { emit: (e: unknown): void => void events.push(e as Record<string, unknown>) };
    let bus: MessageBus;
    // The mid-run window a completion notice actually lands in: the tool
    // stands still, the producer enqueues, the bus steers it in.
    const hold = new MockTool({
      name: "hold",
      execute: async () => {
        bus.enqueue(NOTICE, { source: "harness", steering: true, system: true });
        await bus.steeringPending; // the handoff to the agent has happened
        return "held";
      },
    });
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: "", toolCalls: [{ index: 0, name: "hold", arguments: "{}", id: "c1" }] }),
        buildStreamResponse({ content: "Done." }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM, sink });
    toolRegistry.register("hold", hold);
    bus = new MessageBus({ sessionManager: createMockSessionManager(() => agent), sink });
    // The host wiring (session/index.ts): an idle steer hands back to the bus.
    agent.enqueueCallback = (content, opts) => bus.enqueue(content, opts);

    bus.enqueue("go");
    const loop = bus.run();
    await settles(() =>
      events.some((e) => e.type === OUTPUT_EVENT.SESSION_STATE && e.key === "working" && e.value === false),
    );
    bus.cancel();
    await loop;

    const notice = agent.context.log.getAll().find((m) => m.content === NOTICE);
    // The reason `source` rides the seam: dropped, it would append a trusted
    // harness notice as USER input.
    expect(notice?.role).toBe("harness");
    expect(notice?.source).toBe("harness");
    // The system tag rides the same join, so the notice keeps the transcript
    // echo the queued path gives every completion.
    expect(
      events.some(
        (e) => e.type === OUTPUT_EVENT.USER_MESSAGE && String(e.content).includes("## Task t1 completed"),
      ),
    ).toBe(true);
  });
});
