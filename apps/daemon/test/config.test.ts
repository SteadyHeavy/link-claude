import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceSchema, type Workspace } from '@link-claude/protocol';
import { appendNewWorkspaces, resolveRuntimeWorkspaces } from '../src/config.js';
import { temporaryState } from './helpers.js';

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const path = temporaryState();
  cleanup.push(path);
  return path;
}

function configured(id: string, root: string): Workspace {
  return { id, name: id, root };
}

describe('runtime workspace discovery', () => {
  it('lists only immediate visible real directories with stable protocol-valid entries', () => {
    const home = temporaryDirectory();
    mkdirSync(join(home, 'Alpha'));
    mkdirSync(join(home, '中文 目录'));
    mkdirSync(join(home, 'nested'));
    mkdirSync(join(home, 'nested', 'child'));
    mkdirSync(join(home, '.hidden'));
    writeFileSync(join(home, 'notes.txt'), 'not a workspace');
    symlinkSync(join(home, 'Alpha'), join(home, 'linked'), 'dir');

    const options = { homeDirectory: home };
    const result = resolveRuntimeWorkspaces([], options);

    expect(result.map((workspace) => workspace.name)).toEqual(['home', 'Alpha', 'nested', '中文 目录']);
    expect(result.map((workspace) => workspace.root)).toEqual([
      realpathSync(home),
      realpathSync(join(home, 'Alpha')),
      realpathSync(join(home, 'nested')),
      realpathSync(join(home, '中文 目录')),
    ]);
    for (const workspace of result) workspaceSchema.parse(workspace);
    expect(resolveRuntimeWorkspaces([], options)).toEqual(result);
  });

  it('adds newly created folders on refresh with stable existing IDs', () => {
    const home = temporaryDirectory();
    mkdirSync(join(home, 'first'));
    const current = resolveRuntimeWorkspaces([], { homeDirectory: home });
    const homeId = current[0]!.id;
    const firstId = current[1]!.id;
    mkdirSync(join(home, 'second'));

    appendNewWorkspaces(current, resolveRuntimeWorkspaces([], { homeDirectory: home }));

    expect(current.map((workspace) => workspace.name)).toEqual(['home', 'first', 'second']);
    expect(current[0]?.id).toBe(homeId);
    expect(current[1]?.id).toBe(firstId);
    appendNewWorkspaces(current, []);
    expect(current.map((workspace) => workspace.name)).toEqual(['home', 'first', 'second']);
  });

  it('preserves configured entries and deduplicates their roots', () => {
    const home = temporaryDirectory();
    const project = join(home, 'project');
    mkdirSync(project);
    const result = resolveRuntimeWorkspaces([
      configured('custom', project),
      configured('alias', project),
    ], { homeDirectory: home });

    expect(result).toEqual([
      { id: 'custom', name: 'custom', root: realpathSync(project) },
      {
        id: `home-${createHash('sha256').update(realpathSync(home)).digest('hex').slice(0, 24)}`,
        name: 'home',
        root: realpathSync(home),
      },
    ]);

    const other = temporaryDirectory();
    expect(() => resolveRuntimeWorkspaces([
      configured('duplicate', project),
      configured('duplicate', other),
    ], { homeDirectory: home })).toThrow('Duplicate workspace ID: duplicate');
  });

  it('uses deterministic suffixes for ID collisions and truncates long names', () => {
    const home = temporaryDirectory();
    const reservedRoot = temporaryDirectory();
    const discoveredRoot = join(home, 'folder');
    mkdirSync(discoveredRoot);
    const longName = 'x'.repeat(105);
    mkdirSync(join(home, longName));
    const canonicalRoot = realpathSync(discoveredRoot);
    const baseId = `home-${createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 24)}`;

    const options = { homeDirectory: home };
    const result = resolveRuntimeWorkspaces([configured(baseId, reservedRoot)], options);
    const discovered = result.find((workspace) => workspace.root === canonicalRoot);

    expect(discovered?.id).toBe(`${baseId}-2`);
    expect(result.find((workspace) => workspace.root === realpathSync(join(home, longName)))?.name).toHaveLength(100);
    expect(resolveRuntimeWorkspaces([configured(baseId, reservedRoot)], options)).toEqual(result);
  });

  it('keeps configured workspaces within the 100-entry limit and warns about omissions', () => {
    const home = temporaryDirectory();
    const reservedRoot = temporaryDirectory();
    for (let index = 0; index < 101; index += 1) {
      mkdirSync(join(home, `dir-${String(index).padStart(3, '0')}`));
    }
    const warnings: string[] = [];
    const result = resolveRuntimeWorkspaces([configured('default', reservedRoot)], {
      homeDirectory: home,
      warn: (message) => warnings.push(message),
    });

    expect(result).toHaveLength(100);
    expect(result[0]?.id).toBe('default');
    expect(result[1]?.name).toBe('home');
    expect(result.slice(2).map((workspace) => workspace.name)).toEqual(
      Array.from({ length: 98 }, (_, index) => `dir-${String(index).padStart(3, '0')}`),
    );
    expect(warnings).toEqual(['Home workspace discovery stopped at the 100-workspace limit']);
  });

  it('retains configured workspaces when home discovery fails', () => {
    const root = temporaryDirectory();
    const missingHome = join(temporaryDirectory(), 'missing');
    const warnings: string[] = [];
    const result = resolveRuntimeWorkspaces([configured('default', root)], {
      homeDirectory: missingHome,
      warn: (message) => warnings.push(message),
    });

    expect(result).toEqual([{ id: 'default', name: 'default', root: realpathSync(root) }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Home workspace discovery failed:');
  });
});
