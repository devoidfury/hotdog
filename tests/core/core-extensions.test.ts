// Tests for the core extension loader.

import { ExtensionLoader } from '../../src/core/extensions/extensions.ts';
import { HOOKS, createHooks } from '../../src/core/hooks.ts';
import { createToolRegistry } from '../../src/core/extensions/tool-registry.ts';
import { createServiceRegistry } from '../../src/core/extensions/service-registry.ts';
import { ConfigRegistry } from '../../src/core/extensions/config.ts';
import { createSubcommandRegistry } from '../../src/core/extensions/registries.ts';
import { createCompletionService } from '../../src/core/completion.ts';
import type { LoaderCore } from '../../src/core/extensions/extensions.ts';
import { describe, it, expect, beforeEach } from 'bun:test';

describe('ExtensionLoader', () => {
  let core: LoaderCore;
  let loader: ExtensionLoader;

  beforeEach(() => {
    const hooks = createHooks();
    const toolRegistry = createToolRegistry();
    const services = createServiceRegistry();
    const configRegistry = new ConfigRegistry();
    const cliSubcommandRegistry = createSubcommandRegistry();
    const completion = createCompletionService();
    core = { hooks, toolRegistry, services, configRegistry, cliSubcommandRegistry, completion };
    loader = new ExtensionLoader(core);
  });

  describe('load()', () => {
    it('should load an extension with a create function', async () => {
      const extModule = {
        create: (_c: LoaderCore) => ({
          name: 'test-ext',
          hooks: {
            'test:hook': () => {},
          },
        }),
      };

      const ext = await loader.load('test', extModule);
      expect((ext as any).name).toBe('test-ext');
      expect(loader.has('test')).toBe(true);
      expect(loader.size()).toBe(1);
    });

    it('should register hooks from the extension', async () => {
      const hookCalled: unknown[] = [];
      const extModule = {
        create: (_c: LoaderCore) => ({
          hooks: {
            'test:hook': (data: unknown) => hookCalled.push(data),
          },
        }),
      };

      await loader.load('test', extModule);
      core.hooks.notifyHooks('test:hook', { value: 1 });
      expect(hookCalled).toEqual([{ value: 1 }]);
    });

    it('should register declarative hooks with hookPriorities ordering', async () => {
      const order: string[] = [];
      await loader.load('low', {
        create: () => ({
          hooks: { 'test:hook': () => order.push('low') },
          hookPriorities: { 'test:hook': -5 },
        }),
      });
      await loader.load('high', {
        create: () => ({
          hooks: { 'test:hook': () => order.push('high') },
          hookPriorities: { 'test:hook': 5 },
        }),
      });
      await loader.load('plain', {
        create: () => ({ hooks: { 'test:hook': () => order.push('default') } }),
      });

      core.hooks.notifyHooks('test:hook', {});
      expect(order).toEqual(['high', 'default', 'low']);
    });

    it('should register tools via registerTools callback', async () => {
      let registryRef: any = null;
      const extModule = {
        create: (_c: LoaderCore) => ({
          registerTools: (registry: any) => {
            registryRef = registry;
            registry.register('my-tool', {
              metadata: { sideEffects: false, difficulty: 1 },
              toToolDef: () => ({ type: 'function', function: { name: 'my-tool', description: '', parameters: { type: 'object', properties: {}, required: [] } } }),
              execute: () => 'result',
            });
          },
        }),
      };

      await loader.load('test', extModule);
      expect(registryRef).toBe(core.toolRegistry);
      expect(core.toolRegistry.has('my-tool')).toBe(true);
    });

    it('should handle extensions without create function', async () => {
      const extInstance = { name: 'flat-ext', hooks: {} };
      const extModule = extInstance;

      const ext = await loader.load('flat', extModule);
      expect(ext).toBe(extInstance);
    });

    it('should return null when create returns null', async () => {
      const extModule = {
        create: () => null,
      };

      const ext = await loader.load('disabled', extModule);
      expect(ext).toBeNull();
      expect(loader.has('disabled')).toBe(false);
    });

    it('should handle extensions without hooks or registerTools', async () => {
      const extModule = {
        create: () => ({ name: 'minimal' }),
      };

      const ext = await loader.load('minimal', extModule);
      expect((ext as any).name).toBe('minimal');
    });
  });

  describe('unload()', () => {
    it('should call shutdown on unload', async () => {
      let shutdownCalled = false;
      const extModule = {
        create: () => ({
          name: 'test',
          shutdown: async () => { shutdownCalled = true; },
        }),
      };

      await loader.load('test', extModule);
      await loader.unload('test');
      expect(shutdownCalled).toBe(true);
      expect(loader.has('test')).toBe(false);
    });

    it('should propagate shutdown errors', async () => {
      const extModule = {
        create: () => ({
          shutdown: async () => { throw new Error('shutdown fail'); },
        }),
      };

      await loader.load('test', extModule);
      // Should throw
      await expect(loader.unload('test')).rejects.toThrow(
        "Extension 'test' shutdown failed: shutdown fail",
      );
    });

    it('should handle extensions without shutdown', async () => {
      const extModule = {
        create: () => ({ name: 'no-shutdown' }),
      };

      await loader.load('test', extModule);
      await loader.unload('test');
      expect(loader.has('test')).toBe(false);
    });

    it('should only remove this extension\'s handlers, not others on the same hook', async () => {
      const extACalls: unknown[] = [];
      const extBCalls: unknown[] = [];

      // Load extension A with a handler on 'shared:hook'
      const extAModule = {
        create: () => ({
          name: 'extA',
          hooks: {
            'shared:hook': (data: unknown) => extACalls.push(data),
          },
        }),
      };

      // Load extension B with a handler on the same 'shared:hook'
      const extBModule = {
        create: () => ({
          name: 'extB',
          hooks: {
            'shared:hook': (data: unknown) => extBCalls.push(data),
          },
        }),
      };

      await loader.load('extA', extAModule);
      await loader.load('extB', extBModule);

      // Both handlers should fire
      core.hooks.notifyHooks('shared:hook', { from: 'emit' });
      expect(extACalls).toEqual([{ from: 'emit' }]);
      expect(extBCalls).toEqual([{ from: 'emit' }]);

      // Unload extension A
      await loader.unload('extA');
      expect(loader.has('extA')).toBe(false);
      expect(loader.has('extB')).toBe(true);

      // Only extension B's handler should fire now
      extACalls.length = 0;
      extBCalls.length = 0;
      core.hooks.notifyHooks('shared:hook', { from: 'emit2' });
      expect(extACalls).toEqual([]); // A's handler removed
      expect(extBCalls).toEqual([{ from: 'emit2' }]); // B's handler still works
    });

    it('removes tools from registry on unload', async () => {
      const extModule = {
        create: () => ({
          name: 'tool-ext',
          hooks: {
            [HOOKS.TOOLS_REGISTER]: async (registry: any) => {
              registry.register('my-tool', {
                metadata: { sideEffects: false, difficulty: 1 },
                toToolDef: () => ({ type: 'function', function: { name: 'my-tool', description: '', parameters: { type: 'object', properties: {}, required: [] } } }),
                execute: () => 'result',
              });
              registry.register('another-tool', {
                metadata: { sideEffects: false, difficulty: 1 },
                toToolDef: () => ({ type: 'function', function: { name: 'another-tool', description: '', parameters: { type: 'object', properties: {}, required: [] } } }),
                execute: () => 'result2',
              });
            },
          },
        }),
      };

      await loader.load('tool-ext', extModule);
      expect(core.toolRegistry.has('my-tool')).toBe(true);
      expect(core.toolRegistry.has('another-tool')).toBe(true);

      // Pre-existing tool should survive unload
      core.toolRegistry.register('shared-tool', {
        metadata: { sideEffects: false, difficulty: 1 },
        toToolDef: () => ({ type: 'function', function: { name: 'shared-tool', description: '', parameters: { type: 'object', properties: {}, required: [] } } }),
        execute: async () => 'shared',
      });
      expect(core.toolRegistry.has('shared-tool')).toBe(true);

      await loader.unload('tool-ext');

      // Tools from unloaded extension should be removed
      expect(core.toolRegistry.has('my-tool')).toBe(false);
      expect(core.toolRegistry.has('another-tool')).toBe(false);
      // Pre-existing tool should still be there
      expect(core.toolRegistry.has('shared-tool')).toBe(true);
    });

    it('does not track tools for extensions that did not register any', async () => {
      const extModule = {
        create: () => ({
          name: 'no-tools',
          hooks: {},
        }),
      };

      await loader.load('no-tools', extModule);
      // Should not throw or cause issues
      await loader.unload('no-tools');
      expect(loader.has('no-tools')).toBe(false);
    });
  });

  describe('all()', () => {
    it('should return all loaded extensions', async () => {
      await loader.load('a', { create: () => ({ name: 'a' }) });
      await loader.load('b', { create: () => ({ name: 'b' }) });

      const all = loader.all();
      expect(all.length).toBe(2);
      expect(all.map(([name]) => name)).toEqual(['a', 'b']);
    });
  });

  describe('get()', () => {
    it('should return undefined for unloaded extensions', () => {
      expect(loader.get('nonexistent')).toBeUndefined();
    });

    it('should return the extension instance', async () => {
      const expected = { name: 'test' };
      await loader.load('test', { create: () => expected });
      expect(loader.get('test')).toBe(expected);
    });
  });

  describe('metadata methods', () => {
    it('getProvides returns provides for loaded extension', async () => {
      await loader.load('test', {
        create: () => ({ name: 'test' }),
      }, { provides: ['tools'] });
      expect(loader.getProvides('test')).toEqual(['tools']);
    });

    it('getProvides returns undefined for unknown extension', () => {
      expect(loader.getProvides('unknown')).toBeUndefined();
    });

    it('getDependsOn returns dependsOn for loaded extension', async () => {
      await loader.load('test', {
        create: () => ({ name: 'test' }),
      }, { dependsOn: ['dep1'] });
      expect(loader.getDependsOn('test')).toEqual(['dep1']);
    });

    it('getDependsOn returns undefined for unknown extension', () => {
      expect(loader.getDependsOn('unknown')).toBeUndefined();
    });

    it('hasCapability returns true when extension provides capability', async () => {
      await loader.load('test', {
        create: () => ({ name: 'test' }),
      }, { provides: ['tools'] });
      expect(loader.hasCapability('tools')).toBe(true);
    });

    it('hasCapability returns false when no extension provides capability', () => {
      expect(loader.hasCapability('nonexistent')).toBe(false);
    });

    it('getProviders returns extensions providing a capability', async () => {
      await loader.load('ext1', { create: () => ({ name: 'ext1' }) }, { provides: ['tools'] });
      await loader.load('ext2', { create: () => ({ name: 'ext2' }) }, { provides: ['tools'] });
      const providers = loader.getProviders('tools');
      expect(providers).toContain('ext1');
      expect(providers).toContain('ext2');
    });

    it('getProviders returns empty array when no providers', () => {
      expect(loader.getProviders('nonexistent')).toEqual([]);
    });

    it('entryPoints returns entry point paths', async () => {
      await loader.load('test', { create: () => ({ name: 'test' }) });
      expect(loader.entryPoints()).toBeDefined();
    });

    it('cleanup calls SHUTDOWN_CLEANUP hook', async () => {
      let shutdownCalled = false;
      core.hooks.on('shutdown:cleanup', () => { shutdownCalled = true; });
      await loader.cleanup();
      expect(shutdownCalled).toBe(true);
    });
  });
});

// ── Pool-runner wire factories (descriptor collection) ──────────────────────

import { entryPointToFileUrl, resolveExtensionPath } from '../../src/core/extensions/extensions.ts';
import { WIRE_FACTORIES_EXPORT } from '../../src/core/tool-exec-protocol.ts';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

describe('ExtensionLoader wire tool descriptors', () => {
  let core: LoaderCore;
  let loader: ExtensionLoader;

  beforeEach(() => {
    core = {
      hooks: createHooks(),
      toolRegistry: createToolRegistry(),
      services: createServiceRegistry(),
      configRegistry: new ConfigRegistry(),
      cliSubcommandRegistry: createSubcommandRegistry(),
      completion: createCompletionService(),
    };
    loader = new ExtensionLoader(core);
  });

  it('collects the real alias entries as per-tool descriptors and clears them on unload', async () => {
    await loader.load('core-tools', '@extensions/core-tools/index.ts');
    const coreDescs = loader.wireToolDescriptors();
    expect(coreDescs.map((d) => d.tool).sort()).toEqual([
      'find',
      'grep',
      'project_info',
      'read',
    ]);
    for (const d of coreDescs) {
      expect(d.factory).toBe(WIRE_FACTORIES_EXPORT);
      expect(d.module).toBe(pathToFileURL(join(resolveExtensionPath('@extensions'), 'core-tools/index.ts')).href);
    }

    await loader.load('bash-tool', '@extensions/bash-tool/index.ts');
    expect(loader.wireToolDescriptors().map((d) => d.tool).sort()).toEqual([
      'bash',
      'find',
      'grep',
      'project_info',
      'read',
    ]);

    await loader.unload('core-tools');
    const left = loader.wireToolDescriptors();
    expect(left.map((d) => d.tool)).toEqual(['bash']);
  });

  it('a namespace-object double (no module URL) contributes no descriptors', async () => {
    const instance = await loader.load('dbl', {
      create: () => ({ name: 'dbl' }),
      [WIRE_FACTORIES_EXPORT]: { dbltool: () => ({}) },
    });
    expect(instance).not.toBeNull();
    expect(loader.wireToolDescriptors()).toEqual([]);
  });

  describe('entryPointToFileUrl', () => {
    it('maps alias entries through the extension layout, normalizing bare dirs', () => {
      const root = resolveExtensionPath('@extensions');
      expect(entryPointToFileUrl('@extensions/core-tools/index.ts')).toBe(
        pathToFileURL(join(root, 'core-tools/index.ts')).href,
      );
      // A bare alias dir gets the index.ts import() would land on.
      expect(entryPointToFileUrl('@extensions/core-tools')).toBe(
        pathToFileURL(join(root, 'core-tools/index.ts')).href,
      );
      expect(entryPointToFileUrl('@experimental')).toBe(
        pathToFileURL(join(resolveExtensionPath('@experimental'), 'index.ts')).href,
      );
    });

    it('maps ROOT_DIR-relative discovery paths the way load() resolves them', () => {
      // ROOT_DIR is src/ (same base load() uses for non-alias entries).
      const srcRoot = resolve(resolveExtensionPath('@extensions'), '..');
      expect(entryPointToFileUrl('./extensions/foo/index.ts')).toBe(
        pathToFileURL(resolve(srcRoot, './extensions/foo/index.ts')).href,
      );
    });

    it('refuses bare specifiers with no filesystem layout', () => {
      expect(entryPointToFileUrl('@scope/pkg')).toBeNull();
    });
  });
});
