// Tests for the core session manager and session store.

import { SessionManager, SessionStore } from '../../src/core/session/index.ts';
import { Agent } from '../../src/core/agent.ts';
import type { AgentLike } from '../../src/core/session/index.ts';
import { createHooks, HookSystem, HOOKS } from '../../src/core/hooks.ts';
import { Message } from '../../src/core/context/message.ts';
import { ExtensionLoader } from '../../src/core/extensions/extensions.ts';
import { createToolRegistry } from '../../src/core/extensions/tool-registry.ts';
import { createServiceRegistry } from '../../src/core/extensions/service-registry.ts';
import { ConfigRegistry } from '../../src/core/extensions/config.ts';
import { createSubcommandRegistry } from '../../src/core/extensions/registries.ts';
import { createCompletionService } from '../../src/core/completion.ts';
import { TASK_STATUS } from '../../src/core/session/task-types.ts';
import { describe, it, expect, beforeEach } from 'bun:test';
import { ACTIONS } from '../../src/core/commands.ts';
import { MockLLMClient } from '../helpers.ts';

// Poll until a condition holds (fails loudly on timeout) instead of a fixed sleep.
async function settle(fn: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 1));
  }
}

function createMockAgent(options: Record<string, unknown> = {}): AgentLike {
  const hooks = (options.hooks as HookSystem) || createHooks();
  const toolRegistry = (options.toolRegistry as any) || createToolRegistry();
  const llmClient = (options.llmClient as MockLLMClient) || new MockLLMClient();

  return new Agent({
    hooks,
    toolRegistry,
    llmClient: llmClient as any,
    model: (options.model as string) || 'test-model',
    sessionId: (options.sessionId as string) || crypto.randomUUID(),
    maxIterations: 100,
    contextLimit: 128000,
    config: { maxToolCallsPerIteration: 10, maxRetries: 5, toolRetryDelay: 1, maxEmptyRetries: 1 },
    ...options,
  }) as unknown as AgentLike;
}

describe('SessionManager.create (static)', () => {
  it('should create a SessionManager with an initial agent', async () => {
    const hooks = createHooks();
    const toolRegistry = createToolRegistry();
    const extensions = new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() });

    const buildAgent = async (config: Record<string, unknown>) => {
      return createMockAgent({
        model: (config as any).model || 'test-model',
        hooks,
        toolRegistry,
      });
    };

    const sessionManager = await SessionManager.create({
      hooks: hooks as any,
      extensions,
      buildAgent,
      initialConfig: { model: 'initial-model' },
    });

    expect(sessionManager.sessionId()).toBeDefined();
    expect(typeof sessionManager.sessionId()).toBe('string');
    expect((sessionManager.getAgent() as any).model).toBe('initial-model');
  });
});

describe('SessionManager', () => {
  let hooks: HookSystem;
  let extensions: ExtensionLoader;
  let toolRegistry: any;
  let buildAgent: (config: Record<string, unknown>) => Promise<any>;
  let sessionManager: SessionManager;

  beforeEach(() => {
    hooks = createHooks();
    toolRegistry = createToolRegistry();
    extensions = new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() });

    buildAgent = async (config: Record<string, unknown>) => {
      return createMockAgent({
        model: (config as any).model || 'test-model',
        hooks,
        toolRegistry,
      });
    };

    sessionManager = new SessionManager({
      hooks: hooks as any,
      extensions,
      buildAgent,
    });
  });

  describe('create', () => {
    it('should create a new agent, set current session, and pass config to buildAgent', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      expect(typeof sessionId).toBe('string');
      expect(sessionManager.sessionId()).toBe(sessionId);
      expect((sessionManager.getAgent() as any).model).toBe('test-model');
    });
  });

  describe('swap', () => {
    it('should swap to a new agent with new config and emit hook', async () => {
      await sessionManager.create({ model: 'model-1' });
      const oldSessionId = sessionManager.sessionId();

      let hookFired = false;
      hooks.on('session:swap', () => { hookFired = true; });

      const newAgent = await sessionManager.swap({ model: 'model-2' });
      expect((newAgent as any).model).toBe('model-2');
      expect(sessionManager.sessionId()).not.toBe(oldSessionId);
      expect(hookFired).toBe(true);
    });
  });

  describe('switchSession', () => {
    it('should switch to an existing session', async () => {
      await sessionManager.create({ model: 'model-1' });
      const session1 = sessionManager.sessionId()!;
      await sessionManager.swap({ model: 'model-2' });

      const agent = sessionManager.switchSession(session1);
      expect((agent as any).model).toBe('model-1');
      expect(sessionManager.sessionId()).toBe(session1);
    });

    it('should emit SESSION_SWAP with the previously active agent as oldAgent', async () => {
      const session1 = await sessionManager.create({ model: 'model-1' });
      await sessionManager.swap({ model: 'model-2' });

      let payload: { oldAgent?: { model: string }; newAgent: { model: string } } | null = null;
      hooks.on('session:swap', (data: unknown) => {
        payload = data as typeof payload;
      });

      const agent = sessionManager.switchSession(session1);
      expect((agent as any).model).toBe('model-1');
      expect(payload).not.toBeNull();
      expect((payload!.newAgent as any).model).toBe('model-1');
      expect((payload!.oldAgent as any).model).toBe('model-2');
      expect(payload!.oldAgent).not.toBe(agent);
    });

    it('should emit SESSION_SWAP with no oldAgent when switching from an empty manager', async () => {
      const agent = createMockAgent({ model: 'standalone', hooks });
      sessionManager.registerAgent(agent as any);
      const sessionId = (agent as any).sessionId;

      let payload: { oldAgent?: unknown; newAgent: unknown } | null = null;
      hooks.on('session:swap', (data: unknown) => {
        payload = data as typeof payload;
      });

      sessionManager.switchSession(sessionId);
      expect(payload).not.toBeNull();
      expect(payload!.oldAgent).toBeUndefined();
    });
  });

  describe('getAgentBySessionId', () => {
    it('should return agent for a specific session ID', async () => {
      await sessionManager.create({ model: 'test-model' });
      const sessionId = sessionManager.sessionId()!;
      const agent = sessionManager.getAgentBySessionId(sessionId);
      expect((agent as any).model).toBe('test-model');
    });

  });

  describe('sessionIds / sessionCount', () => {
    it('should track session IDs and count', async () => {
      expect(sessionManager.sessionIds()).toEqual([]);
      expect(sessionManager.sessionCount()).toBe(0);

      await sessionManager.create({ model: 'model-1' });
      expect(sessionManager.sessionIds()).toHaveLength(1);
      expect(sessionManager.sessionCount()).toBe(1);

      await sessionManager.swap({ model: 'model-2' });
      expect(sessionManager.sessionIds()).toHaveLength(2);
      expect(sessionManager.sessionCount()).toBe(2);
    });
  });

  describe('serialize', () => {
    it('should serialize the active session', async () => {
      await sessionManager.create({ model: 'test-model' });

      const serialized = sessionManager.serialize();
      expect(typeof serialized).toBe('object');
      expect((serialized as Record<string, unknown>).model).toBe('test-model');
    });

    it('should return null when no active agent', () => {
      expect(sessionManager.serialize()).toBeNull();
    });
  });

  describe('cancel', () => {
    it('should cancel a session bus', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      sessionManager.cancel(sessionId);
      expect(sessionManager.getBus(sessionId)!.isCancelled).toBe(true);
    });

  });

  describe('interrupt', () => {
    it('should interrupt a session bus', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      const bus = sessionManager.getBus(sessionId)!;
      bus.enqueue('message');
      expect(bus.isIdle()).toBe(false);
      sessionManager.interrupt(sessionId);
      expect(bus.isIdle()).toBe(true);
    });

  });

  describe('enqueue', () => {
    it('should enqueue text onto the session bus', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      sessionManager.enqueue(sessionId, 'hello');
      expect(sessionManager.getBus(sessionId)!.isIdle()).toBe(false);
      sessionManager.interrupt(sessionId);
      await settle(() => sessionManager.getBus(sessionId)!.isIdle(), 'bus to idle');
    });

  });

  describe('executeCommand', () => {
    it('should dispatch a registered command and return its action', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      const agent = sessionManager.getAgentBySessionId(sessionId)! as any;
      let handlerCalls = 0;
      agent.commandRegistry.register('cov-test', {
        description: 'coverage test command',
        matches: (cmd: string) => cmd === 'cov-test',
        handler: async () => {
          handlerCalls++;
          return { action: ACTIONS.DISPLAY, content: 'ok' };
        },
      });

      const action = await sessionManager.executeCommand(sessionId, 'cov-test');
      expect(handlerCalls).toBe(1);
      expect(action).toBe(ACTIONS.DISPLAY);
    });

  });

  describe('getSessionInfo', () => {
    it('should return session metadata', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      expect(sessionManager.getSessionInfo(sessionId)).toEqual({
        id: sessionId,
        model: 'test-model',
        profile: undefined,
      });
    });

  });

  describe('isSessionRunning', () => {
    it('should return false for idle and non-existent sessions', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      expect(sessionManager.isSessionRunning(sessionId)).toBe(false);
      expect(sessionManager.isSessionRunning('non-existent')).toBe(false);
    });
  });

  describe('registerAgent', () => {
    it('should register a pre-built agent without overriding current session', async () => {
      await sessionManager.create({ model: 'cli-model' });
      const cliSessionId = sessionManager.sessionId();

      const preBuiltAgent = createMockAgent({ model: 'ws-model', sessionId: 'ws-session' });
      const registeredId = sessionManager.registerAgent(preBuiltAgent, { profile: 'ws' });

      expect(registeredId).toBe('ws-session');
      expect(sessionManager.sessionId()).toBe(cliSessionId); // current session unchanged
      expect(sessionManager.getAgentBySessionId('ws-session')).toBe(preBuiltAgent);
    });
  });

  describe('deleteSession', () => {
    it('should delete session and return true', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      expect(sessionManager.sessionCount()).toBe(1);

      const deleted = sessionManager.deleteSession(sessionId);
      expect(deleted).toBe(true);
      expect(sessionManager.sessionCount()).toBe(0);
      expect(sessionManager.getAgentBySessionId(sessionId)).toBeUndefined();
    });

    it('should fire session:end with the deleted sessionId', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      const seen: string[] = [];
      hooks.on('session:end', (data: unknown) => {
        seen.push((data as { sessionId: string }).sessionId);
      });

      sessionManager.deleteSession(sessionId);
      expect(seen).toEqual([sessionId]);
    });

  });

  describe('getStore', () => {
    it('should return the session store', async () => {
      await sessionManager.create({ model: 'test-model' });
      const store = sessionManager.getStore();
      expect(store).toBeInstanceOf(SessionStore);
      expect(store.size()).toBe(1);
    });
  });

  describe('getBus', () => {
    it('should return the message bus for a session', async () => {
      const sessionId = await sessionManager.create({ model: 'test-model' });
      const bus = sessionManager.getBus(sessionId);
      expect(typeof bus?.enqueue).toBe('function');
    });

  });

  describe('getTaskManager', () => {
    it('should return null when no task manager is configured', () => {
      expect(sessionManager.getTaskManager()).toBeNull();
    });
  });
});

describe('deleteSession cascades to subagent tasks', () => {
  it('aborts the deleted session\'s tasks; other sessions\' tasks survive', async () => {
    const hooks = createHooks();
    const toolRegistry = createToolRegistry();
    const extensions = new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() });

    // A TaskManager only exists when taskConfig + llmClient + modelRegistry
    // are all present, so build a dedicated manager (the beforeEach one has
    // no taskConfig).
    const llmClient = new MockLLMClient();

    // run() stays pending until the TaskManager's abortSignal fires (it is
    // assigned before run() is called), so tasks stay RUNNING until aborted.
    const buildAgent = async () =>
      ({
        sessionId: crypto.randomUUID(),
        model: 'test-model',
        abortSignal: null as AbortSignal | null,
        sink: null,
        enqueueCallback: null,
        run: function (this: { abortSignal: AbortSignal }) {
          return new Promise((_resolve: (v?: unknown) => void, reject: (e: Error) => void) => {
            if (this.abortSignal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            this.abortSignal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        },
        cancel: () => {},
        resetCancel: () => {},
        notifyCompletion: () => {},
      }) as any;

    const sm = new SessionManager({
      hooks: hooks as any,
      extensions,
      buildAgent,
      llmClient: llmClient as any,
      modelRegistry: { 'test-model': {} } as any,
      taskConfig: { maxIterations: 100, taskProfile: 'task-default' },
    });

    const sessionA = await sm.create({ model: 'test-model' });
    const sessionB = await sm.create({ model: 'test-model' });

    const tm = sm.getTaskManager()!;
    expect(tm).not.toBeNull();
    await tm.spawnTask('task-a', 'work', { managerAgent: { sessionId: sessionA } });
    await tm.spawnTask('task-b', 'work', { managerAgent: { sessionId: sessionB } });
    await settle(() => tm.activeTasks().length === 2, 'both tasks running');

    expect(sm.deleteSession(sessionA)).toBe(true);

    await settle(() => tm.taskStatus('task-a') === TASK_STATUS.CANCELLED, 'task-a -> CANCELLED');
    // task-b belongs to the surviving session; the cascade must not touch it.
    expect(tm.taskStatus('task-b')).toBe(TASK_STATUS.RUNNING);

    // Clean up so no run promises stay pending. (task-a's cancelled result
    // has no bus to land on -- the session is gone -- and is dropped quietly.)
    tm.interruptTask('task-b');
    await settle(() => tm.activeTasks().length === 0, 'task-b cleanup');
  });
});

// SessionStore tests moved to session-store.test.ts

describe('SessionManager.forkSession', () => {
  let hooks: HookSystem;
  let extensions: ExtensionLoader;
  let toolRegistry: any;
  let seenConfigs: Array<Record<string, unknown>>;
  let buildAgent: (config: Record<string, unknown>) => Promise<any>;

  beforeEach(() => {
    hooks = createHooks();
    toolRegistry = createToolRegistry();
    extensions = new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() });

    seenConfigs = [];
    buildAgent = async (config: Record<string, unknown>) => {
      seenConfigs.push(config);
      return createMockAgent({
        model: (config as any).model || 'test-model',
        hooks,
        toolRegistry,
        sessionId: config.sessionId as string | undefined,
      });
    };
  });

  async function createSourceSession() {
    const sm = await SessionManager.create({
      hooks: hooks as any,
      extensions,
      buildAgent,
      initialConfig: { model: 'test-model', sessionId: 'fork-src' },
    });
    const src = sm.getAgent()!;
    src.addMessage(new Message({ role: 'user', content: 'u1' }));
    src.addMessage(new Message({ role: 'assistant', content: 'a1' }));
    src.addMessage(new Message({ role: 'user', content: 'u2' }));
    src.addMessage(new Message({ role: 'assistant', content: 'a2' }));
    return { sm, src };
  }

  it('branches a new session after visible message #N (bare N) and switches to it', async () => {
    const { sm, src } = await createSourceSession();

    const { sessionId: newId } = await sm.forkSession('fork-src', { cut: { kind: 'index', index: 2 } });

    expect(newId).not.toBe('fork-src');
    expect(sm.sessionId()).toBe(newId);
    const forked = sm.getAgentBySessionId(newId)!;
    expect(forked).toBeDefined();
    expect(forked.getMessages().map((m) => m.content)).toEqual(['u1', 'a1']);
    // Source untouched.
    expect(src.sessionId).toBe('fork-src');
    expect(src.getMessages()).toHaveLength(4);
    expect(sm.sessionCount()).toBe(2);
  });

  it('strips sessionId from the build config so the fork gets a fresh id', async () => {
    const { sm } = await createSourceSession();
    await sm.forkSession('fork-src', { cut: { kind: 'head' } });
    const forkConfig = seenConfigs[seenConfigs.length - 1]!;
    expect(forkConfig.sessionId).toBeUndefined();
  });

  it('a back cut at the deepest boundary branches an empty session', async () => {
    const { sm } = await createSourceSession();
    const { sessionId: newId, branchAfter } = await sm.forkSession('fork-src', { cut: { kind: 'back', messages: 4 } });
    const forked = sm.getAgentBySessionId(newId)!;
    // All four visible messages dropped: nothing is kept, branchAfter is honest.
    expect(forked.getMessages()).toHaveLength(0);
    expect(branchAfter).toBeNull();
  });

  it('a forked branch ends at the cut boundary with no stray entries trailing', async () => {
    const { sm } = await createSourceSession();
    const src = sm.getAgent()!;
    // Dangling traffic after the newest visible message of the source.
    src.addMessage(new Message({ role: 'harness', content: 'trailing notice' }));
    src.addMessage(new Message({ role: 'tool', content: 'orphan', toolCallId: 'gone' }));

    const { sessionId: newId } = await sm.forkSession('fork-src', { cut: { kind: 'index', index: 4 } });
    const forked = sm.getAgentBySessionId(newId)!;
    // Kept ends exactly at the addressed message (a2, the newest visible
    // one); the harness notice and the orphan tool result trail the cut and
    // are not seeded into the branch.
    expect(forked.getMessages().map((m) => m.content)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('message-index cuts branch at the addressed boundary; source untouched', async () => {
    const { sm, src } = await createSourceSession();

    const { sessionId: idxId, branchAfter } = await sm.forkSession('fork-src', {
      cut: { kind: 'index', index: 2 },
    });
    expect(branchAfter).toBe(2);
    expect(sm.getAgentBySessionId(idxId)!.getMessages().map((m) => m.content)).toEqual(['u1', 'a1']);

    const { sessionId: backId, branchAfter: backAt } = await sm.forkSession('fork-src', {
      cut: { kind: 'back', messages: 1 },
    });
    expect(backAt).toBe(3);
    expect(sm.getAgentBySessionId(backId)!.getMessages().map((m) => m.content)).toEqual(['u1', 'a1', 'u2']);

    // Both cuts leave the source standing in full.
    expect(src.getMessages()).toHaveLength(4);

    // Out-of-range targets error honestly and branch nothing.
    const countBefore = sm.sessionCount();
    await expect(
      sm.forkSession('fork-src', { cut: { kind: 'index', index: 9 } }),
    ).rejects.toThrow('past the newest');
    await expect(
      sm.forkSession('fork-src', { cut: { kind: 'index', index: 0 } }),
    ).rejects.toThrow('at least 1');
    expect(sm.sessionCount()).toBe(countBefore);
  });

  it('the injected fork seam forks through the manager (chainable)', async () => {
    const { sm, src } = await createSourceSession();
    expect(typeof src.forkSession).toBe('function');

    const { sessionId: firstId } = await src.forkSession!({ cut: { kind: 'index', index: 2 } });
    const first = sm.getAgentBySessionId(firstId)!;
    expect(first.getMessages().map((m) => m.content)).toEqual(['u1', 'a1']);

    // Fork the fork: back past its only visible turn removes everything.
    const { sessionId: secondId } = await first.forkSession!({ cut: { kind: 'back', messages: 2 } });
    expect(sm.getAgentBySessionId(secondId)!.getMessages()).toHaveLength(0);
  });

  it('rejects an unknown source session', async () => {
    const { sm } = await createSourceSession();
    await expect(sm.forkSession('nope', { cut: { kind: 'head' } })).rejects.toThrow(
      'Cannot fork unknown session',
    );
  });

  it('rejects while the source session is running (direct-call guard)', async () => {
    // UI servers (webui ws layer) fork around the command bus, so the bus's
    // mutatesSession guard never runs; forkSession guards itself.
    const { sm } = await createSourceSession();
    sm.getBus('fork-src')!.isRunning = true;
    await expect(
      sm.forkSession('fork-src', { cut: { kind: 'head' } }),
    ).rejects.toThrow('while the session is running');
  });

  it('SESSION_CREATE sees the fork as the current session (mirrors create)', async () => {
    const { sm } = await createSourceSession();
    const seen: Array<string | null> = [];
    hooks.on(HOOKS.SESSION_CREATE, () => {
      seen.push(sm.sessionId());
    });

    const { sessionId: newId } = await sm.forkSession('fork-src', { cut: { kind: 'head' } });
    expect(seen).toEqual([newId]);
  });

  it('fires SESSION_SWAP with the source as oldAgent', async () => {
    const { sm, src } = await createSourceSession();
    const swaps: Array<{ oldAgent?: AgentLike; newAgent?: AgentLike }> = [];
    hooks.on(HOOKS.SESSION_SWAP, (p: { oldAgent?: AgentLike; newAgent?: AgentLike }) => {
      swaps.push(p);
    });

    const { sessionId: newId } = await sm.forkSession('fork-src', { cut: { kind: 'head' } });
    // Swap notify is fire-and-forget; let it settle.
    await settle(() => swaps.length > 0, 'SESSION_SWAP to fire');
    expect(swaps).toHaveLength(1);
    expect(swaps[0]!.oldAgent).toBe(src);
    expect(swaps[0]!.newAgent!.sessionId).toBe(newId);
  });

  describe('newSession', () => {
    it('creates an empty session, switches current, strips sessionId, and leaves the source untouched', async () => {
      const { sm, src } = await createSourceSession();

      const { sessionId: newId } = await sm.newSession('fork-src');

      expect(newId).not.toBe('fork-src');
      expect(sm.sessionId()).toBe(newId);
      const created = sm.getAgentBySessionId(newId)!;
      expect(created).toBeDefined();
      expect(created.getMessages()).toHaveLength(0);
      expect(src.getMessages()).toHaveLength(4);
      expect(sm.sessionCount()).toBe(2);
      expect(seenConfigs[seenConfigs.length - 1]!.sessionId).toBeUndefined();
    });

    it('is injected on the agent as the newSession seam', async () => {
      const { sm, src } = await createSourceSession();
      expect(typeof src.newSession).toBe('function');
      const { sessionId: newId } = await src.newSession!();
      expect(sm.sessionId()).toBe(newId);
      expect(sm.getAgentBySessionId(newId)!.getMessages()).toHaveLength(0);
    });

    it('rejects unknown and running source sessions', async () => {
      const { sm } = await createSourceSession();
      await expect(sm.newSession('nope')).rejects.toThrow(
        'Cannot create a new session from unknown session',
      );
      sm.getBus('fork-src')!.isRunning = true;
      await expect(sm.newSession('fork-src')).rejects.toThrow(
        'while the session is running',
      );
    });

    it('fires SESSION_CREATE with current on the new session and SESSION_SWAP with the source as oldAgent', async () => {
      const { sm, src } = await createSourceSession();
      const createdSeen: Array<string | null> = [];
      const swaps: Array<{ oldAgent?: AgentLike; newAgent?: AgentLike }> = [];
      hooks.on(HOOKS.SESSION_CREATE, () => {
        createdSeen.push(sm.sessionId());
      });
      hooks.on(HOOKS.SESSION_SWAP, (p: { oldAgent?: AgentLike; newAgent?: AgentLike }) => {
        swaps.push(p);
      });

      const { sessionId: newId } = await sm.newSession('fork-src');
      await settle(() => swaps.length > 0, 'SESSION_SWAP to fire');
      expect(createdSeen).toEqual([newId]);
      expect(swaps).toHaveLength(1);
      expect(swaps[0]!.oldAgent).toBe(src);
      expect(swaps[0]!.newAgent!.sessionId).toBe(newId);
    });
  });
});

describe('SESSION_CREATE fires from the shared build path', () => {
  function countingHooks(): { hooks: HookSystem; fires: string[] } {
    const hooks = createHooks();
    const fires: string[] = [];
    hooks.on(HOOKS.SESSION_CREATE, ({ sessionId }: { sessionId: string }) => {
      fires.push(sessionId);
    });
    return { hooks, fires };
  }

  it('fires exactly once on the static create path', async () => {
    const { hooks, fires } = countingHooks();
    const toolRegistry = createToolRegistry();
    await SessionManager.create({
      hooks: hooks as any,
      extensions: new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() }),
      buildAgent: async () => createMockAgent({ hooks, toolRegistry }),
      initialConfig: {},
    });
    expect(fires.length).toBe(1);
  });

  it('fires exactly once on the instance create path', async () => {
    const { hooks, fires } = countingHooks();
    const toolRegistry = createToolRegistry();
    const manager = new SessionManager({
      hooks: hooks as any,
      extensions: new ExtensionLoader({ hooks, toolRegistry, services: createServiceRegistry(), configRegistry: new ConfigRegistry(), cliSubcommandRegistry: createSubcommandRegistry(), completion: createCompletionService() }),
      buildAgent: async () => createMockAgent({ hooks, toolRegistry }),
    });
    await manager.create({});
    expect(fires.length).toBe(1);
  });
});
