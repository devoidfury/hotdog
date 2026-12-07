// Tests for the core Agent class — full end-to-end agent loop.

import { Agent } from '../../src/core/agent.ts';
import { HOOKS, createHooks } from '../../src/core/hooks.ts';
import { ACTIONS } from '../../src/core/commands.ts';
import { createToolRegistry } from '../../src/core/extensions/tool-registry.ts';
import { Message } from '../../src/core/context/message.ts';
import { AgentError, ConfigError, LlmError } from '../../src/core/error.ts';
import type { LlmClient } from '../../src/core/llm-client/client.ts';
import type { OutputEvent, SessionStateEvent } from '../../src/core/context/output.ts';
import { OUTPUT_EVENT } from '../../src/core/context/output.ts';
import { describe, it, expect } from 'bun:test';
import {
  MockLLMClient,
  MockTool,
  buildStreamResponse,
  simpleTool,
  validatedTool,
  failingTool,
  createFixture,
} from '../helpers.ts';
import { expectCompletion, expectToolReturn } from '../test-helpers.ts';
import { toolContentText } from '../../src/utils/tool-content.ts';

/** Display text of a stored tool-message content (part or harness string). */
function text(content: string | Array<unknown> | null | undefined): string {
  return toolContentText(content);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('Agent — end-to-end loop', () => {
  // ── Text-only response ─────────────────────────────────────────────────────

  it('should return text response when LLM returns only content', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [[
        { type: 'content', content: 'Hello! I am an AI assistant.' },
        { type: 'usage', data: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } },
      ]],
    });

    const { agent } = createFixture({ mockLLM });

    const result = await agent.run('Hi');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Hello! I am an AI assistant.');
    expect(mockLLM.callCount).toBe(1);

    // Verify conversation history was recorded
    const ctx = agent.context.log.getAll();
    expect(ctx).toHaveLength(2);
    expect(ctx[0]!.role).toBe('user');
    expect(ctx[1]!.role).toBe('assistant');
    // Model output is tagged so provenance survives persistence/replay.
    expect(ctx[1]!.source).toBe('model');
  });

  it('should handle reasoning content alongside text', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [[
        { type: 'reasoning', content: 'I need to think about this carefully.' },
        { type: 'content', content: 'Here is my answer.' },
        { type: 'usage', data: { prompt_tokens: 5, completion_tokens: 20, total_tokens: 25 } },
      ]],
    });

    const { agent } = createFixture({ mockLLM });

    const result = await agent.run('Think step by step');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Here is my answer.');
    expect(agent.context.log.at(1)!.reasoningContent).toBe('I need to think about this carefully.');
  });

  it('run() with harness source creates a harness-role message', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [[
        { type: 'content', content: 'ok' },
        { type: 'usage', data: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]],
    });

    const { agent } = createFixture({ mockLLM });

    await agent.run('[Task t1 completed]\ndone', undefined, { source: 'harness' });

    const harnessMsg = agent.context.log.getAll().find((m) => m.role === 'harness');
    expect(harnessMsg).toBeTruthy();
    expect(harnessMsg!.source).toBe('harness');

    // Without opts the message is plain user input.
    await agent.run('plain user input');
    const plainMsg = agent.context.log.getAll().filter((m) => m.role === 'user').at(-1);
    expect(plainMsg!.source).toBe('user');
  });

  // ── Single tool call ───────────────────────────────────────────────────────

  it('should execute a single tool call and return result to LLM', async () => {
    const tool = simpleTool('calculator', '42');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Let me calculate that.',
          toolCalls: [{ index: 0, name: 'calculator', arguments: '{"expr":"2+2"}', id: 'call_calc_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 },
        }),
        buildStreamResponse({
          content: 'The answer is 42.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('calculator', tool);

    const result = await agent.run('What is 2+2?');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('The answer is 42.');
    expect(tool.executeCount).toBe(1);
    expect(tool.lastInput).toBe('{"expr":"2+2"}');
    expect(mockLLM.callCount).toBe(2);

    // Verify tool call and result are in conversation history
    const ctx = agent.context.log.getAll();
    const assistantMsg = ctx.find(m => m.role === 'assistant' && m.toolCalls);
    const toolMsg = ctx.find(m => m.role === 'tool');
    expect(assistantMsg).toBeTruthy();
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('42');
  });

  it('should fire CONTEXT_MESSAGE once per context message, including tool results', async () => {
    const tool = simpleTool('calculator', '42');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Let me calculate that.',
          toolCalls: [{ index: 0, name: 'calculator', arguments: '{"expr":"2+2"}', id: 'call_calc_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 },
        }),
        buildStreamResponse({
          content: 'The answer is 42.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { hooks, toolRegistry, agent } = createFixture({ mockLLM });
    toolRegistry.register('calculator', tool);

    const logged: Array<{ role: string; content: string }> = [];
    hooks.on(HOOKS.CONTEXT_MESSAGE, ({ message }) => {
      logged.push({ role: message.role ?? "", content: text(message.content) });
    });

    await agent.run('What is 2+2?');

    const roles = logged.map(m => m.role);
    // Tool results must reach the hook (session log writes them to jsonl)
    expect(roles).toContain('tool');
    const toolEntry = logged.find(m => m.role === 'tool')!;
    expect(toolEntry.content).toContain('42');
    // Each message is notified exactly once -- no duplicates
    expect(roles.filter(r => r === 'user')).toHaveLength(1);
    expect(roles.filter(r => r === 'assistant')).toHaveLength(2);
    expect(roles.filter(r => r === 'tool')).toHaveLength(1);
  });

  // ── Multiple tool calls in one turn ────────────────────────────────────────

  it('should execute multiple parallel tool calls from one LLM response', async () => {
    const readTool = simpleTool('read_file', 'file contents');
    const grepTool = simpleTool('grep', 'search results');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'I will search and read simultaneously.',
          toolCalls: [
            { index: 0, name: 'read_file', arguments: '{"path":"/test.txt"}', id: 'call_read_1' },
            { index: 1, name: 'grep', arguments: '{"pattern":"test"}', id: 'call_grep_1' },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
        }),
        buildStreamResponse({
          content: 'Both operations completed.',
          usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('read_file', readTool);
    toolRegistry.register('grep', grepTool);

    const result = await agent.run('Search and read');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Both operations completed.');
    expect(readTool.executeCount).toBe(1);
    expect(grepTool.executeCount).toBe(1);
    expect(mockLLM.callCount).toBe(2);

    // Verify both tools were called and results recorded
    const ctx = agent.context.log.getAll();
    const assistantMsg = ctx.find(m => m.role === 'assistant' && m.toolCalls);
    expect(assistantMsg).toBeTruthy();
    expect((assistantMsg!.toolCalls as Array<unknown>).length).toBe(2);
    const toolMsgs = ctx.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
  });

  // ── Tool validation error ─────────────────────────────────────────────────

  it('should return validation error when tool input fails schema validation', async () => {
    const tool = validatedTool('greet', {
      properties: { name: { type: 'string', description: 'Name to greet' } },
      required: ['name'],
    }, async (input) => `Hello ${(input as { name?: string })?.name}!`);

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Let me greet someone.',
          toolCalls: [{ index: 0, name: 'greet', arguments: '{}', id: 'call_greet_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        buildStreamResponse({
          content: 'The validation failed as expected.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('greet', tool);

    const result = await agent.run('Greet someone');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('The validation failed as expected.');
    expect(tool.executeCount).toBe(0); // tool was NOT executed
    expect(mockLLM.callCount).toBe(2);

    // Verify validation error was recorded
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('validation');
  });

  // ── Unknown tool ─────────────────────────────────────────────────────────

  it('should handle unknown tool calls gracefully', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'I will use a tool.',
          toolCalls: [{ index: 0, name: 'nonexistent_tool', arguments: '{}', id: 'call_unknown_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        buildStreamResponse({
          content: 'The tool was not found.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { agent } = createFixture({ mockLLM });

    const result = await agent.run('Use a tool');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('The tool was not found.');
    expect(mockLLM.callCount).toBe(2);

    // Verify error was recorded. The defs check (getToolDefs) catches names
    // the agent was never offered, so the message is "not available" rather
    // than the old registry-lookup "Unknown tool".
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('not available');
  });

  it('applies every PROVIDER_REQUEST patch, not just the last handler', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: 'ok', usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('probe_tool', simpleTool('probe_tool', 'probe result'));

    // Two handlers patching different fields: a last-whole-object-wins read
    // used to drop the first one's toolDefs the moment the second returned.
    hooks.on(HOOKS.PROVIDER_REQUEST, ({ toolDefs }) => ({
      toolDefs: toolDefs.filter(d => d.function.name !== 'probe_tool'),
    }));
    hooks.on(HOOKS.PROVIDER_REQUEST, ({ messages }) => ({
      messages: [...messages, new Message({ role: 'user', content: 'injected note' })],
    }));

    await agent.run('Hi');

    const offered = (mockLLM.lastToolDefs || []).map(d => (d.function as { name: string }).name);
    expect(offered).not.toContain('probe_tool');
    const sent = (mockLLM.lastMessages || []) as Array<{ content?: string }>;
    expect(sent.some(m => m.content === 'injected note')).toBe(true);
  });

  it('should use the model-visible tool defs for availability (PROVIDER_REQUEST can narrow them)', async () => {
    const tool = simpleTool('secret_tool', 'secret result');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Using a tool.',
          toolCalls: [{ index: 0, name: 'secret_tool', arguments: '{}', id: 'call_secret_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        buildStreamResponse({
          content: 'Tool not available.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('secret_tool', tool);

    // A provider-layer hook hides the tool from the request the model sees.
    // Availability must track what the model was offered, not the registry.
    hooks.on(HOOKS.PROVIDER_REQUEST, ({ toolDefs }) => ({
      toolDefs: toolDefs.filter(d => d.function.name !== 'secret_tool'),
    }));

    const result = await agent.run('Use the tool');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Tool not available.');
    expect(tool.executeCount).toBe(0);
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('not available');
  });

  // ── Tool execution error ──────────────────────────────────────────────────

  it('should handle tool execution errors gracefully', async () => {
    const tool = failingTool('crash', 'disk full');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'I will try to use the tool.',
          toolCalls: [{ index: 0, name: 'crash', arguments: '{}', id: 'call_crash_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        buildStreamResponse({
          content: 'The tool reported an error.',
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('crash', tool);

    const result = await agent.run('Use the tool');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('The tool reported an error.');
    expect(tool.executeCount).toBe(1);

    // Verify error was recorded
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('Error executing');
  });

  // ── Wait tool (yield control) ─────────────────────────────────────────────

  it('should stop agent loop when wait tool is called', async () => {
    const { ToolResult } = await import('../../src/core/extensions/tool-utils.ts');
    const waitTool = new MockTool({
      name: 'wait',
      execute: async () => ToolResult.stop('nothing to do'),
    });

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Done, yielding control.',
          toolCalls: [{ index: 0, name: 'wait', arguments: '{}', id: 'call_wait_1' }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('wait', waitTool);

    // Should return early without a second LLM call
    const result = await agent.run('Do work then wait');

    const toolReturn = expectToolReturn(result);
    expect(toolReturn.outcome).toBe('return');
    expect(mockLLM.callCount).toBe(1); // only one LLM call
    expect(waitTool.executeCount).toBe(1);
  });

  // ── Tool whitelist enforcement ───────────────────────────────────────────

  it('should block tools not in the whitelist', async () => {
    const allowedTool = simpleTool('allowed_tool', 'allowed result');
    const blockedTool = simpleTool('blocked_tool', 'blocked result');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Using tools.',
          toolCalls: [
            { index: 0, name: 'allowed_tool', arguments: '{}', id: 'call_allowed_1' },
            { index: 1, name: 'blocked_tool', arguments: '{}', id: 'call_blocked_1' },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 },
        }),
        buildStreamResponse({
          content: 'One tool was blocked.',
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({
      mockLLM,
      toolWhitelist: ['allowed_tool'],
    });
    toolRegistry.register('allowed_tool', allowedTool);
    toolRegistry.register('blocked_tool', blockedTool);

    const result = await agent.run('Use tools');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('One tool was blocked.');
    expect(allowedTool.executeCount).toBe(1);
    expect(blockedTool.executeCount).toBe(0);

    // Verify whitelist enforcement
    const ctx = agent.context.log.getAll();
    const allowedResult = ctx.find(m => m.role === 'tool' && text(m.content).includes('allowed result'));
    const blockedResult = ctx.find(m => m.role === 'tool' && text(m.content).includes('not available'));
    expect(allowedResult).toBeTruthy();
    expect(blockedResult).toBeTruthy();
  });

  // ── Cancellation during streaming ─────────────────────────────────────────

  it('should abort when cancelled during LLM streaming', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        // Generator that yields one event then hangs
        (async function* () {
          yield { type: 'content', content: 'Starting...' };
          // Simulate a long stream — yield nothing, test cancels
          await new Promise(() => {}); // never resolves
        })() as unknown as Record<string, unknown>[],
      ],
      cancelable: true,
    });

    const { agent } = createFixture({ mockLLM });

    // Run and cancel concurrently
    const runPromise = agent.run('Cancel me');
    await Promise.resolve(); // let the run start
    agent.cancel();

    await expect(runPromise).rejects.toThrow('cancelled');
  });

  it('should abort when abortSignal is fired during streaming', async () => {
    const abortController = new AbortController();

    const mockLLM = new MockLLMClient({
      responseSequences: [
        (async function* () {
          yield { type: 'content', content: 'Starting...' };
          await new Promise(() => {}); // never resolves
        })() as unknown as Record<string, unknown>[],
      ],
      cancelable: true,
    });

    const { agent } = createFixture({
      mockLLM,
      abortSignal: abortController.signal,
    });

    const runPromise = agent.run('Abort me');
    await Promise.resolve();
    abortController.abort();

    await expect(runPromise).rejects.toThrow('Agent aborted');
  });

  // ── Hook integration ──────────────────────────────────────────────────────

  it('should fire PROVIDER_REQUEST hook before each LLM call', async () => {
    const tool = simpleTool('hook_test_tool', 'hook result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        // First LLM call: returns a tool call → triggers second LLM call
        buildStreamResponse({
          content: 'Calling tool.',
          toolCalls: [{ index: 0, name: 'hook_test_tool', arguments: '{}', id: 'call_hook_1' }],
          usage: { total_tokens: 10 },
        }),
        // Second LLM call: returns final text
        buildStreamResponse({ content: 'Second response', usage: { total_tokens: 20 } }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('hook_test_tool', tool);
    const requestHookCalls: string[] = [];

    hooks.on(HOOKS.PROVIDER_REQUEST, (data: { modelConfig?: { name?: string }; agent?: { model: string } }) => {
      requestHookCalls.push(data.modelConfig?.name || data.agent!.model);
    });

    await agent.run('Hi');

    expect(requestHookCalls.length).toBe(2);
    expect(requestHookCalls[0]).toBe('test-model');
    expect(requestHookCalls[1]).toBe('test-model');
  });

  it('should fire PROVIDER_RESPONSE hook after each LLM call', async () => {
    const tool = simpleTool('hook_test_tool', 'hook result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        // First LLM call: returns a tool call → triggers second LLM call
        buildStreamResponse({
          content: 'First',
          toolCalls: [{ index: 0, name: 'hook_test_tool', arguments: '{}', id: 'call_hook_1' }],
          usage: { total_tokens: 10 },
        }),
        // Second LLM call: returns final text
        buildStreamResponse({ content: 'Second', usage: { total_tokens: 20 } }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('hook_test_tool', tool);
    const responseHookCalls: string[] = [];

    hooks.on(HOOKS.PROVIDER_RESPONSE, (data) => {
      const response = data.response as { fullText: string };
      responseHookCalls.push(response.fullText);
    });

    await agent.run('Hi');

    expect(responseHookCalls.length).toBe(2);
    expect(responseHookCalls[0]).toBe('First');
    expect(responseHookCalls[1]).toBe('Second');
  });

  it('should fire TURN_START and TURN_END hooks', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: 'Turn 1', usage: { total_tokens: 10 } }),
      ],
    });

    const { agent, hooks } = createFixture({ mockLLM });
    const turnEvents: Array<{ type: string; index?: number; stopped?: boolean }> = [];

    hooks.on(HOOKS.TURN_START, (data: { turnIndex: number }) => {
      turnEvents.push({ type: 'start', index: data.turnIndex });
    });

    hooks.on(HOOKS.TURN_END, (data: { turnIndex: number; stopped: boolean }) => {
      turnEvents.push({ type: 'end', index: data.turnIndex, stopped: data.stopped });
    });

    await agent.run('Hi');

    expect(turnEvents.length).toBe(2);
    expect(turnEvents[0]!.type).toBe('start');
    expect(turnEvents[0]!.index).toBeGreaterThan(0);
    expect(turnEvents[1]!.type).toBe('end');
    expect(turnEvents[1]!.index).toBe(turnEvents[0]!.index);
    expect(turnEvents[1]!.stopped).toBe(true);
  });

  it('should allow CONTEXT hook to modify messages before LLM call', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: 'Response', usage: { total_tokens: 10 } }),
      ],
    });

    const { agent, hooks } = createFixture({ mockLLM });

    hooks.on(HOOKS.CONTEXT, ({ messages }: { messages: Message[] }) => {
      // Add a system instruction before each LLM call
      return {
        messages: [
          new Message({ role: 'system', content: 'Be concise.' }),
          ...messages,
        ],
      };
    });

    await agent.run('Hi');

    expect(mockLLM.lastMessages![0] as Message).toHaveProperty('role', 'system');
    expect((mockLLM.lastMessages![0] as Message).content).toBe('Be concise.');
  });

  it('should fire TOOL_CALL gate hook and allow blocking/modifying', async () => {
    const tool = simpleTool('sensitive_tool', 'sensitive data');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Using tool.',
          toolCalls: [{ index: 0, name: 'sensitive_tool', arguments: '{}', id: 'call_sensitive_1' }],
          usage: { total_tokens: 20 },
        }),
        buildStreamResponse({
          content: 'Tool blocked by gate.',
          usage: { total_tokens: 30 },
        }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('sensitive_tool', tool);

    // Block the tool via gate hook
    hooks.on(HOOKS.TOOL_CALL, ({ toolName }: { toolName: string }) => {
      if (toolName === 'sensitive_tool') {
        return { action: 'block', result: 'Blocked: sensitive tool not allowed' };
      }
      return { action: 'continue' };
    });

    const result = await agent.run('Access sensitive data');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Tool blocked by gate.');
    expect(tool.executeCount).toBe(0); // tool was NOT executed

    // Verify blocked result was recorded
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('Blocked');
  });

  it('should fire TOOL_RESULT hook and allow modifying result', async () => {
    const tool = simpleTool('modify_tool', 'original result');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: 'Using tool.',
          toolCalls: [{ index: 0, name: 'modify_tool', arguments: '{}', id: 'call_modify_1' }],
          usage: { total_tokens: 20 },
        }),
        buildStreamResponse({
          content: 'Modified result received.',
          usage: { total_tokens: 30 },
        }),
      ],
    });

    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('modify_tool', tool);

    // Modify the tool result
    hooks.on(HOOKS.TOOL_RESULT, ({ result }: { result: unknown }) => {
      return { result: `[MODIFIED] ${result}` };
    });

    const result = await agent.run('Modify result');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Modified result received.');
    expect(tool.executeCount).toBe(1);

    // Verify modified result was recorded
    const toolMsg = agent.context.log.getAll().find(m => m.role === 'tool');
    expect(toolMsg).toBeTruthy();
    expect(text(toolMsg!.content)).toContain('MODIFIED');
  });

  // ── Max iterations ───────────────────────────────────────────────────────

  it('should throw when max iterations reached', async () => {
    // Produce tool calls forever so the agent loops indefinitely
    const tool = simpleTool('looper', 'loop result');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({
          content: '',
          toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_loop_1' }],
          usage: { total_tokens: 10 },
        }),
        buildStreamResponse({
          content: '',
          toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_loop_2' }],
          usage: { total_tokens: 20 },
        }),
        buildStreamResponse({
          content: '',
          toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_loop_3' }],
          usage: { total_tokens: 30 },
        }),
        buildStreamResponse({
          content: '',
          toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_loop_4' }],
          usage: { total_tokens: 40 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({
      mockLLM,
      maxIterations: 3, // Only 3 iterations allowed
    });
    toolRegistry.register('looper', tool);

    // The capped run gets one extra tools-off wrap-up call (4th); its
    // response carries no text, so the graceful finish declines and the run
    // still fails with MaxIterations.
    await expect(agent.run('Loop')).rejects.toThrow('Max iterations');
    expect(mockLLM.callCount).toBe(4);
    // The wrap-up response's tool calls are never executed.
    expect(tool.executeCount).toBe(3);
  });

  // ── Follow-up queue draining ─────────────────────────────────────────────

  it('should drain follow-up queue at the start of each iteration', async () => {
    const tool = simpleTool('worker', 'work result');

    const mockLLM = new MockLLMClient({
      responseSequences: [
        // First call: tool call
        buildStreamResponse({
          content: '',
          toolCalls: [{ index: 0, name: 'worker', arguments: '{}', id: 'call_work_1' }],
          usage: { total_tokens: 10 },
        }),
        // Second call: responds after follow-up is drained
        buildStreamResponse({
          content: 'Follow-up processed.',
          usage: { total_tokens: 30 },
        }),
      ],
    });

    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    // Queue a follow-up before running
    agent.steer('Follow-up message');

    const result = await agent.run('Do work');

    const completion = expectCompletion(result);
    expect(completion.content).toBe('Follow-up processed.');
    expect(mockLLM.callCount).toBe(2);

    // Context should contain the follow-up user message
    const ctx = agent.context.log.getAll();
    const followUpMsg = ctx.find(m => m.role === 'user' && m.content === 'Follow-up message');
    expect(followUpMsg).toBeTruthy();
  });

  // ── System-notice steering (bus-delivered task completions etc.) ────────

  describe('steered system notices', () => {
    function noticeFixture() {
      const mockLLM = new MockLLMClient({
        responseSequences: [[
          { type: 'content', content: 'ok' },
          { type: 'usage', data: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ]],
      });
      const events: Array<Record<string, unknown>> = [];
      const { agent } = createFixture({
        mockLLM,
        sink: { emit: (e) => { events.push(e as unknown as Record<string, unknown>); } },
      });
      return { agent, events };
    }

    it('reaches context as harness input WITH a transcript echo (queued-path parity)', async () => {
      const { agent, events } = noticeFixture();
      const notice = [
        { type: 'text', text: '## Task t1 completed\n' },
        { type: 'untrusted', text: 'result' },
      ];
      agent.steer(notice, undefined, { source: 'harness', system: true, id: 'q9' });
      await agent.run('go');

      const ctx = agent.context.log.getAll();
      const noticeMsg = ctx.find(m => m.role === 'harness');
      expect(noticeMsg).toBeTruthy();
      expect(noticeMsg!.source).toBe('harness');
      // The manager's ruling: the queued path echoed every completion into the
      // transcript (via run()); a steered one must too, or the live view and
      // the durable log diverge. The echo rides the system tag, not blanket
      // harness-silence.
      const echo = events.find(e => e.type === OUTPUT_EVENT.USER_MESSAGE && String(e.content).includes('## Task t1 completed'));
      expect(echo).toBeTruthy();
    });

    it('an untagged harness steer keeps its silent posture (the /skill body)', async () => {
      const { agent, events } = noticeFixture();
      agent.steer('SKILL BODY', undefined, { source: 'harness' });
      await agent.run('go');

      const ctx = agent.context.log.getAll();
      expect(ctx.find(m => m.role === 'harness')).toBeTruthy();
      const echo = events.find(e => e.type === OUTPUT_EVENT.USER_MESSAGE && String(e.content).includes('SKILL BODY'));
      expect(echo).toBeUndefined();
    });

    it('removeSteering and editSteering refuse a system notice id', () => {
      const { agent } = createFixture({});
      agent.steer('## Task t1 completed\nresult', undefined, { source: 'harness', system: true, id: 'a' });
      agent.steer('plain', undefined, { id: 'b' });
      // The owner's ruling: not cancellable/editable at all -- the refusal
      // holds at the Agent seam even though the id would find the entry.
      expect(agent.removeSteering('a')).toBe(false);
      expect(agent.editSteering('a', 'x')).toBe(false);
      expect(agent.steeringQueue.map(i => i.content)).toEqual(['## Task t1 completed\nresult', 'plain']);
      // An untagged id with the same shape stays addressable.
      expect(agent.removeSteering('b')).toBe(true);
      expect(agent.steeringQueue.map(i => i.content)).toEqual(['## Task t1 completed\nresult']);
    });

    it('the idle-handoff back door carries the tag into the piped re-enqueue', () => {
      // Route (A) of the run-end race: the steer is delivered AFTER the bus
      // run ended, so Agent.steer's idle branch hands it to the bus as a
      // piped turn. The tag must ride that hop too, or the notice re-surfaces
      // as a cancellable queue row (fresh id, edit button and all).
      const { agent } = createFixture({});
      const calls: Array<{ content: unknown; opts?: Record<string, unknown> }> = [];
      agent.enqueueCallback = (content, opts) => {
        calls.push({ content, opts: opts as Record<string, unknown> });
      };
      agent.steer('## Task t1 completed\nresult', undefined, { source: 'harness', system: true, id: 'q1' });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.opts!.piped).toBe(true);
      expect(calls[0]!.opts!.source).toBe('harness');
      expect(calls[0]!.opts!.system).toBe(true);
    });
  });

  // ── Existing tests (preserved) ────────────────────────────────────────────

  describe('context', () => {
    it('should allow clearing context', async () => {
      const { agent } = createFixture({});
      agent.addMessage(new Message({ role: 'user', content: 'hello' }));
      await agent.clearContext();
      expect(agent.context.log.getAll()).toEqual([]);
      expect(agent.iterationCount).toBe(0);
    });

    it('fires CONTEXT_REPLACED when clearing context', async () => {
      const { agent, hooks } = createFixture({});
      agent.addMessage(new Message({ role: 'user', content: 'old message' }));
      agent.addMessage(new Message({ role: 'assistant', content: 'old response' }));

      const hookCalls: Array<{ oldContext: Message[]; newContext: Message[] }> = [];
      hooks.on(HOOKS.CONTEXT_REPLACED, (data: { oldContext: Message[]; newContext: Message[] }) => {
        hookCalls.push({ oldContext: data.oldContext, newContext: data.newContext });
      });

      await agent.clearContext();

      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0]!.oldContext).toHaveLength(2);
      expect(hookCalls[0]!.oldContext[0]!.content).toBe('old message');
      expect(hookCalls[0]!.newContext).toEqual([]);
    });
  });

  describe('executeCommand', () => {
    it('should handle clear command', async () => {
      const { agent } = createFixture({});
      agent.addMessage(new Message({ role: 'user', content: 'hello' }));
      const result = await agent.executeCommand({ type: 'clear', value: null });
      expect(result).toEqual({ action: ACTIONS.DISPLAY, content: 'Context cleared.' });
      expect(agent.context.log.getAll()).toEqual([]);
    });

    it('should handle reasoning command to set effort', async () => {
      const { agent } = createFixture({});
      const result = await agent.executeCommand({ type: 'reasoning', value: 'high' });
      expect(result).toEqual({ action: ACTIONS.DISPLAY, content: 'Reasoning effort set to: high' });
      expect(agent.reasoningEffort).toBe('high');
    });

    it('should delegate to hooks for custom commands', async () => {
      const { agent, hooks } = createFixture({});
      hooks.on(HOOKS.COMMAND_DISPATCH, () => ({ content: 'custom handled' }));
      const result = await agent.executeCommand({ type: 'custom', value: null });
      expect(result).toEqual({ content: 'custom handled' });
    });

    it('should return error for unknown commands', async () => {
      const { agent } = createFixture({});
      const result = await agent.executeCommand({ type: 'unknown-cmd', value: null });
      expect(result).toEqual({ action: ACTIONS.ERROR, error: 'Unknown command: unknown-cmd' });
    });

    it('should fall through to command registry', async () => {
      const { agent } = createFixture({});
      const registry = agent.commandRegistry;
      registry.register('test-cmd', { handler: async () => ({ content: 'registered' }) });
      const result = await agent.executeCommand({ type: 'test-cmd', value: '' });
      expect((result as any).content).toBe('registered');
    });
  });

  describe('SYSTEM_PROMPT_BUILD hook', () => {
    it('should call SYSTEM_PROMPT_BUILD handlers and collect returned chunks', async () => {
      const { agent, hooks } = createFixture({});
      hooks.on(HOOKS.SYSTEM_PROMPT_BUILD, async () => {
        return { name: 'test-chunk', priority: 500, content: '\n# Test Chunk' };
      });

      await agent.ensureSystemPrompt();
      expect(agent.context.getSystemPrompt()).toContain('Test Chunk');
    });

    it('clears the cached system prompt on model change and rebuilds with the new model', async () => {
      const { agent, hooks } = createFixture({});
      // Simulate an environment chunk that bakes the model name into the prompt
      hooks.on(HOOKS.SYSTEM_PROMPT_BUILD, async ({ agent: a }: { agent: unknown }) => {
        return { name: 'env-chunk', priority: 100, content: `Harness model: ${(a as { model: string }).model}` };
      });

      await agent.ensureSystemPrompt();
      expect(agent.context.getSystemPrompt()).toContain('Harness model: test-model');

      agent.model = 'replaced-model';
      // The cached prompt must be invalidated on model change
      expect(agent.context.getSystemPrompt()).toBeNull();

      await agent.ensureSystemPrompt();
      expect(agent.context.getSystemPrompt()).toContain('Harness model: replaced-model');
    });

    it('rebuilds the system prompt before the next request after a mid-run model switch', async () => {
      // Regression: /model during a run is allowed (the bus mid-turn guard
      // covers Clear/Undo/Rewind/Fork only) and the model setter clears the
      // cached prompt. run() builds the prompt once per turn, so without the
      // #prepareIteration backstop every remaining request of the turn went
      // out with no system message at all.
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'flip', arguments: '{}', id: 'call_1' }], usage: { total_tokens: 5 } }),
          buildStreamResponse({ content: 'done', usage: { total_tokens: 6 } }),
        ],
      });
      const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
      // Bake the model name into the prompt so the rebuilt message is identifiable.
      hooks.on(HOOKS.SYSTEM_PROMPT_BUILD, async ({ agent: a }: { agent: unknown }) => {
        return { name: 'env-chunk', priority: 100, content: `Harness model: ${(a as { model: string }).model}` };
      });
      const flip = simpleTool('flip');
      flip.execute = async () => {
        agent.model = 'mid-run-model'; // what /model does mid-turn
        return 'flipped';
      };
      toolRegistry.register('flip', flip);

      await agent.run('go');

      expect(mockLLM.callCount).toBe(2);
      const second = mockLLM.lastMessages as Message[];
      expect(second[0]!.role).toBe('system');
      expect(second[0]!.content).toContain('Harness model: mid-run-model');
    });
  });

// resolveModelConfig tests moved to providers.test.ts

  // Tool execution error handling is covered in tool-executor.test.ts

  describe('invalid tool name handling', () => {
    it.each([
      { name: '', desc: 'empty' },
      { name: '  ', desc: 'whitespace' },
      { name: null as unknown as string, desc: 'null' },
    ])('should reject tool call with %s name', async ({ name }) => {
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({
            content: '',
            toolCalls: [{ index: 0, name, arguments: '{}', id: 'call_1' }],
            usage: { total_tokens: 10 },
          }),
          buildStreamResponse({ content: 'Error handled', usage: { total_tokens: 5 } }),
        ],
      });
      const { agent } = createFixture({ mockLLM });
      const result = await agent.run('test');
      expect((result as any)?.content).toBe('Error handled');
      const msgs = agent.context.log.getAll();
      expect(msgs.some(m => m.role === 'tool' && text(m.content).includes('missing a valid name'))).toBe(true);
    });
  });

  describe('getTokenUsage', () => {
    it('returns usage object after run', async () => {
      const mockLLM = new MockLLMClient({
        responseSequences: [[
          { type: 'content', content: 'Hello' },
          { type: 'usage', data: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } },
        ]],
      });
      const { agent } = createFixture({ mockLLM });
      await agent.run('test');
      const usage = agent.context.getTokenUsage();
      expect(usage.sessionPromptTokens).toBe(5);
      expect(usage.sessionCompletionTokens).toBe(10);
      expect(usage.sessionTotalTokens).toBe(15);
    });
  });

  describe('required config keys (no runtime fallbacks)', () => {
    function buildAgent(config: Record<string, unknown> | undefined): Agent {
      return new Agent({
        hooks: createHooks(),
        toolRegistry: createToolRegistry(),
        llmClient: new MockLLMClient() as unknown as LlmClient,
        model: 'test-model',
        maxIterations: 10,
        contextLimit: 128000,
        config,
      });
    }

    it('throws ConfigError when maxToolCallsPerIteration is missing', () => {
      expect(() => buildAgent({ maxRetries: 5, toolRetryDelay: 1 })).toThrow(
        "Missing required configuration: 'maxToolCallsPerIteration'",
      );
    });

    it('throws ConfigError when maxRetries is missing', () => {
      expect(() => buildAgent({ maxToolCallsPerIteration: 10, toolRetryDelay: 1 })).toThrow(
        "Missing required configuration: 'maxRetries'",
      );
    });

    it('throws ConfigError when toolRetryDelay is missing', () => {
      expect(() => buildAgent({ maxToolCallsPerIteration: 10, maxRetries: 5 })).toThrow(
        "Missing required configuration: 'toolRetryDelay'",
      );
    });

    it('throws ConfigError when maxEmptyRetries is missing', () => {
      expect(() =>
        buildAgent({ maxToolCallsPerIteration: 10, maxRetries: 5, toolRetryDelay: 1 }),
      ).toThrow("Missing required configuration: 'maxEmptyRetries'");
    });

    it('throws ConfigError when no config is provided', () => {
      expect(() => buildAgent(undefined)).toThrow(ConfigError);
    });

    it('accepts an agent built with all keys present', () => {
      const agent = buildAgent({ maxToolCallsPerIteration: 10, maxRetries: 5, toolRetryDelay: 1, maxEmptyRetries: 1 });
      expect(agent.maxToolCallsPerIteration).toBe(10);
    });
  });

  describe('model resolution (no built-in default)', () => {
    function buildAgentWithModel(model: unknown): Agent {
      return new Agent({
        hooks: createHooks(),
        toolRegistry: createToolRegistry(),
        llmClient: new MockLLMClient() as unknown as LlmClient,
        model: model as string,
        maxIterations: 10,
        contextLimit: 128000,
        config: { maxToolCallsPerIteration: 10, maxRetries: 5, toolRetryDelay: 1, maxEmptyRetries: 1 },
      });
    }

    it('throws a ConfigError when the model is an empty string', () => {
      expect(() => buildAgentWithModel('')).toThrow(ConfigError);
      expect(() => buildAgentWithModel('')).toThrow(/No model configured/);
    });

    it('throws a ConfigError when the model is null (nothing in the resolution chain)', () => {
      // The resolution layer can pass null through when no layer (CLI,
      // profile, env, config, provider) supplies a model.
      expect(() => buildAgentWithModel(null)).toThrow(ConfigError);
      expect(() => buildAgentWithModel(null)).toThrow(/No model configured/);
    });

    it('throws a ConfigError when the model is whitespace-only', () => {
      expect(() => buildAgentWithModel('   ')).toThrow(/No model configured/);
    });

    it('accepts a valid model', () => {
      const agent = buildAgentWithModel('test-model');
      expect(agent.model).toBe('test-model');
    });
  });

  describe('maxToolCallsPerIteration', () => {
    it('skips tool calls exceeding maxToolCallsPerIteration limit', async () => {
      const tool1 = simpleTool('tool1', 'result1');
      const tool2 = simpleTool('tool2', 'result2');
      const tool3 = simpleTool('tool3', 'result3');

      const mockLLM = new MockLLMClient({
        responseSequences: [
          // First call: 3 tool calls but limit is 2
          buildStreamResponse({
            content: '',
            toolCalls: [
              { index: 0, name: 'tool1', arguments: '{}', id: 'call_1' },
              { index: 1, name: 'tool2', arguments: '{}', id: 'call_2' },
              { index: 2, name: 'tool3', arguments: '{}', id: 'call_3' },
            ],
            usage: { total_tokens: 10 },
          }),
          // Second call: final response
          buildStreamResponse({ content: 'Done', usage: { total_tokens: 20 } }),
        ],
      });

      const { agent, toolRegistry } = createFixture({ mockLLM, maxIterations: 5 });
      agent.maxToolCallsPerIteration = 2;
      toolRegistry.register('tool1', tool1);
      toolRegistry.register('tool2', tool2);
      toolRegistry.register('tool3', tool3);

      await agent.run('test');

      expect(tool1.executeCount).toBe(1);
      expect(tool2.executeCount).toBe(1);
      expect(tool3.executeCount).toBe(0); // skipped

      // Context should contain skipped tool result
      const ctx = agent.context.log.getAll();
      const skippedResult = ctx.find(m =>
        m.role === 'tool' &&
        text(m.content).includes('Skipped due to maxToolCallsPerIteration')
      );
      expect(skippedResult).toBeTruthy();
    });
  });

  describe('streaming_reasoning_chunk output', () => {
    it('emits streaming_reasoning_chunk when stream is enabled', async () => {
      const events: OutputEvent[] = [];
      const sink = { emit: (e: OutputEvent) => events.push(e) };
      const mockLLM = new MockLLMClient({
        responseSequences: [[
          { type: 'reasoning', content: 'Thinking...' },
          { type: 'content', content: 'Answer' },
          { type: 'usage', data: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } },
        ]],
      });
      const { agent } = createFixture({ mockLLM, sink });

      await agent.run('test');

      // OUTPUT_EVENT.STREAMING_REASONING_CHUNK is the numeric type
      const reasoningEvents = events.filter(e => e.type === OUTPUT_EVENT.STREAMING_REASONING_CHUNK);
      expect(reasoningEvents.length).toBeGreaterThan(0);
      expect(reasoningEvents[0]?.content).toBe('Thinking...');
    });
  });

  describe('replaceContext', () => {
    it('replaces context and fires CONTEXT_REPLACED hook', async () => {
      const { agent, hooks } = createFixture({});
      agent.addMessage(new Message({ role: 'user', content: 'old message' }));
      agent.addMessage(new Message({ role: 'assistant', content: 'old response' }));

      const hookCalls: Array<{ oldContext: Message[]; newContext: Message[] }> = [];
      hooks.on(HOOKS.CONTEXT_REPLACED, (data: { oldContext: Message[]; newContext: Message[] }) => {
        hookCalls.push({ oldContext: data.oldContext, newContext: data.newContext });
      });

      const newContext = [
        new Message({ role: 'user', content: 'compacted message' }),
      ];
      agent.replaceContext(newContext);

      expect(agent.context.log.getAll()).toEqual(newContext);
      expect(hookCalls).toHaveLength(1);
      expect(hookCalls[0]!.oldContext).toHaveLength(2);
      expect(hookCalls[0]!.newContext).toEqual(newContext);
    });
  });

  describe('isRestoring', () => {
    it('fires SESSION_RESTORE_ACTIVE hook when changed', async () => {
      const { agent, hooks } = createFixture({});
      const hookCalls: boolean[] = [];
      hooks.on(HOOKS.SESSION_RESTORE_ACTIVE, (data: { isRestoring: boolean }) => {
        hookCalls.push(data.isRestoring);
      });

      agent.isRestoring = true;
      expect(hookCalls).toEqual([true]);

      agent.isRestoring = false;
      expect(hookCalls).toEqual([true, false]);

      // No hook when value unchanged
      agent.isRestoring = false;
      expect(hookCalls).toEqual([true, false]);
    });
  });

  describe('enqueue', () => {
    it('calls enqueueCallback when configured', async () => {
      const enqueued: Array<string | unknown[]> = [];
      const { agent } = createFixture({});
      agent.enqueueCallback = (content) => { enqueued.push(content); };
      agent.enqueue('test message');
      expect(enqueued).toEqual(['test message']);
    });

    it('passes content parts through verbatim', async () => {
      const enqueued: Array<string | unknown[]> = [];
      const { agent } = createFixture({});
      agent.enqueueCallback = (content) => { enqueued.push(content); };
      const parts = [
        { type: 'text', text: '[Task t1 completed]\n' },
        { type: 'untrusted', text: 'raw result' },
      ];
      agent.enqueue(parts, { source: 'harness' });
      expect(enqueued).toEqual([parts]);
    });
  });

  // ── Turn-end semantics ────────────────────────────────────────────────────

  describe('turn-end semantics', () => {
    it('emits a single TURN_END per iteration with accurate reason', async () => {
      const tool = simpleTool('echo', 'echoed');
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({
            content: 'Using tool.',
            toolCalls: [{ index: 0, name: 'echo', arguments: '{}', id: 'call_1' }],
            usage: { total_tokens: 10 },
          }),
          buildStreamResponse({ content: 'Done.', usage: { total_tokens: 20 } }),
        ],
      });

      const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
      toolRegistry.register('echo', tool);

      const turnEnds: Array<{ turnIndex: number; stopped: boolean; reason?: string }> = [];
      hooks.on(HOOKS.TURN_END, (d: { turnIndex: number; stopped: boolean; reason?: string }) => {
        turnEnds.push({ turnIndex: d.turnIndex, stopped: d.stopped, reason: d.reason });
      });

      await agent.run('Test');

      expect(turnEnds).toHaveLength(2);
      expect(turnEnds[0]!.stopped).toBe(false);
      expect(turnEnds[0]!.reason).toBe('continue');
      expect(turnEnds[1]!.stopped).toBe(true);
      expect(turnEnds[1]!.reason).toBe('completion');
      // Exactly one turn-end per iteration: continue (iter 1), completion (iter 2).
      // No double-emit for the same iteration.
      expect(turnEnds[1]!.turnIndex).toBe(turnEnds[0]!.turnIndex + 1);
    });

    it('gives each TURN_END a fresh first-come-first-served claimTurn', async () => {
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: 'Done.', usage: { total_tokens: 10 } }),
        ],
      });

      const { agent, hooks } = createFixture({ mockLLM });

      const claims: Array<{ first: boolean; second: boolean }> = [];
      // Handlers run in registration order; both see the same payload.
      hooks.on(HOOKS.TURN_END, (d: { claimTurn?: () => boolean }) => {
        const first = d.claimTurn!();
        claims.push({ first, second: false });
      });
      hooks.on(HOOKS.TURN_END, (d: { claimTurn?: () => boolean }) => {
        claims[claims.length - 1]!.second = d.claimTurn!();
      });

      await agent.run('Test');

      expect(claims).toHaveLength(1);
      expect(claims[0]).toEqual({ first: true, second: false });
    });

    it('emits honest max_iterations turn-end without double-emit', async () => {
      const tool = simpleTool('looper', 'looped');
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_1' }], usage: { total_tokens: 10 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_2' }], usage: { total_tokens: 20 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_3' }], usage: { total_tokens: 30 } }),
        ],
      });

      const { agent, toolRegistry, hooks } = createFixture({ mockLLM, maxIterations: 3 });
      toolRegistry.register('looper', tool);

      const turnEnds: Array<{ stopped: boolean; reason?: string }> = [];
      hooks.on(HOOKS.TURN_END, (d: { stopped: boolean; reason?: string }) => {
        turnEnds.push({ stopped: d.stopped, reason: d.reason });
      });

      await expect(agent.run('Loop')).rejects.toThrow('Max iterations');

      // 3 continue + 1 honest max_iterations — no double-emit. The wrap-up
      // attempt (call 4) has no canned sequence, so it comes back empty and
      // the capped finish declines to a summary.
      expect(turnEnds).toHaveLength(4);
      expect(turnEnds.filter((e) => e.reason === 'continue')).toHaveLength(3);
      const last = turnEnds[3]!;
      expect(last.reason).toBe('max_iterations');
      expect(last.stopped).toBe(true);
    });

    it('capped run ends with a tools-off wrap-up summary instead of an error', async () => {
      const tool = simpleTool('looper', 'looped');
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_1' }], usage: { total_tokens: 10 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_2' }], usage: { total_tokens: 20 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_3' }], usage: { total_tokens: 30 } }),
          buildStreamResponse({ content: 'I completed steps 1-3; step 4 remains.', usage: { total_tokens: 40 } }),
        ],
      });

      const { agent, toolRegistry, hooks } = createFixture({ mockLLM, maxIterations: 3 });
      toolRegistry.register('looper', tool);

      const turnEnds: Array<{ stopped: boolean; reason?: string; message?: string }> = [];
      hooks.on(HOOKS.TURN_END, (d: { stopped: boolean; reason?: string; message?: string }) => {
        turnEnds.push({ stopped: d.stopped, reason: d.reason, message: d.message });
      });

      const result = await agent.run('Loop');

      expect(expectCompletion(result).content).toBe('I completed steps 1-3; step 4 remains.');
      expect(mockLLM.callCount).toBe(4);
      // The wrap-up call goes out with no tools.
      expect(mockLLM.lastToolDefs).toHaveLength(0);

      // The summary lands in context, preceded by the harness notice.
      const roles = agent.context.log.getAll().map((m) => m.role);
      expect(roles.slice(-2)).toEqual(['harness', 'assistant']);
      expect(agent.getMessages().at(-1)!.content).toBe('I completed steps 1-3; step 4 remains.');

      // Still one honest max_iterations turn-end, now carrying the summary.
      const last = turnEnds.at(-1)!;
      expect(last.reason).toBe('max_iterations');
      expect(last.stopped).toBe(true);
      expect(last.message).toBe('I completed steps 1-3; step 4 remains.');
      expect(turnEnds.filter((e) => e.reason === 'max_iterations')).toHaveLength(1);
    });

    it('skips the wrap-up call when the run is cancelled into the cap', async () => {
      // Cancel only on the THIRD tool execution so the loop reaches the cap
      // with cancelled=true (an earlier cancel aborts the loop, not the cap path).
      const tool = new MockTool({
        name: 'looper',
        execute: async () => 'looped',
      });
      const mockLLM = new MockLLMClient({
        responseSequences: [
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_1' }], usage: { total_tokens: 10 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_2' }], usage: { total_tokens: 20 } }),
          buildStreamResponse({ content: '', toolCalls: [{ index: 0, name: 'looper', arguments: '{}', id: 'call_3' }], usage: { total_tokens: 30 } }),
        ],
      });
      const { agent, toolRegistry } = createFixture({ mockLLM, maxIterations: 3 });
      toolRegistry.register('looper', tool);
      const originalExecute = tool.execute.bind(tool);
      tool.execute = async (input, ctx) => {
        const out = await originalExecute(input, ctx);
        if (tool.executeCount >= 3) agent.cancel();
        return out;
      };

      await expect(agent.run('Loop')).rejects.toThrow('Max iterations');
      // No +1 call: the cancelled capped finish does not ask the model.
      expect(mockLLM.callCount).toBe(3);
    });

    it('a cancel during the wrap-up call surfaces as cancellation, not MaxIterations', async () => {
      const client: any = {
        markerMangler: null,
        calls: 0,
        chatStreamCancellable() {
          client.calls++;
          const n = client.calls;
          return (async function* () {
            if (n === 1) {
              yield { type: 'toolName', index: 0, name: 'looper', toolCallId: 'c1' };
              yield { type: 'toolArgument', index: 0, arguments: '{}' };
              return;
            }
            throw LlmError.Cancelled('aborted during wrap-up');
          })();
        },
      };
      const tool = simpleTool('looper', 'looped');
      const { agent, toolRegistry } = createFixture({ mockLLM: client, maxIterations: 1 });
      toolRegistry.register('looper', tool);

      await expect(agent.run('Loop')).rejects.toThrow(/during wrap-up/);
      expect(client.calls).toBe(2);
    });

    it('emits cancelled turn-end when cancelled mid-stream', async () => {
      const mockLLM = new MockLLMClient({
        responseSequences: [
          (async function* () {
            yield { type: 'content', content: 'Starting...' };
            await new Promise(() => {}); // hang until cancelled
          })() as unknown as Record<string, unknown>[],
        ],
        cancelable: true,
      });

      const { agent, hooks } = createFixture({ mockLLM });
      const turnEnds: Array<{ stopped: boolean; cancelled?: boolean; reason?: string }> = [];
      hooks.on(HOOKS.TURN_END, (d: { stopped: boolean; cancelled?: boolean; reason?: string }) => {
        turnEnds.push({ stopped: d.stopped, cancelled: d.cancelled, reason: d.reason });
      });

      const runPromise = agent.run('Cancel me');
      await Promise.resolve();
      agent.cancel();

      await expect(runPromise).rejects.toThrow(/cancelled/i);
      expect(turnEnds).toHaveLength(1);
      expect(turnEnds[0]!.stopped).toBe(true);
      expect(turnEnds[0]!.cancelled).toBe(true);
      expect(turnEnds[0]!.reason).toBe('cancelled');
    });

    it('emits error turn-end (not completion) when system prompt build fails', async () => {
      const mockLLM = new MockLLMClient({
        responseSequences: [buildStreamResponse({ content: 'Done.', usage: { total_tokens: 10 } })],
      });

      const { agent, hooks } = createFixture({ mockLLM });
      agent.ensureSystemPrompt = async () => { throw new Error('system prompt boom'); };

      const turnEnds: Array<{ stopped: boolean; reason?: string }> = [];
      hooks.on(HOOKS.TURN_END, (d: { stopped: boolean; reason?: string }) => {
        turnEnds.push({ stopped: d.stopped, reason: d.reason });
      });

      await expect(agent.run('Hi')).rejects.toThrow('system prompt boom');
      expect(turnEnds).toHaveLength(1);
      expect(turnEnds[0]!.stopped).toBe(true);
      expect(turnEnds[0]!.reason).toBe('error');
    });
  });

  describe('applyProfile', () => {
    // SwitchProfile shape (see config/profiles.ts).
    const makeProfile = (overrides: Record<string, unknown> = {}) => ({
      body: 'New body',
      model: null as string | null,
      whitelistTools: null as string[] | null,
      blacklistTools: [] as string[],
      manager: false,
      ...overrides,
    });

    it('applies name, body, and whitelist', () => {
      const { agent } = createFixture({});
      agent.applyProfile('fresh', makeProfile({ whitelistTools: ['alpha'] }));
      expect(agent.profileName).toBe('fresh');
      expect(agent.profileBody).toBe('New body');
      expect(agent.toolWhitelist).toEqual(['alpha']);
    });

    it('a profile declaring a model group keeps the session model', () => {
      // Groups place task workers (provider-lane admission); a session turn
      // has no placement, so the current model must survive the switch.
      const { agent } = createFixture({ model: 'n1/qwen' });
      const before = agent.model;
      agent.applyProfile('farm', makeProfile({ group: 'mid-level' }));
      expect(agent.model).toBe(before);
      expect(agent.profileName).toBe('farm');
    });

    it('treats empty body as unset', () => {
      const { agent } = createFixture({});
      agent.applyProfile('empty', makeProfile({ body: '' }));
      expect(agent.profileBody).toBeUndefined();
    });

    it('filters tool defs by the new whitelist and blacklist', async () => {
      const { agent, toolRegistry } = createFixture({});
      toolRegistry.register('alpha', simpleTool('alpha'));
      toolRegistry.register('beta', simpleTool('beta'));

      agent.applyProfile('restricted', makeProfile({ whitelistTools: ['alpha'] }));
      let names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha']);

      // A profile with no whitelist lifts the previous one.
      agent.applyProfile('open', makeProfile({ blacklistTools: ['alpha'] }));
      names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['beta']);
    });

    it('toggling the manager flag re-gates managerOnly tool defs', async () => {
      // The /profile meta bug: manager tools (subagents) must appear and
      // disappear with the active profile, like sandbox/difficulty filters.
      const { agent, toolRegistry } = createFixture({});
      toolRegistry.register('alpha', simpleTool('alpha'));
      toolRegistry.register('delegator', simpleTool('delegator', 'done', { sideEffects: true, difficulty: 3, managerOnly: true }));

      let names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha']);

      agent.applyProfile('meta', makeProfile({ manager: true }));
      expect(agent.managerProfile).toBe(true);
      names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha', 'delegator']);

      // Switching away hides them again.
      agent.applyProfile('plain', makeProfile());
      names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha']);
    });

    it('a profile without a blacklist clears a top-level config blacklist', async () => {
      const { agent, toolRegistry } = createFixture({
        config: { blacklistTools: ['beta'] } as Record<string, unknown>,
      });
      toolRegistry.register('alpha', simpleTool('alpha'));
      toolRegistry.register('beta', simpleTool('beta'));

      let names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha']);

      agent.applyProfile('open', makeProfile());
      names = (await agent.getToolDefs()).map((d) => d.function.name);
      expect(names).toEqual(['alpha', 'beta']);
    });

    it('invalidates the cached system prompt and rebuilds with the new profile', async () => {
      const { agent } = createFixture({ profileBody: 'Original body' });
      await agent.ensureSystemPrompt();
      expect(agent.context.getSystemPrompt()).toContain('Original body');

      agent.applyProfile('other', makeProfile({ body: 'Audit mode body' }));
      expect(agent.context.getSystemPrompt()).toBeNull();

      await agent.ensureSystemPrompt();
      expect(agent.context.getSystemPrompt()).toContain('Audit mode body');
    });

    it('seeds the context window from the model registry at construction', () => {
      // llama-swap autoload: context_length arrives via fetchModels into the
      // registry, but the resolved global contextLimit is what the factory
      // passes to the Agent. The constructor must seed from the registry.
      const { agent } = createFixture({
        model: 'llamaswap/qwen',
        contextLimit: 128000,
        modelRegistry: {
          'llamaswap/qwen': { name: 'qwen', contextLimit: 256000 },
        },
      });
      expect(agent.contextLimit).toBe(256000);
    });

    it('falls back to the passed contextLimit when the registry has no entry', () => {
      const { agent } = createFixture({
        model: 'unknown/model',
        contextLimit: 128000,
        modelRegistry: { 'other/model': { name: 'model', contextLimit: 256000 } },
      });
      expect(agent.contextLimit).toBe(128000);
    });

    it('switches the model via the model setter when the profile specifies one', () => {
      const { agent, hooks } = createFixture({
        model: 'prov/old-model',
        modelRegistry: {
          'prov/old-model': { name: 'old-model', contextLimit: 128000 },
          'prov/new-model': { name: 'new-model', contextLimit: 64000 },
        },
      });
      const changes: Array<{ oldModel: string; newModel: string }> = [];
      hooks.on(HOOKS.MODEL_CHANGE, (d: { oldModel: string; newModel: string }) => {
        changes.push({ oldModel: d.oldModel, newModel: d.newModel });
      });

      agent.applyProfile('big-brain', makeProfile({ model: 'prov/new-model' }));
      expect(agent.model).toBe('prov/new-model');
      expect(agent.contextLimit).toBe(64000);
      expect(changes).toEqual([{ oldModel: 'prov/old-model', newModel: 'prov/new-model' }]);
    });

    it('resolves a bare model name to the provider-prefixed registry key in the setter', () => {
      // Mirrors findModelEntry's suffix fallback used by resolveModelConfig.
      const { agent } = createFixture({
        model: 'prov/old-model',
        contextLimit: 128000,
        modelRegistry: {
          'prov/old-model': { name: 'old-model', contextLimit: 128000 },
          'prov/new-model': { name: 'new-model', contextLimit: 64000 },
        },
      });
      agent.model = 'new-model';
      expect(agent.contextLimit).toBe(64000);
    });

    it('keeps the current model when the profile has none (and does not fire MODEL_CHANGE)', () => {
      const { agent, hooks } = createFixture({ model: 'prov/only-model' });
      const changes: unknown[] = [];
      hooks.on(HOOKS.MODEL_CHANGE, (d: unknown) => { changes.push(d); });

      agent.applyProfile('no-model', makeProfile());
      expect(agent.model).toBe('prov/only-model');
      expect(changes).toHaveLength(0);
    });

    it('does not clear the message log', () => {
      const { agent } = createFixture({});
      agent.addMessage(new Message({ role: 'user', content: 'hello' }));
      agent.applyProfile('fresh', makeProfile());
      expect(agent.context.log.getAll()).toHaveLength(1);
    });
  });
});

describe('Agent — model setter same-value guard', () => {
  const registry = {
    'prov/old-model': { name: 'old-model', contextLimit: 128000 },
    'prov/new-model': { name: 'new-model', contextLimit: 64000, reasoningEffort: 'low' },
  };

  /** Tool whose def text is mutable, so a stale defs cache is observable. */
  function spyTool(getDescription: () => string) {
    return new MockTool({
      name: 'spy',
      toToolDef: () => ({
        type: 'function',
        function: { name: 'spy', description: getDescription(), parameters: { type: 'object', properties: {}, required: [] } },
      }),
    });
  }

  it('setting the same model emits nothing and changes nothing', () => {
    const emitted: OutputEvent[] = [];
    const { agent, hooks } = createFixture({
      model: 'prov/old-model',
      contextLimit: 128000,
      modelRegistry: registry,
      sink: { emit: (e: OutputEvent) => { emitted.push(e); } },
    });
    const changes: unknown[] = [];
    hooks.on(HOOKS.MODEL_CHANGE, (d: unknown) => { changes.push(d); });
    agent.reasoningEffort = 'high';
    // The effort set above rides its own sessionState frame (the webui
    // Reasoning pill's sync); this pin is about the model-setter, so start
    // the emission count after it.
    emitted.length = 0;

    agent.model = 'prov/old-model';

    expect(changes).toHaveLength(0);
    expect(emitted).toHaveLength(0);
    expect(agent.model).toBe('prov/old-model');
    expect(agent.reasoningEffort).toBe('high');
    expect(agent.contextLimit).toBe(128000);
  });

  it('setting the same model leaves the cached tool defs and system prompt alone', async () => {
    let description = 'v1';
    const { agent, toolRegistry } = createFixture({
      model: 'prov/old-model',
      modelRegistry: registry,
      managerProfile: true,
      profileBody: 'body',
    });
    toolRegistry.register('spy', spyTool(() => description));
    await agent.ensureSystemPrompt();
    await agent.getToolDefs(); // warm the defs cache

    description = 'v2';
    agent.model = 'prov/old-model';

    expect((await agent.getToolDefs())[0]!.function.description).toBe('v1'); // cache survived
    expect(agent.context.getSystemPrompt()).toContain('body'); // prompt survived
  });

  it('a real switch records exactly one MODEL_CHANGE and keeps every side effect', async () => {
    let description = 'v1';
    const emitted: OutputEvent[] = [];
    const { agent, hooks, toolRegistry } = createFixture({
      model: 'prov/old-model',
      contextLimit: 128000,
      modelRegistry: registry,
      managerProfile: true,
      profileBody: 'body',
      sink: { emit: (e: OutputEvent) => { emitted.push(e); } },
    });
    const changes: Array<{ oldModel: string; newModel: string }> = [];
    hooks.on(HOOKS.MODEL_CHANGE, ({ oldModel, newModel }: { oldModel: string; newModel: string }) => {
      changes.push({ oldModel, newModel });
    });
    toolRegistry.register('spy', spyTool(() => description));
    await agent.ensureSystemPrompt();
    await agent.getToolDefs();

    description = 'v2';
    agent.reasoningEffort = 'high';
    agent.model = 'prov/new-model';

    expect(changes).toEqual([{ oldModel: 'prov/old-model', newModel: 'prov/new-model' }]);
    expect(agent.model).toBe('prov/new-model');
    expect(agent.contextLimit).toBe(64000);
    // The /reasoning override is its own rung: a model switch no longer
    // rewrites it with the new model's entry (chain pinned in
    // tests/core/reasoning-effort.test.ts).
    expect(agent.reasoningEffort).toBe('high');
    expect(agent.context.getSystemPrompt()).toBeNull(); // rebuilt on the next turn
    expect((await agent.getToolDefs())[0]!.function.description).toBe('v2'); // stale defs dropped
    const modelStates = emitted.filter(
      (e): e is SessionStateEvent => e.type === OUTPUT_EVENT.SESSION_STATE && e.key === 'model',
    );
    expect(modelStates).toHaveLength(1);
    expect(modelStates[0]!.value).toBe('prov/new-model');
  });
});

describe('Agent — reasoningEffort setter state sync', () => {
  function effortFixture() {
    const emitted: OutputEvent[] = [];
    const { agent } = createFixture({
      model: 'prov/m',
      modelRegistry: { 'prov/m': { name: 'm', contextLimit: 128000 } },
      sink: { emit: (e: OutputEvent) => { emitted.push(e); } },
    });
    return { agent, emitted };
  }
  const efforts = (emitted: OutputEvent[]) =>
    emitted.filter(
      (e): e is SessionStateEvent =>
        e.type === OUTPUT_EVENT.SESSION_STATE && e.key === 'effectiveReasoningEffort',
    );

  it('a real change emits one effectiveReasoningEffort sessionState; same-value and unset-to-unset are silent', () => {
    const { agent, emitted } = effortFixture();
    // The model-setter describe pins this shape; here the unset baseline
    // (boot assigned undefined with nothing on the wire).
    expect(efforts(emitted)).toHaveLength(0);

    agent.reasoningEffort = 'high';
    const states = efforts(emitted);
    expect(states).toHaveLength(1);
    expect(states[0]!.value).toBe('high');

    agent.reasoningEffort = 'high'; // same-value set: silent
    expect(efforts(emitted)).toHaveLength(1);
  });

  it('unsetting pushes null, not a dropped value', () => {
    const { agent, emitted } = effortFixture();
    agent.reasoningEffort = 'low';
    agent.reasoningEffort = undefined;
    const states = efforts(emitted);
    expect(states).toHaveLength(2);
    expect(states[1]!.value).toBeNull();
    expect(agent.reasoningEffort).toBeUndefined();
  });
});

describe('Agent — run() re-entrancy guard', () => {
  // A client whose stream gates on an externally-resolved promise, so the
  // first run is provably mid-flight when the second run() is attempted.
  function gatedFixture() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    class GatedLLM extends MockLLMClient {
      override chatStreamCancellable(
        messages: unknown[],
        modelConfig: Record<string, unknown>,
        toolDefs: Record<string, unknown>[],
        cancelSignal: AbortSignal | null | undefined,
      ) {
        const inner = super.chatStreamCancellable(
          messages, modelConfig, toolDefs, cancelSignal,
        ) as AsyncGenerator<Record<string, unknown>>;
        return (async function* (): AsyncGenerator<Record<string, unknown>> {
          await gate;
          yield* inner;
        })();
      }
    }

    const mockLLM = new GatedLLM({
      responseSequences: [
        [{ type: 'content', content: 'first run done' }],
        [{ type: 'content', content: 'third run done' }],
      ],
    });
    const { agent } = createFixture({ mockLLM });
    return { agent, mockLLM, release };
  }

  it('rejects a concurrent run() while the first is mid-flight', async () => {
    const { agent, release } = gatedFixture();

    const first = agent.run('first');
    // Let the first run reach the gated stream.
    await new Promise((r) => setTimeout(r, 10));

    let caught: unknown;
    try {
      await agent.run('second');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as Error).message).toContain('already running');

    // The rejected run must not have touched the context.
    const userMsgs = agent.context.log.getAll().filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);

    release();
    const result = await first;
    expect(expectCompletion(result).content).toBe('first run done');
  });

  it('clears the guard after the first run completes', async () => {
    const { agent, release } = gatedFixture();

    const first = agent.run('first');
    await new Promise((r) => setTimeout(r, 10));
    release();
    await first;

    // A fresh (ungated) sequence would be consumed here; the mock has one
    // left and would return an empty stream otherwise.
    const third = await agent.run('third');
    expect(expectCompletion(third).content).toBe('third run done');
  });

  it('clears the guard when the run throws', async () => {
    const mockLLM = new MockLLMClient({ responseSequences: [] });
    mockLLM.chatStreamCancellable = () => {
      throw new Error('boom');
    };
    const { agent } = createFixture({ mockLLM });

    let threw = false;
    try {
      await agent.run('x');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);

    // The flag must be released even on the error path.
    mockLLM.chatStreamCancellable = () =>
      (async function* (): AsyncGenerator<Record<string, unknown>> {
        yield { type: 'content', content: 'recovered' };
      })();
    const result = await agent.run('y');
    expect(expectCompletion(result).content).toBe('recovered');
  });
});

describe('rewindContext / clearContext fire CONTEXT_REWOUND', () => {
  it('rewindContext fires CONTEXT_REPLACED then CONTEXT_REWOUND with the kept context', async () => {
    const { agent, hooks } = createFixture({});
    const events: string[] = [];
    const payloads: Array<{ newContext: Message[] }> = [];
    hooks.on(HOOKS.CONTEXT_REPLACED, () => { events.push('replaced'); });
    hooks.on(HOOKS.CONTEXT_REWOUND, (p: { newContext: Message[] }) => {
      events.push('rewound');
      payloads.push(p);
    });

    agent.addMessage(new Message({ role: 'user', content: 'u1' }));
    agent.addMessage(new Message({ role: 'assistant', content: 'a1' }));
    agent.addMessage(new Message({ role: 'user', content: 'u2' }));

    await agent.rewindContext(agent.getMessages().slice(0, 2));

    // Hook notifications are fire-and-forget; settle via the queue.
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(['replaced', 'rewound']);
    expect(payloads[0]!.newContext.map((m) => m.content)).toEqual(['u1', 'a1']);
    expect(agent.getMessages().map((m) => m.content)).toEqual(['u1', 'a1']);
  });

  it('plain replaceContext does NOT fire CONTEXT_REWOUND', async () => {
    const { agent, hooks } = createFixture({});
    let rewound = 0;
    hooks.on(HOOKS.CONTEXT_REWOUND, () => { rewound++; });

    agent.replaceContext([new Message({ role: 'user', content: 'u1' })]);
    await new Promise((r) => setTimeout(r, 0));
    expect(rewound).toBe(0);
  });

  it('clearContext fires CONTEXT_REWOUND with an empty context', async () => {
    const { agent, hooks } = createFixture({});
    const payload: Array<Message[]> = [];
    hooks.on(HOOKS.CONTEXT_REWOUND, (p: { newContext: Message[] }) => payload.push(p.newContext));

    agent.addMessage(new Message({ role: 'user', content: 'u1' }));
    await agent.clearContext();

    await new Promise((r) => setTimeout(r, 0));
    expect(payload).toHaveLength(1);
    expect(payload[0]).toEqual([]);
  });
});

describe('empty response after tool results — nudge', () => {
  function toolCallSeq(name: string, id: string) {
    return buildStreamResponse({
      content: 'Working.',
      toolCalls: [{ index: 0, name, arguments: '{}', id }],
      usage: { total_tokens: 10 },
    });
  }
  const emptySeq = () => buildStreamResponse({ usage: { total_tokens: 5 } });

  function nudges(agent: Agent): Message[] {
    return agent.context.log.getAll().filter(
      (m) =>
        m.role === 'harness' &&
        Array.isArray(m.content) &&
        (m.content[0] as Record<string, unknown>)?.type === 'system-notice',
    );
  }

  it('nudges once after an empty after-tools turn, then completes on the retry', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        emptySeq(), // model returns no content and no tool calls
        buildStreamResponse({ content: 'Recovered.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Recovered.');
    expect(mockLLM.callCount).toBe(3);

    const nudgeMsgs = nudges(agent);
    expect(nudgeMsgs).toHaveLength(1);
    expect(nudgeMsgs[0]!.source).toBe('harness');
    expect(String((nudgeMsgs[0]!.content as Array<Record<string, unknown>>)[0]!.text)).toContain('empty');

    // Order: the empty assistant message stays, the nudge follows it.
    const roles = agent.context.log.getAll().map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant', 'harness', 'assistant']);
    expect(agent.context.log.getAll().at(-3)!.content).toBe('');
  });

  it('treats whitespace-only content as empty', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        buildStreamResponse({ content: '   \n ', usage: { total_tokens: 5 } }),
        buildStreamResponse({ content: 'Recovered.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Recovered.');
    expect(nudges(agent)).toHaveLength(1);
  });

  it('does not nudge when the after-tools turn has content', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        buildStreamResponse({ content: 'Done.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Done.');
    expect(mockLLM.callCount).toBe(2);
    expect(nudges(agent)).toHaveLength(0);
  });

  it('re-invokes an empty turn that did not follow tool results, without a nudge', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        emptySeq(),
        buildStreamResponse({ content: 'Back.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent } = createFixture({ mockLLM });

    const result = await agent.run('Hi');

    expect(expectCompletion(result).content).toBe('Back.');
    expect(mockLLM.callCount).toBe(2);
    expect(nudges(agent)).toHaveLength(0);
  });

  it('stops with empty_response once the re-invoke budget is spent', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        emptySeq(),
        emptySeq(), // still empty after the nudge -- terminal stop, not an empty completion
      ],
    });
    const { agent, toolRegistry, hooks } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const turnEnds: Array<{ stopped: boolean; reason?: string }> = [];
    hooks.on(HOOKS.TURN_END, (p: { stopped: boolean; reason?: string }) => {
      turnEnds.push({ stopped: p.stopped, reason: p.reason });
    });

    const result = await agent.run('Do work');

    expect(result).toEqual({ type: 'empty_response' });
    expect(mockLLM.callCount).toBe(3);
    expect(nudges(agent)).toHaveLength(1);
    const last = turnEnds.at(-1)!;
    expect(last.reason).toBe('empty_response');
    expect(last.stopped).toBe(true);
  });

  it('the empty budget is configurable and resets on tool work', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        emptySeq(),
        emptySeq(),
        toolCallSeq('worker', 'call_1'), // real work resets the streak
        emptySeq(),
        emptySeq(),
        buildStreamResponse({ content: 'Done.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM, config: { maxEmptyRetries: 2 } });
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Done.');
    expect(mockLLM.callCount).toBe(6);
  });

  it('a fresh empty-after-tools episode after real tool work nudges again', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        emptySeq(),           // nudged
        toolCallSeq('worker', 'call_2'), // model recovered by calling a tool
        emptySeq(),           // empty again after new tool results -- nudged again
        buildStreamResponse({ content: 'Finally.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Finally.');
    expect(nudges(agent)).toHaveLength(2);
  });

  it('the nudged turn ends with TURN_END stopped=false reason=continue', async () => {
    const tool = simpleTool('worker', 'work result');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        toolCallSeq('worker', 'call_1'),
        emptySeq(),
        buildStreamResponse({ content: 'Done.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
    toolRegistry.register('worker', tool);

    const turnEnds: Array<{ stopped: boolean; reason?: string }> = [];
    hooks.on(HOOKS.TURN_END, (p: { stopped: boolean; reason?: string }) => {
      turnEnds.push({ stopped: p.stopped, reason: p.reason });
    });

    await agent.run('Do work');

    expect(turnEnds.map((t) => t.reason)).toEqual(['continue', 'continue', 'completion']);
    expect(turnEnds[1]!.stopped).toBe(false);
  });
});

// Core owns the refused-call MECHANISM: a provider:response handler returns
// { refuseToolCalls } and core pairs every call in the response with a tool
// result carrying the refusal reason (nothing executes), persists the optional
// trailing notice, and continues the loop. The POLICY -- which responses get
// refused and what the text says -- lives in extensions; the end-to-end policy
// test (length-stop refusal) is in tests/extensions/tool-call-repair.test.ts.
describe('refused tool-call mechanism (provider:response)', () => {
  const callSeq = (id: string, finishReason = 'refuse-me') =>
    buildStreamResponse({
      toolCalls: [{ index: 0, name: 'worker', arguments: '{"path": "/tmp/x"}', id }],
      finishReason,
      usage: { total_tokens: 5 },
    });

  const REFUSAL = {
    reason: 'Handler verdict: this call was NOT executed. Re-issue only if still intended.',
    trailingNotice: 'The last round was refused -- continue from the tool results.',
  };

  function refuseOn(data: { response: { finishReason: string | null } }) {
    return data.response.finishReason === 'refuse-me' ? { refuseToolCalls: REFUSAL } : undefined;
  }

  it('skips execution, pairs every refused call with its result, and continues', async () => {
    const tool = simpleTool('worker', 'should not run');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        callSeq('call_1'),
        buildStreamResponse({ content: 'Re-issued cleanly.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
    hooks.on(HOOKS.PROVIDER_RESPONSE, refuseOn);
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Re-issued cleanly.');
    expect(tool.executeCount).toBe(0);

    // Wire validity: the assistant tool_call still gets a result, carrying the refusal reason.
    const toolMsgs = agent.context.log.getAll().filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]!.toolCallId).toBe('call_1');
    expect(text(toolMsgs[0]!.content)).toContain('NOT executed');
    expect(text(toolMsgs[0]!.content)).toContain('Re-issue');

    // The trailing notice persists as a harness system-notice after the skipped result.
    const harnessMsgs = agent.context.log.getAll().filter((m) => m.role === 'harness');
    expect(harnessMsgs).toHaveLength(1);
    expect(harnessMsgs[0]!.source).toBe('harness');
    const parts = harnessMsgs[0]!.content as Array<Record<string, unknown>>;
    expect(parts[0]!.type).toBe('system-notice');
    expect(String(parts[0]!.text)).toContain('refused');
  });

  it('executes tool calls normally when no handler refuses', async () => {
    const tool = simpleTool('worker', 'ran');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        callSeq('call_1', 'tool_calls'),
        buildStreamResponse({ content: 'Done.', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
    hooks.on(HOOKS.PROVIDER_RESPONSE, refuseOn);
    toolRegistry.register('worker', tool);

    await agent.run('Do work');

    expect(tool.executeCount).toBe(1);
  });

  it('a refusal on a response without tool calls is inert', async () => {
    const mockLLM = new MockLLMClient({
      responseSequences: [
        buildStreamResponse({ content: 'Plain answer.', finishReason: 'refuse-me', usage: { total_tokens: 5 } }),
      ],
    });
    const { agent, hooks } = createFixture({ mockLLM });
    hooks.on(HOOKS.PROVIDER_RESPONSE, refuseOn);

    const result = await agent.run('Do work');

    expect(expectCompletion(result).content).toBe('Plain answer.');
    // No synthetic tool result, no trailing notice -- nothing to refuse.
    expect(agent.context.log.getAll().map((m) => m.role)).toEqual(['user', 'assistant']);
  });
});

// ── Gateway assistant-tail invariant ──────────────────────────────────────────
//
// Strict llama.cpp-style gateways collapse each assistant+tool pair into one
// assistant turn, then reject a request whose last two messages are both
// assistant (HTTP 400 "Cannot have 2 or more assistant messages at the end of
// the list"). Internal role "assistant" is the only role that serializes to
// wire "assistant" ("harness" rides user/developer), so asserting on the
// internal role sequence is faithful to the wire shape.

describe('gateway assistant-tail invariant', () => {
  /** Wrap the mock so every messages array handed to the provider is recorded. */
  function captureRequests(mockLLM: MockLLMClient): Array<Array<Message>> {
    const seen: Array<Array<Message>> = [];
    const orig = mockLLM.chatStreamCancellable.bind(mockLLM);
    mockLLM.chatStreamCancellable = (
      messages: unknown[],
      modelConfig: Record<string, unknown>,
      toolDefs: Record<string, unknown>[],
      cancelSignal: AbortSignal | null | undefined,
    ) => {
      seen.push(messages as Array<Message>);
      return orig(messages, modelConfig, toolDefs, cancelSignal);
    };
    return seen;
  }

  /** Last two non-system internal roles of a request. */
  function tailRoles(messages: Array<Message>): [string | undefined, string | undefined] {
    const nonSystem = messages.filter((m) => m.role !== 'system');
    return [nonSystem.at(-2)?.role, nonSystem.at(-1)?.role];
  }

  const truncatedSeq = (id: string, finishReason: string) =>
    buildStreamResponse({
      // Args cut off mid-JSON, exactly what a length-truncated stream yields.
      toolCalls: [{ index: 0, name: 'worker', arguments: '{"path": "/tmp/trun', id }],
      finishReason,
      usage: { total_tokens: 5 },
    });

  // Refusing length stops is extension policy (tool-call-repair), not core.
  // Register a stand-in with the same verdict shape so this invariant runs
  // against the core mechanism plus a refusal source.
  function attachLengthStopRefusal(hooks: ReturnType<typeof createFixture>['hooks']) {
    hooks.on(HOOKS.PROVIDER_RESPONSE, (data) =>
      (data.response.finishReason === 'length' || data.response.finishReason === 'max_tokens') &&
      data.response.finalToolCalls &&
      data.response.finalToolCalls.length > 0
        ? {
            refuseToolCalls: {
              reason:
                'This response hit the output token limit, so its tool calls were NOT executed. Re-issue with complete arguments.',
              trailingNotice:
                'The previous response was truncated by the output token limit, so its tool call was not executed. Re-issue that tool call now with complete arguments.',
            },
          }
        : undefined,
    );
  }

  it('two consecutive length stops never leave a request ending in two assistant messages', async () => {
    const tool = simpleTool('worker', 'should not run');
    const mockLLM = new MockLLMClient({
      responseSequences: [
        truncatedSeq('call_1', 'length'),
        truncatedSeq('call_2', 'length'),
        buildStreamResponse({ content: 'Re-issued cleanly.', usage: { total_tokens: 5 } }),
      ],
    });
    const requests = captureRequests(mockLLM);
    const { agent, hooks, toolRegistry } = createFixture({ mockLLM });
    attachLengthStopRefusal(hooks);
    toolRegistry.register('worker', tool);

    const result = await agent.run('Do work');
    expect(expectCompletion(result).content).toBe('Re-issued cleanly.');
    expect(tool.executeCount).toBe(0);
    expect(requests.length).toBe(3);

    // (a) No provider request ends with two assistant messages: the refusal
    // mechanism appends the handler's trailing notice (wire role "user") after
    // the skipped tool result, so even the request issued right after the
    // second stop is clean.
    for (const req of requests) {
      const [prev, last] = tailRoles(req);
      expect(last === 'assistant' && prev === 'assistant').toBe(false);
    }

    // (b) After the two truncated rounds, the tail actually sent to the provider
    // is assistant/tool/harness (== assistant/tool/user on the wire).
    const sent = requests[2]!.filter((m) => m.role !== 'system');
    expect(sent.slice(-3).map((m) => m.role)).toEqual(['assistant', 'tool', 'harness']);

    // The notice is a persisted system-notice part carrying the re-issue instruction.
    const notice = sent[sent.length - 1]!;
    expect(notice.source).toBe('harness');
    const parts = notice.content as Array<Record<string, unknown>>;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.type).toBe('system-notice');
    expect(String(parts[0]!.text)).toContain('truncated');

    // Full role sequence: each truncated round is assistant/tool/harness.
    expect(agent.context.log.getAll().map((m) => m.role)).toEqual([
      'user', 'assistant', 'tool', 'harness', 'assistant', 'tool', 'harness', 'assistant',
    ]);
  });

  it('backstop: consecutive empty completions (maxEmptyRetries >= 2) never reach the wire as an assistant tail', async () => {
    const emptySeq = () => buildStreamResponse({ usage: { total_tokens: 5 } });
    const mockLLM = new MockLLMClient({
      responseSequences: [
        emptySeq(), // first empty completion
        emptySeq(), // second -- context tail is now [assistant, assistant]
        buildStreamResponse({ content: 'Back.', usage: { total_tokens: 5 } }),
      ],
    });
    const requests = captureRequests(mockLLM);
    const { agent } = createFixture({ mockLLM, config: { maxEmptyRetries: 2 } });

    const result = await agent.run('Hi');
    expect(expectCompletion(result).content).toBe('Back.');
    expect(requests.length).toBe(3);

    // The budget allowed a second empty re-invoke, so the pre-backstop context
    // tail was [assistant, assistant]. No request may carry that tail.
    for (const req of requests) {
      const [prev, last] = tailRoles(req);
      expect(last === 'assistant' && prev === 'assistant').toBe(false);
    }

    // The third request carries the persisted harness nudge after the two
    // empty assistant messages: assistant/assistant/harness on the internal
    // sequence, assistant/assistant/user on the wire.
    const sent = requests[2]!.filter((m) => m.role !== 'system');
    expect(sent.slice(-3).map((m) => m.role)).toEqual(['assistant', 'assistant', 'harness']);
    expect(agent.context.log.getAll().map((m) => m.role)).toEqual([
      'user', 'assistant', 'assistant', 'harness', 'assistant',
    ]);
  });
});
