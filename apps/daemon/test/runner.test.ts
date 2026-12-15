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

function setup() {
  const stateDir = temporaryState();
  cleanup.push(stateDir);
  const store = new Store(stateDir);
  const driver = new MockAgentDriver();
  const approvals = new ApprovalManager(store, 1000);
  const runner = new Runner(store, driver, [workspace], approvals, stateDir);
  const deviceId = crypto.randomUUID();
  const route = target();
  return { stateDir, store, driver, approvals, runner, deviceId, route };
}

describe('command idempotency and event stream', () => {
  it('executes an identical command once and rejects a conflicting reuse', async () => {
    const { store, driver, runner, deviceId, route } = setup();
    const command = submit();
    const first = runner.submit(command, deviceId, route);
    const second = runner.submit(command, deviceId, route);
    const conflict = runner.submit(submit(command.commandId, 'different'), deviceId, route);
    expect(first.kind).toBe('accepted');
    expect(second.kind).toBe('duplicate');
    expect(conflict.kind).toBe('conflict');
    await waitFor(() => store.getCommand(command.commandId)?.status === 'succeeded');
    expect(driver.calls).toHaveLength(1);
    expect(store.listSessions()).toHaveLength(1);
    const events = store.eventsAfter(0);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.filter((event) => event.kind === 'command.ack')).toHaveLength(2);
    expect(store.eventsAfter(3).every((event) => event.seq > 3)).toBe(true);
    store.close();
  });

  it('persists the selected permission mode and includes it in command idempotency', async () => {
    const { store, driver, runner, deviceId, route } = setup();
    const command = { ...submit(), permissionMode: 'plan' as const };
    runner.submit(command, deviceId, route);
    await waitFor(() => store.getCommand(command.commandId)?.status === 'succeeded');

    expect(driver.calls[0]?.permissionMode).toBe('plan');
    expect(runner.submit({ ...command, permissionMode: 'auto' }, deviceId, route).kind).toBe('conflict');
    store.close();
  });

  it('keeps one active run per workspace', async () => {
    const { store, driver, runner, deviceId, route } = setup();
    let release!: (value: { result: string; isError: boolean; subtype: string }) => void;
    driver.handler = () => new Promise((resolve) => { release = resolve; });
    const first = submit();
    const second = submit();
    runner.submit(first, deviceId, route);
    runner.submit(second, deviceId, route);
    await waitFor(() => driver.calls.length === 1);
    expect(store.getCommand(second.commandId)?.status).toBe('queued');
    release({ result: 'done', isError: false, subtype: 'success' });
    await waitFor(() => driver.calls.length === 2);
    release({ result: 'done', isError: false, subtype: 'success' });
    await waitFor(() => store.getCommand(second.commandId)?.status === 'succeeded');
    store.close();
  });
});
