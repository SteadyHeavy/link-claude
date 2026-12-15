import { describe, expect, it, vi } from 'vitest';
import { CommandTracker, type SideEffectCommand } from '../src/commands';

function idFactory() {
  let value = 0;
  return () => {
    value += 1;
    return `10000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
  };
}

describe('CommandTracker', () => {
  it('retries an unacknowledged submit with the exact same request and command IDs', () => {
    const tracker = new CommandTracker(idFactory());
    const transport = vi.fn<(command: SideEffectCommand) => void>();
    const command = tracker.createSubmit('main', 'hello', undefined, 'plan');

    tracker.send(command, transport);
    tracker.retry(command.commandId, transport);

    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0]?.[0]).toBe(command);
    expect(transport.mock.calls[1]?.[0]).toBe(command);
    expect(transport.mock.calls[0]?.[0].requestId).toBe(command.requestId);
    expect(transport.mock.calls[0]?.[0].commandId).toBe(command.commandId);
    expect(command).toMatchObject({ permissionMode: 'plan' });
    expect(tracker.pending()).toEqual([{ command, attempts: 2 }]);

    tracker.acknowledge(command.commandId);
    expect(tracker.pending()).toEqual([]);
    expect(tracker.retry(command.commandId, transport)).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('creates fresh IDs for every new operation', () => {
    const tracker = new CommandTracker(idFactory());
    const first = tracker.createSubmit('main', 'first');
    const second = tracker.createSubmit('main', 'second');

    expect(second.commandId).not.toBe(first.commandId);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.commandId).not.toBe(first.requestId);
  });

  it('uses independent command IDs for cancellation and approval responses', () => {
    const tracker = new CommandTracker(idFactory());
    const submit = tracker.createSubmit('main', 'run');
    const cancel = tracker.createCancel(submit.commandId);
    const approval = tracker.createApprovalResponse('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'approve');

    expect(cancel).toEqual(expect.objectContaining({
      type: 'command.cancel',
      targetCommandId: submit.commandId,
    }));
    expect(cancel.commandId).not.toBe(submit.commandId);
    expect(approval).toEqual(expect.objectContaining({
      type: 'approval.respond',
      approvalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      decision: 'approve',
    }));
    expect(approval.commandId).not.toBe(cancel.commandId);
    expect(approval.commandId).not.toBe(submit.commandId);
  });

  it('retries session deletion with the same session and command ID', () => {
    const tracker = new CommandTracker(idFactory());
    const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const command = tracker.createSessionDelete(sessionId);
    const transport = vi.fn<(command: SideEffectCommand) => void>();
    tracker.send(command, transport);
    tracker.retry(command.commandId, transport);

    expect(command).toMatchObject({ type: 'session.delete', sessionId });
    expect(transport.mock.calls.map(([value]) => value)).toEqual([command, command]);
  });

  it('does not carry pending side effects across a reload-shaped tracker instance', () => {
    const transport = vi.fn<(command: SideEffectCommand) => void>();
    const firstPage = new CommandTracker(idFactory());
    const command = firstPage.createSubmit('main', 'do not replay on reload');
    firstPage.send(command, transport);
    expect(transport).toHaveBeenCalledTimes(1);

    const reloadedPage = new CommandTracker(idFactory());
    expect(reloadedPage.pending()).toEqual([]);
    expect(reloadedPage.retry(command.commandId, transport)).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
