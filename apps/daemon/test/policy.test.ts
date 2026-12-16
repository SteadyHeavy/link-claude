import { describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateToolPolicy } from '../src/policy.js';
import { temporaryState } from './helpers.js';

describe('tool policy', () => {
  it('defers workspace reads, writes and Bash to native Claude permissions, and denies escapes', async () => {
    const root = temporaryState();
    writeFileSync(join(root, 'inside.txt'), 'ok');
    expect((await evaluateToolPolicy(root, 'Read', { file_path: 'inside.txt' })).decision).toBe('defer');
    expect((await evaluateToolPolicy(root, 'Write', { file_path: 'new.txt' })).decision).toBe('defer');
    expect((await evaluateToolPolicy(root, 'Bash', { command: 'pwd' })).decision).toBe('defer');
    expect((await evaluateToolPolicy(root, 'Read', { file_path: '../outside' })).decision).toBe('deny');
    expect((await evaluateToolPolicy(root, 'UnknownTool', {})).decision).toBe('deny');
  });

  it('defers current and legacy subagent tools to native Claude permissions', async () => {
    const root = temporaryState();
    for (const toolName of ['Agent', 'Task']) {
      const result = await evaluateToolPolicy(root, toolName, {
        description: 'Explore the workspace',
        prompt: 'Read only',
        subagent_type: 'Explore',
      });
      expect(result).toEqual({
        decision: 'defer',
        reason: `${toolName} uses native Claude permissions`,
      });
    }
  });

  it('denies a symlink that resolves outside the workspace', async () => {
    const root = temporaryState();
    const outside = temporaryState();
    mkdirSync(join(root, 'nested'));
    symlinkSync(outside, join(root, 'nested', 'escape'), 'dir');
    expect((await evaluateToolPolicy(root, 'Read', { file_path: 'nested/escape/file.txt' })).decision).toBe('deny');
  });
});
