import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.js';
import { target, temporaryState, workspace } from './helpers.js';

describe('restart recovery and replay', () => {
  it('marks active work interrupted without rerunning it and preserves the stream', () => {
    const stateDir = temporaryState();
    const store = new Store(stateDir);
    const commandId = crypto.randomUUID();
    store.executeCommand({
      commandId,
      deviceId: crypto.randomUUID(),
      request: { type: 'command.submit', text: 'do not rerun' },
      target: target(),
      mutate: () => {
        const session = store.ensureSession(workspace.id, undefined, 'do not rerun');
        return { status: 'running', result: { sessionId: session.id }, workspaceId: workspace.id, sessionId: session.id };
      },
    });
    const before = store.latestSeq();
    store.recoverInterrupted();
    expect(store.getCommand(commandId)?.status).toBe('interrupted_unknown');
    const streamId = store.streamId;
    store.close();

    const reopened = new Store(stateDir);
    expect(reopened.streamId).toBe(streamId);
    expect(reopened.getCommand(commandId)?.status).toBe('interrupted_unknown');
    expect(reopened.latestSeq()).toBeGreaterThan(before);
    expect(reopened.eventsAfter(0).at(-1)?.seq).toBe(reopened.latestSeq());
    reopened.close();
  });
});
