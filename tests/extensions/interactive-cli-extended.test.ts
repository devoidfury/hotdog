// Tests for ui-interactive-cli/index.ts — handleSlashCommand and
// command delegation. Other areas:
//   - parseCommand (core): tests/core/commands.test.ts
//   - AsyncInteractiveCliInput: interactive-cli-input.test.ts
//   - executeShellCommand, completions, session wiring: ui-interactive-cli.test.ts

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { SessionManager } from "@core/session/index.ts";
import { ACTIONS } from "@core/commands.ts";
import {
  handleSlashCommand,
} from "@extensions/ui-interactive-cli/index.ts";
import { createMockRl } from "../helpers.ts";

describe("handleSlashCommand", () => {
  let originalExit: typeof process.exit;
  let capturedOutput = "";
  let originalLog: typeof console.log;

  beforeEach(() => {
    originalExit = process.exit;
    originalLog = console.log;
    capturedOutput = "";
    process.exit = (() => { throw new Error("unexpected process.exit in handleSlashCommand test"); }) as never;
    console.log = (...args) => { capturedOutput += args.join(" "); };
  });

  afterEach(() => {
    process.exit = originalExit;
    console.log = originalLog;
  });

  it("handles /help command", () => {
    const { rl } = createMockRl();

    const mockSessionManager = {
      sessionId: () => "test-session",
      executeCommand: async () => 0,
    } as any;
    const mockChannel = {} as any;

    handleSlashCommand("help", mockSessionManager, mockChannel, rl as any, () => {});
    expect(capturedOutput).toContain("Commands:");
  });

  it("handles /quit and /exit by closing readline and invoking the shared quit handler", () => {
    const { rl } = createMockRl();
    let closed = false;
    (rl as any).close = () => { closed = true; };
    let quitCalls = 0;

    const mockSessionManager = {
      sessionId: () => "test-session",
      executeCommand: async () => 0,
    } as any;
    const mockChannel = {} as any;

    for (const cmd of ["quit", "exit"]) {
      closed = false;
      quitCalls = 0;
      handleSlashCommand(cmd, mockSessionManager, mockChannel, rl as any, () => { quitCalls += 1; });
      expect(closed).toBe(true);
      // Shutdown printing lives in the shared onQuit handler (buildOnQuitHandler)
      // so every exit path prints the session id exactly once.
      expect(quitCalls).toBe(1);
    }
  });

  it("handles /redraw via the ui host, never delegating to executeCommand", async () => {
    let redraws = 0;
    let prompted = 0;
    let executed = 0;
    const mockSessionManager = {
      sessionId: () => "test-session",
      executeCommand: async () => { executed += 1; return 0; },
    } as any;
    const mockChannel = {} as any;

    // Split path: the ui host carries redraw(); it runs, then re-prompts.
    handleSlashCommand("redraw", mockSessionManager, mockChannel,
      { prompt: () => { prompted += 1; }, close: () => {}, redraw: () => { redraws += 1; } }, () => {});
    expect(redraws).toBe(1);
    expect(prompted).toBe(1);

    // Legacy path (no redraw on the host): a clear note, no silent no-op.
    handleSlashCommand("redraw", mockSessionManager, mockChannel,
      { prompt: () => {}, close: () => {} }, () => {});
    expect(capturedOutput).toContain("/redraw needs the split renderer");

    await Promise.resolve();
    expect(executed).toBe(0);
  });

  it("delegates commands to sessionManager.executeCommand", async () => {
    const { rl } = createMockRl();
    const executedCommands: string[] = [];
    const mockSessionManager = {
      sessionId: () => "test-session",
      executeCommand: async (_sessionId: string, cmd: string) => { executedCommands.push(cmd); return 0; },
    } as unknown as SessionManager;
    const mockChannel = {} as any;

    for (const cmd of ["clear", "tokens", "tools", "thinking", "regenerate",
      "reasoning high", "compact", "prompt:explainer"]) {
      handleSlashCommand(cmd, mockSessionManager, mockChannel, rl as any, () => {});
    }

    // executeCommand is called synchronously by handleSlashCommand, and the
    // mock records the command before any await, so no wait is needed.
    expect(executedCommands).toEqual([
      "clear", "tokens", "tools", "thinking", "regenerate",
      "reasoning high", "compact", "prompt:explainer",
    ]);
  });

  it("does not redraw the prompt after a command that enqueues LLM work", async () => {
    const { rl } = createMockRl();
    let prompted = false;
    (rl as any).prompt = () => { prompted = true; };
    const mockSessionManager = {
      sessionId: () => "test-session",
      executeCommand: async () => ACTIONS.PROMPT,
    } as unknown as SessionManager;
    const mockChannel = {} as any;

    handleSlashCommand("prompt:explainer", mockSessionManager, mockChannel, rl as any, () => {});
    // The PROMPT action is resolved through the .then handler (one microtask).
    await Promise.resolve();
    expect(prompted).toBe(false);
  });
});

describe("handleSlashCommand — fork re-attach", () => {
  it("retargets the channel onto the forked session, then enqueues the prompt there", async () => {
    const { rl } = createMockRl();
    let current = "old-session";
    const order: string[] = [];
    const mockSessionManager = {
      sessionId: () => current,
      executeCommand: async () => {
        current = "new-session"; // the manager switched during command execution
        order.push("execute");
        return ACTIONS.DISPLAY;
      },
      enqueue: (id: string, text: string) => {
        order.push(`enqueue:${id}:${text}`);
      },
    } as any;
    const mockChannel = {
      attach: (id: string) => order.push(`attach:${id}`),
      switchSession: (id: string) => order.push(`switch:${id}`),
    } as any;

    handleSlashCommand("fork 1 go", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));

    // The prompt must be enqueued only AFTER the channel is retargeted, or the fork's
    // first output (user echo, stream) fires before anyone is subscribed.
    expect(order).toEqual(["execute", "attach:new-session", "switch:new-session", "enqueue:new-session:go"]);
  });

  it("does not enqueue a prompt when the fork failed (ERROR action)", async () => {
    const { rl } = createMockRl();
    const enqueued: string[] = [];
    const touched: string[] = [];
    const mockSessionManager = {
      sessionId: () => "old-session", // no switch: the fork never happened
      executeCommand: async () => ACTIONS.ERROR,
      enqueue: (id: string) => enqueued.push(id),
    } as any;
    const mockChannel = {
      attach: (id: string) => touched.push(`attach:${id}`),
      switchSession: (id: string) => touched.push(`switch:${id}`),
    } as any;

    handleSlashCommand("fork 1 go", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));

    // Otherwise a rejected /fork (running guard) would leak its prompt into the source session.
    expect(touched).toEqual([]);
    expect(enqueued).toEqual([]);
  });

  it("fork without a prompt enqueues nothing", async () => {
    const { rl } = createMockRl();
    let current = "old-session";
    const enqueued: string[] = [];
    const mockSessionManager = {
      sessionId: () => {
        current = "new-session";
        return current;
      },
      executeCommand: async () => ACTIONS.DISPLAY,
      enqueue: (id: string) => enqueued.push(id),
    } as any;
    const mockChannel = {
      attach: (id: string) => void id,
      switchSession: (id: string) => void id,
    } as any;

    handleSlashCommand("fork", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(enqueued).toEqual([]);
  });

  it("does not re-attach for non-fork commands", async () => {
    const { rl } = createMockRl();
    const mockSessionManager = {
      sessionId: () => "same-session",
      executeCommand: async () => ACTIONS.DISPLAY,
    } as any;
    let touched = 0;
    const mockChannel = {
      attach: () => touched++,
      switchSession: () => touched++,
    } as any;

    handleSlashCommand("undo", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(touched).toBe(0);
  });

  it("/new re-attaches the channel onto the new session and enqueues nothing", async () => {
    const { rl } = createMockRl();
    let current = "old-session";
    const order: string[] = [];
    const mockSessionManager = {
      sessionId: () => current,
      executeCommand: async () => {
        current = "new-session";
        order.push("execute");
        return ACTIONS.DISPLAY;
      },
      enqueue: (id: string) => order.push(`enqueue:${id}`),
    } as any;
    const mockChannel = {
      attach: (id: string) => order.push(`attach:${id}`),
      switchSession: (id: string) => order.push(`switch:${id}`),
    } as any;

    handleSlashCommand("new", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));

    expect(order).toEqual(["execute", "attach:new-session", "switch:new-session"]);
  });

  it("/new does not re-attach when the command fails", async () => {
    const { rl } = createMockRl();
    const touched: string[] = [];
    const mockSessionManager = {
      sessionId: () => "old-session",
      executeCommand: async () => ACTIONS.ERROR,
    } as any;
    const mockChannel = {
      attach: (id: string) => touched.push(`attach:${id}`),
      switchSession: (id: string) => touched.push(`switch:${id}`),
    } as any;

    handleSlashCommand("new", mockSessionManager, mockChannel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));

    expect(touched).toEqual([]);
  });
});

describe("handleSlashCommand — channel commands", () => {
  // /sessions, /attach, /detach and /switch live on the Channel, not in the
  // agent's command registry: they must reach Channel.handleChannelCommand
  // and never sessionManager.executeCommand.
  function channelDouble(rejectWith?: Error) {
    const calls: string[] = [];
    const channel = {
      handleChannelCommand: async (text: string) => {
        calls.push(text);
        if (rejectWith) throw rejectWith;
      },
      // Any registry delegation at all shows up here.
      attach: () => calls.push("REGISTRY-LEAK"),
    };
    return { calls, channel: channel as any };
  }

  function managerDouble(executed: string[]) {
    return {
      sessionId: () => "test-session",
      executeCommand: async (_id: string, cmd: string) => {
        executed.push(cmd);
        return 0;
      },
    } as any;
  }

  it("routes all four channel commands to the Channel handler, not the registry", async () => {
    const { calls, channel } = channelDouble();
    const executed: string[] = [];
    const { rl } = createMockRl();

    for (const cmd of ["sessions", "attach abc", "detach abc", "switch abc"]) {
      handleSlashCommand(cmd, managerDouble(executed), channel, rl as any, () => {});
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual(["sessions", "attach abc", "detach abc", "switch abc"]);
    expect(executed).toEqual([]);
  });

  it("redraws the prompt once the (async) command settles", async () => {
    const { channel } = channelDouble();
    const { rl } = createMockRl();
    let prompted = 0;
    (rl as any).prompt = () => { prompted++; };

    handleSlashCommand("sessions", managerDouble([]), channel, rl as any, () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(prompted).toBe(1);
  });

  it("a rejecting channel command lands on the transcript, never an unhandled rejection", async () => {
    const { channel } = channelDouble(new Error("index unreadable"));
    const { rl } = createMockRl();
    let prompted = 0;
    let printed = "";
    (rl as any).prompt = () => { prompted++; };
    const originalLog = console.log;
    console.log = (...args) => { printed += args.join(" "); };
    try {
      handleSlashCommand("sessions", managerDouble([]), channel, rl as any, () => {});
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      console.log = originalLog;
    }
    expect(printed).toContain("Command failed");
    expect(printed).toContain("index unreadable");
    // The prompt comes back even on the failure path.
    expect(prompted).toBe(1);
  });
});
