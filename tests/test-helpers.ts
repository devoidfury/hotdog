// Shared test assertion helpers.
// Import from this file instead of duplicating helpers in each test file.

import { expect, mock } from 'bun:test';
import type { AgentRunResult } from '../src/core/agent.ts';
import { ServiceRegistry } from '@core/extensions/service-registry.ts';

/** Assert result is a completion and return it narrowed. */
export function expectCompletion(result: AgentRunResult | undefined | null): { type: 'completion'; content: string } {
  expect(result?.type).toBe('completion');
  return result as { type: 'completion'; content: string };
}

/** Assert result is a tool_return and return it narrowed (tracks the union). */
export function expectToolReturn(
  result: AgentRunResult | undefined | null,
): Extract<AgentRunResult, { type: 'tool_return' }> {
  expect(result?.type).toBe('tool_return');
  return result as Extract<AgentRunResult, { type: 'tool_return' }>;
}

/**
 * Create a mock command/subcommand registry that captures the first registered entry.
 * Usage:
 *   const registry = createMockRegistry();
 *   await ext.hooks![HOOK](registry);
 *   expect(registry.registeredName).toBe("my-cmd");
 *   await registry.registeredOpts!.handler({}, "arg");
 */
export function createMockRegistry(): {
  register: ReturnType<typeof mock>;
  registeredName: string | null;
  registeredOpts: Record<string, unknown> | null;
} {
  const registry: any = {
    register: mock((name: string, opts: Record<string, unknown>) => {
      registry.registeredName = name;
      registry.registeredOpts = opts;
    }),
    registeredName: null,
    registeredOpts: null,
  };
  return registry;
}

/**
 * Create a SHALLOW mock core context for extension tests: hooks, config,
 * resolved, toolRegistry, extensions, and a service registry -- nothing more.
 * `resolved` overrides are merged over the defaults; any other core member
 * (e.g. `createLlmClient`) can be passed through as-is.
 * Usage:
 *   const core = createBaseMockCore({ hooks, config: { webui: { port: 3000 } } });
 *
 * This is NOT tests/helpers.ts's createMockCore (the full CoreContext-shaped
 * double from tests/mocks/fixtures.ts). The webui suites wrap this base with
 * webui-specific config/resolved and would break on the full double's shape,
 * so the name says "base": import this one only when a shallow bag is wanted.
 */
export function createBaseMockCore(
  overrides: Partial<{
    hooks: { notifyHooks?: () => void; notifyHooksAsync?: () => Promise<void> } | null;
    config: Record<string, unknown>;
    resolved: Record<string, unknown>;
  }> & Record<string, unknown> = {},
): Record<string, unknown> {
  // Strip `resolved` from the final spread: it is merged over the defaults
  // above, and a late spread would replace the merged object with the
  // caller's partial.
  const { resolved: resolvedOverride, ...rest } = overrides;
  return {
    hooks: overrides.hooks ?? {
      notifyHooks: () => {},
      notifyHooksAsync: async () => {},
    },
    config: overrides.config ?? {},
    resolved: {
      baseUrl: "http://localhost:8000",
      apiKey: "test-key",
      model: "test-model",
      stream: true,
      chatTimeout: 30,
      maxRetries: 3,
      maxIterations: 100,
      contextLimit: 128000,
      hideTools: false,
      hideThinking: true,
      showTokenUse: true,
      profileName: "default",
      modelRegistry: {},
      // Tool-exec plane keys are schema-owned and required on a resolved bag
      // (resolveAll always carries them); fixture defaults mirror that.
      toolExec: "inline",
      execFence: "probe",
      // Root uploadLimits (schema defaults as plain literals).
      uploadLimits: { maxFileSize: 102400, maxImageSize: 10485760, maxFiles: 10 },
      ...resolvedOverride,
    },
    toolRegistry: {
      getAll: () => [],
      get: () => null,
      register: () => {},
    },
    extensions: {
      cleanup: async () => {},
    },
    // Real CoreContext always carries the service registry (core wires it in
    // before extension load); mocks must provide one or extensions that
    // read/write services (webui solve routes, subagents task manager) crash.
    services: overrides.services ?? new ServiceRegistry(),
    ...rest,
  };
}

/**
 * Capture console.log output for the duration of a callback.
 * Usage:
 *   const output = await captureConsole(async () => {
 *     await someHandlerThatLogs();
 *   });
 */
export async function captureConsole<T>(fn: () => Promise<T> | T): Promise<{ output: string; result: T }> {
  let captured = "";
  const orig = console.log;
  console.log = (...args: unknown[]) => { captured += args.join(" ") + "\n"; };
  try {
    const result = await fn();
    return { output: captured, result };
  } finally {
    console.log = orig;
  }
}

/**
 * Suppress console.log output for the duration of a callback.
 * Usage:
 *   await withSilentConsole(async () => {
 *     await someHandlerThatLogs();
 *   });
 */
export async function withSilentConsole<T>(fn: () => Promise<T> | T): Promise<T> {
  const orig = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = orig;
  }
}

export async function runWithSuppressedStdout<T>(fn: () => Promise<T>): Promise<T> {
  const origOutWrite = process.stdout.write;
  const origErrWrite = process.stderr.write;
  process.stdout.write = process.stderr.write = () => true;
  try {
    return await fn();
  } finally {
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
}