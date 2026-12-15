import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import type { DeviceCommand } from '@link-claude/protocol';
import { ApprovalManager } from '../src/approval.js';
import { Runner } from '../src/runner.js';
import { Store } from '../src/store.js';
import { MockAgentDriver, submit, target, temporaryState, waitFor, workspace } from './helpers.js';

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
  const stateDir = temporaryState();
  cleanup.push(stateDir);
  const store = new Store(stateDir);
  const driver = new MockAgentDriver();
  driver.handler = async (request) => ({
    sdkSessionId: crypto.randomUUID(),
    result: `done: ${request.text}`,
    isError: false,
    subtype: 'success',
  });
  const approvals = new ApprovalManager(store, 1000);
  const runner = new Runner(store, driver, [workspace], approvals, stateDir);
  return { stateDir, store, driver, approvals, runner, deviceId: crypto.randomUUID(), route: target() };
}

function deletion(sessionId: string): Extract<DeviceCommand, { type: 'session.delete' }> {
  return {
    v: 1,
    type: 'session.delete',
    requestId: crypto.randomUUID(),
    commandId: crypto.randomUUID(),
    sessionId,
  };
}

describe('session deletion', () => {
  it('removes target content, preserves other sessions, and compacts a durable new stream', async () => {
    const { stateDir, store, runner, driver, deviceId, route } = setup();
    const first = submit(undefined, 'first secret prompt');
    runner.submit(first, deviceId, route);
    await waitFor(() => store.getCommand(first.commandId)?.status === 'succeeded');
    const firstSessionId = driver.calls[0]!.sessionId;
    const second = submit(undefined, 'second surviving prompt');
    runner.submit(second, deviceId, route);
    await waitFor(() => store.getCommand(second.commandId)?.status === 'succeeded');
    const secondSessionId = driver.calls[1]!.sessionId;
    const previousStreamId = store.streamId;
    const command = deletion(firstSessionId);

    const result = await runner.deleteSession(command, deviceId, route);
    expect(result).toMatchObject({ kind: 'accepted', status: 'succeeded' });
    expect((await runner.deleteSession(command, deviceId, route)).kind).toBe('duplicate');
    expect(driver.deletions).toHaveLength(1);
    expect(store.getSession(firstSessionId)).toBeUndefined();
    expect(store.listSessions().map((session) => session.id)).toEqual([secondSessionId]);
    expect(() => store.getCommandRequest(first.commandId)).toThrow('command_not_found');

    const nextStreamId = store.streamId;
    expect(nextStreamId).not.toBe(previousStreamId);
    const events = store.eventsAfter(0);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.every((event) => event.streamId === nextStreamId)).toBe(true);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('first secret prompt');
    expect(serialized).toContain('second surviving prompt');
    store.close();

    const reopened = new Store(stateDir);
    expect(reopened.streamId).toBe(nextStreamId);
    expect(reopened.eventsAfter(0).map((event) => event.seq)).toEqual(events.map((event) => event.seq));
    reopened.close();
  });

  it('rejects active sessions without touching resume data', async () => {
    const { store, runner, driver, deviceId, route } = setup();
    let release!: (value: { sdkSessionId: string; result: string; isError: boolean; subtype: string }) => void;
    driver.handler = () => new Promise((resolve) => { release = resolve; });
    const prompt = submit();
    runner.submit(prompt, deviceId, route);
    await waitFor(() => driver.calls.length === 1);
    const sessionId = driver.calls[0]!.sessionId;

    const result = await runner.deleteSession(deletion(sessionId), deviceId, route);
    expect(result).toMatchObject({ status: 'rejected', result: { error: 'session_busy' } });
    expect(driver.deletions).toHaveLength(0);
    expect(store.getSession(sessionId)).toBeDefined();

    release({ sdkSessionId: crypto.randomUUID(), result: 'done', isError: false, subtype: 'success' });
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'succeeded');
    store.close();
  });

  it('keeps SQLite intact after a filesystem failure and allows a new retry', async () => {
    const { store, runner, driver, deviceId, route } = setup();
    const prompt = submit();
    runner.submit(prompt, deviceId, route);
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'succeeded');
    const sessionId = driver.calls[0]!.sessionId;
    const streamId = store.streamId;
    driver.deleteSession = async () => { throw new Error('disk failure'); };

    const failed = await runner.deleteSession(deletion(sessionId), deviceId, route);
    expect(failed).toMatchObject({ status: 'failed', result: { error: 'disk failure' } });
    expect(store.getSession(sessionId)).toBeDefined();
    expect(store.streamId).toBe(streamId);

    driver.deleteSession = MockAgentDriver.prototype.deleteSession;
    const retried = await runner.deleteSession(deletion(sessionId), deviceId, route);
    expect(retried).toMatchObject({ kind: 'accepted', status: 'succeeded' });
    expect(store.getSession(sessionId)).toBeUndefined();
    store.close();
  });

  it('removes approval-response receipts and their tool input', async () => {
    const { store, runner, driver, approvals, deviceId, route } = setup();
    driver.handler = async (request) => {
      const approval = await request.requestApproval({ toolUseId: 'secret-tool', toolName: 'Bash', input: { command: 'pwd' } });
      return { sdkSessionId: crypto.randomUUID(), result: approval.reason, isError: false, subtype: 'success' };
    };
    const prompt = submit(undefined, 'approval prompt');
    runner.submit(prompt, deviceId, route);
    await waitFor(() => store.pendingApprovals().length === 1);
    const approval = store.pendingApprovals()[0]!;
    const decision = {
      v: 1 as const,
      type: 'approval.respond' as const,
      requestId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      approvalId: approval.approvalId,
      decision: 'approve' as const,
    };
    approvals.respond(decision, deviceId, route);
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'succeeded');
    const sessionId = driver.calls[0]!.sessionId;

    await runner.deleteSession(deletion(sessionId), deviceId, route);
    expect(() => store.getCommandRequest(decision.commandId)).toThrow('command_not_found');
    expect(JSON.stringify(store.eventsAfter(0))).not.toContain('pwd');
    store.close();
  });
});
