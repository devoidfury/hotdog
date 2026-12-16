import { describe, it, expect } from 'bun:test';
import { parseCommand, Command } from '../../src/core/commands.ts';
import { createCommandRegistry } from '../../src/core/extensions/registries.ts';

describe('parseCommand', () => {
  it('parses help, quit, exit, clear commands', () => {
    expect(parseCommand('help')).toEqual({ type: Command.Help, value: null });
    expect(parseCommand('quit')).toEqual({ type: Command.Quit, value: null });
    expect(parseCommand('exit')).toEqual({ type: Command.Quit, value: null });
    expect(parseCommand('clear')).toEqual({ type: Command.Clear, value: null });
    expect(parseCommand('redraw')).toEqual({ type: Command.Redraw, value: null });
  });

  it('parses clear with profile name', () => {
    expect(parseCommand('clear explorer')).toEqual({ type: Command.Clear, value: 'explorer' });
    expect(parseCommand('clear ')).toEqual({ type: Command.Clear, value: null });
    expect(parseCommand('clear  coding  ')).toEqual({ type: Command.Clear, value: 'coding' });
  });

  it('parses toggle commands', () => {
    expect(parseCommand('tools')).toEqual({ type: Command.Tools, value: null });
    expect(parseCommand('thinking')).toEqual({ type: Command.Thinking, value: null });
    expect(parseCommand('tokens')).toEqual({ type: Command.Tokens, value: null });
    expect(parseCommand('regenerate')).toEqual({ type: Command.Regenerate, value: null });
  });

  it('parses /tools with an argument (list) and trims it', () => {
    expect(parseCommand('tools list')).toEqual({ type: Command.Tools, value: 'list' });
    expect(parseCommand('tools  list ')).toEqual({ type: Command.Tools, value: 'list' });
    expect(parseCommand('tools')).toEqual({ type: Command.Tools, value: null });
  });

  it('parses reasoning command with levels', () => {
    expect(parseCommand('reasoning')).toEqual({ type: Command.Reasoning, value: null });
    expect(parseCommand('reasoning high')).toEqual({ type: Command.Reasoning, value: 'high' });
    expect(parseCommand('reasoning none')).toEqual({ type: Command.Reasoning, value: 'none' });
    expect(parseCommand('reasoning minimal')).toEqual({ type: Command.Reasoning, value: 'minimal' });
    expect(parseCommand('reasoning low')).toEqual({ type: Command.Reasoning, value: 'low' });
    expect(parseCommand('reasoning xhigh')).toEqual({ type: Command.Reasoning, value: 'xhigh' });
    expect(parseCommand('reasoning max')).toEqual({ type: Command.Reasoning, value: 'max' });
    expect(parseCommand('reasoning unset')).toEqual({ type: Command.Reasoning, value: 'unset' });
  });

  it('parses extension-handled commands and unknowns', () => {
    expect(parseCommand('models')).toEqual({ type: Command.Unknown, value: 'models' });
    expect(parseCommand('model qwen3.5')).toEqual({ type: Command.Unknown, value: 'model qwen3.5' });
    expect(parseCommand('compact')).toEqual({ type: Command.Unknown, value: 'compact' });
    expect(parseCommand('cancel')).toEqual({ type: Command.Unknown, value: 'cancel' });
    expect(parseCommand('foobar')).toEqual({ type: Command.Unknown, value: 'foobar' });
    expect(parseCommand('')).toEqual({ type: Command.Unknown, value: null });
  });

  it('parses channel commands', () => {
    expect(parseCommand('sessions')).toEqual({ type: Command.Sessions, value: null });
    expect(parseCommand('attach abc')).toEqual({ type: Command.Attach, value: 'abc' });
    expect(parseCommand('detach abc')).toEqual({ type: Command.Detach, value: 'abc' });
    expect(parseCommand('switch abc')).toEqual({ type: Command.Switch, value: 'abc' });
  });

  it('is case-sensitive and does not trim whitespace-only input', () => {
    expect(parseCommand('HELP').type).toBe(Command.Unknown);
    expect(parseCommand('help   ')).toEqual({ type: Command.Unknown, value: 'help   ' });
    expect(parseCommand('   ')).toEqual({ type: Command.Unknown, value: '   ' });
  });
});

describe('parseCommand with registry', () => {
  it('returns custom command when registered', () => {
    const registry = createCommandRegistry();
    registry.register('skill', { matches: (cmd) => cmd.startsWith('skill:') });
    registry.register('compact', { matches: (cmd) => cmd.startsWith('compact') && !cmd.startsWith('compact:') });

    const result1 = parseCommand('skill:rust-guidelines', registry);
    expect(result1.type).toBe('skill');
    expect(result1._customCommand).toBe('skill');
    expect(result1.value).toBe('skill:rust-guidelines');

    const result2 = parseCommand('compact 10', registry);
    expect(result2.type).toBe('compact');
    expect(result2._customCommand).toBe('compact');
    expect(result2.value).toBe('compact 10');
  });

  it('passes full command value to custom commands', () => {
    const registry = createCommandRegistry();
    registry.register('prompt', { matches: (cmd) => cmd.startsWith('prompt:') });

    const result = parseCommand('prompt:my-prompt some args', registry);
    expect(result.type).toBe('prompt');
    expect(result.value).toBe('prompt:my-prompt some args');
  });
});

describe('parseCommand — undo / rewind / fork', () => {
  it('parses undo without a value', () => {
    expect(parseCommand('undo')).toEqual({ type: Command.Undo, value: null });
  });

  it('parses rewind with an optional argument', () => {
    expect(parseCommand('rewind')).toEqual({ type: Command.Rewind, value: null });
    expect(parseCommand('rewind 3')).toEqual({ type: Command.Rewind, value: '3' });
    expect(parseCommand('rewind ')).toEqual({ type: Command.Rewind, value: null });
  });

  it('parses fork with an optional turns count and prompt', () => {
    expect(parseCommand('fork')).toEqual({ type: Command.Fork, value: null });
    expect(parseCommand('fork 2')).toEqual({ type: Command.Fork, value: '2' });
    expect(parseCommand('fork try this')).toEqual({ type: Command.Fork, value: 'try this' });
    expect(parseCommand('fork 2 try this')).toEqual({ type: Command.Fork, value: '2 try this' });
  });

  it('undo with an argument is not a core command', () => {
    expect(parseCommand('undo 2').type).toBe(Command.Unknown);
  });

  it('parses new without an argument', () => {
    expect(parseCommand('new')).toEqual({ type: Command.New, value: null });
    expect(parseCommand('new foo').type).toBe(Command.Unknown);
  });
});
