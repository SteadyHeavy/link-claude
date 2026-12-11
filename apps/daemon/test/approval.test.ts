import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { ApprovalManager } from '../src/approval.js';
import { Runner } from '../src/runner.js';
import { Store } from '../src/store.js';
import { MockAgentDriver, submit, target, temporaryState, waitFor, workspace } from './helpers.js';

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup(ttl = 1000) {
  const stateDir = temporaryState();
  cleanup.push(stateDir);
  const store = new Store(stateDir);
  const driver = new MockAgentDriver();
  driver.handler = async (request) => {
    const approval = await request.requestApproval({ toolUseId: 'tool-1', toolName: 'Bash', input: { command: 'pwd' } });
    return { result: approval.reason, isError: !approval.allow, subtype: approval.allow ? 'success' : 'error' };
  };
  const approvals = new ApprovalManager(store, ttl);
  const runner = new Runner(store, driver, [workspace], approvals, stateDir);
  return { store, driver, approvals, runner, deviceId: crypto.randomUUID(), route: target() };
}

describe('approval state machine', () => {
  it('allows once and makes duplicate decisions idempotent', async () => {
    const { store, approvals, runner, deviceId, route } = setup();
    const prompt = submit();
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
    expect(approvals.respond(decision, deviceId, route).kind).toBe('accepted');
    expect(approvals.respond(decision, deviceId, route).kind).toBe('duplicate');
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'succeeded');
    expect(store.getApproval(approval.approvalId)?.status).toBe('approved');
    store.close();
  });

  it('expires a pending approval and denies the SDK callback', async () => {
    const { store, runner, deviceId, route } = setup(20);
    const prompt = submit();
    runner.submit(prompt, deviceId, route);
    await waitFor(() => store.pendingApprovals().length === 1);
    const approval = store.pendingApprovals()[0]!;
    await waitFor(() => store.getApproval(approval.approvalId)?.status === 'expired');
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'failed');
    store.close();
  });

  it('cancels a waiting approval without waiting for its timeout', async () => {
    const { store, runner, deviceId, route } = setup(60_000);
    const prompt = submit();
    runner.submit(prompt, deviceId, route);
    await waitFor(() => store.pendingApprovals().length === 1);
    const approval = store.pendingApprovals()[0]!;
    runner.cancel({
      v: 1,
      type: 'command.cancel',
      requestId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      targetCommandId: prompt.commandId,
    }, deviceId, route);
    await waitFor(() => store.getCommand(prompt.commandId)?.status === 'cancelled');
    expect(store.getApproval(approval.approvalId)?.status).toBe('cancelled');
    store.close();
  });
});
