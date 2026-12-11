import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export interface PolicyDecision {
  decision: 'allow' | 'ask' | 'deny';
  reason: string;
}

const filePathFields: Record<string, string> = {
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
  LS: 'path',
};

const readOnlyTools = new Set(['Read', 'Glob', 'Grep', 'LS']);
const writeTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const approvalTools = new Set(['Bash', 'WebFetch', 'WebSearch', 'Task']);

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function canonicalPath(root: string, input: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const candidate = resolve(canonicalRoot, input);
  if (!inside(canonicalRoot, candidate)) throw new Error('Path leaves the workspace');

  let existing = candidate;
  while (!inside(canonicalRoot, existing)) throw new Error('Path leaves the workspace');
  for (;;) {
    try {
      const canonical = await realpath(existing);
      if (!inside(canonicalRoot, canonical)) throw new Error('Path resolves outside the workspace');
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) throw new Error('No existing workspace ancestor');
      existing = parent;
    }
  }
}

function stringField(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Missing ${field}`);
  return value;
}

export async function evaluateToolPolicy(
  workspaceRoot: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<PolicyDecision> {
  try {
    if (toolName === 'TodoWrite') return { decision: 'allow', reason: 'Internal task list' };
    if (toolName === 'Bash') {
      stringField(input, 'command');
      return { decision: 'ask', reason: 'Bash requires one-time human approval' };
    }
    if (approvalTools.has(toolName)) {
      return { decision: 'ask', reason: `${toolName} requires one-time human approval` };
    }

    const pathField = filePathFields[toolName];
    if (pathField) {
      await canonicalPath(workspaceRoot, stringField(input, pathField));
    } else if (toolName === 'Glob' || toolName === 'Grep') {
      const path = input.path;
      if (path !== undefined) await canonicalPath(workspaceRoot, stringField(input, 'path'));
      for (const field of ['pattern', 'glob']) {
        const value = input[field];
        if (typeof value === 'string' && (isAbsolute(value) || value.split(/[\\/]/).includes('..'))) {
          return { decision: 'deny', reason: `${field} can leave the workspace` };
        }
      }
    } else {
      return { decision: 'deny', reason: `Unknown tool: ${toolName}` };
    }

    if (readOnlyTools.has(toolName)) return { decision: 'allow', reason: 'Workspace read' };
    if (writeTools.has(toolName)) return { decision: 'ask', reason: 'Workspace write requires approval' };
    return { decision: 'deny', reason: 'No policy decision available' };
  } catch (error) {
    return { decision: 'deny', reason: error instanceof Error ? error.message : 'Policy check failed' };
  }
}
