import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, AgentRunRequest, AgentRunResult, AgentSessionDeleteRequest } from '../src/agent.js';
import type { DeviceCommand, Target, Workspace } from '@link-claude/protocol';

export class MockAgentDriver implements AgentDriver {
  readonly calls: AgentRunRequest[] = [];
  readonly deletions: AgentSessionDeleteRequest[] = [];
  handler: (request: AgentRunRequest) => Promise<AgentRunResult> = async (request) => {
    request.emit('assistant.delta', { messageId: 'mock-message', blockIndex: 0, delta: 'ok' });
    request.emit('assistant.message', {
      messageId: 'mock-message',
      blockIndex: 0,
      content: [{ type: 'text', text: 'ok' }],
      corrected: false,
    });
    return { sdkSessionId: 'sdk-session', result: 'ok', isError: false, subtype: 'success' };
  };

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.calls.push(request);
    return this.handler(request);
  }

  async deleteSession(request: AgentSessionDeleteRequest): Promise<void> {
    this.deletions.push(request);
  }
}

export function temporaryState(): string {
  return mkdtempSync(join(tmpdir(), 'link-claude-test-'));
}

export const workspace: Workspace = { id: 'default', name: 'Default', root: '/tmp' };

export function target(): Target {
  return { deviceId: crypto.randomUUID(), connectionId: crypto.randomUUID() };
}

export function submit(commandId = crypto.randomUUID(), text = 'hello', sessionId?: string): Extract<DeviceCommand, { type: 'command.submit' }> {
  return {
    v: 1,
    type: 'command.submit',
    requestId: crypto.randomUUID(),
    commandId,
    workspaceId: workspace.id,
    ...(sessionId ? { sessionId } : {}),
    permissionMode: 'auto',
    text,
  };
}

export async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
