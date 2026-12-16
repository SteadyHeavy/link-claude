import { describe, expect, it } from 'vitest';
import type { Approval, CommandInfo, Session, Snapshot, StreamEvent } from '@link-claude/protocol';
import {
  MAX_RETAINED_EVENTS,
  chatReducer,
  derivePendingApprovals,
  deriveTimeline,
  hasGap,
  initialChatState,
  needsReplay,
  replayAfterSeq,
  type ChatState,
} from '../src/reducer';

const STREAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STREAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMMAND = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const APPROVAL = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const REQUEST = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function event(
  seq: number,
  kind: StreamEvent['kind'],
  payload: unknown,
  overrides: Partial<StreamEvent> = {},
): StreamEvent {
  return {
    streamId: STREAM_A,
    seq,
    eventId: `00000000-0000-4000-8000-${seq.toString().padStart(12, '0')}`,
    kind,
    occurredAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    workspaceId: 'main',
    sessionId: SESSION,
    commandId: COMMAND,
    payload,
    ...overrides,
  };
}

function session(id = SESSION, workspaceId = 'main'): Session {
  return {
    id,
    workspaceId,
    title: 'Test session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function approval(status: Approval['status'] = 'pending'): Approval {
  return {
    approvalId: APPROVAL,
    commandId: COMMAND,
    toolUseId: 'tool-1',
    toolName: 'Bash',
    input: { command: 'pwd' },
    status,
    expiresAt: '2026-01-01T00:05:00.000Z',
    ...(status === 'pending' ? {} : { resolvedAt: '2026-01-01T00:01:00.000Z' }),
  };
}

function command(): CommandInfo {
  return {
    commandId: COMMAND,
    workspaceId: 'main',
    sessionId: SESSION,
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    streamId: STREAM_A,
    latestSeq: 0,
    workspaces: [{ id: 'main', name: 'Main', root: '/work/main' }],
    sessions: [session()],
    pendingApprovals: [],
    activeCommands: [],
    ...overrides,
  };
}

function withSnapshot(value?: Partial<Snapshot>): ChatState {
  return chatReducer(initialChatState(), { type: 'snapshot', snapshot: snapshot(value) });
}

describe('chatReducer seq handling', () => {
  it('deduplicates and sorts out-of-order events before deriving assistant text', () => {
    let state = withSnapshot();
    state = chatReducer(state, { type: 'event', event: event(2, 'assistant.delta', { delta: 'world' }) });
    state = chatReducer(state, { type: 'event', event: event(1, 'assistant.delta', { delta: 'hello ' }) });
    state = chatReducer(state, {
      type: 'event',
      event: event(1, 'assistant.delta', { delta: 'MUST NOT APPEAR' }, {
        eventId: '11111111-1111-4111-8111-111111111111',
      }),
    });

    expect(state.events.map((item) => item.seq)).toEqual([1, 2]);
    expect(state.contiguousSeq).toBe(2);
    expect(deriveTimeline(state, SESSION)).toEqual([
      expect.objectContaining({ type: 'assistant', text: 'hello world' }),
    ]);
  });

  it('detects gaps and merges replay with racing live events without loss', () => {
    let state = withSnapshot();
    state = chatReducer(state, { type: 'event', event: event(3, 'daemon.notice', { message: 'live 3' }) });
    expect(hasGap(state)).toBe(true);
    expect(state.contiguousSeq).toBe(0);
    expect(replayAfterSeq(state)).toBe(0);

    state = chatReducer(state, { type: 'replay.started', requestId: REQUEST, afterSeq: 0 });
    state = chatReducer(state, {
      type: 'replay.chunk',
      requestId: REQUEST,
      events: [
        event(1, 'daemon.notice', { message: 'replay 1' }),
        event(2, 'daemon.notice', { message: 'replay 2' }),
      ],
      hasMore: true,
      nextAfterSeq: 2,
    });
    state = chatReducer(state, { type: 'event', event: event(5, 'daemon.notice', { message: 'live 5' }) });

    const stale = chatReducer(state, {
      type: 'replay.chunk',
      requestId: '99999999-9999-4999-8999-999999999999',
      events: [event(4, 'daemon.notice', { message: 'stale' })],
      hasMore: false,
      nextAfterSeq: 4,
    });
    expect(stale).toBe(state);

    state = chatReducer(state, {
      type: 'replay.chunk',
      requestId: REQUEST,
      events: [
        event(3, 'daemon.notice', { message: 'duplicate live 3' }),
        event(4, 'daemon.notice', { message: 'replay 4' }),
      ],
      hasMore: false,
      nextAfterSeq: 4,
    });

    expect(state.events.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(state.contiguousSeq).toBe(5);
    expect(state.replay).toBeNull();
    expect(needsReplay(state)).toBe(false);
  });

  it('preserves live events arriving before their matching snapshot', () => {
    let state = chatReducer(initialChatState(), {
      type: 'event',
      event: event(2, 'daemon.notice', { message: 'early live' }),
    });
    state = chatReducer(state, { type: 'snapshot', snapshot: snapshot({ latestSeq: 2 }) });
    expect(state.events.map((item) => item.seq)).toEqual([2]);
    expect(needsReplay(state)).toBe(true);
    state = chatReducer(state, { type: 'event', event: event(1, 'daemon.notice', { message: 'replay' }) });
    expect(state.contiguousSeq).toBe(2);
    expect(state.events.map((item) => item.seq)).toEqual([1, 2]);
  });

  it('bounds retained history without letting an early high event block replay', () => {
    let state = withSnapshot();
    state = chatReducer(state, {
      type: 'event',
      event: event(MAX_RETAINED_EVENTS + 2, 'daemon.notice', { message: 'early high live event' }),
    });
    for (let seq = 1; seq <= MAX_RETAINED_EVENTS + 1; seq += 1) {
      state = chatReducer(state, { type: 'event', event: event(seq, 'daemon.notice', { message: String(seq) }) });
    }
    expect(state.events).toHaveLength(MAX_RETAINED_EVENTS);
    expect(state.events[0]?.seq).toBe(3);
    expect(state.contiguousSeq).toBe(MAX_RETAINED_EVENTS + 2);
  });
});

describe('snapshot and stream changes', () => {
  it('resets all session metadata on a snapshot but retains same-stream rebuilt events', () => {
    let state = withSnapshot({ pendingApprovals: [approval()], activeCommands: [command()] });
    state = chatReducer(state, { type: 'event', event: event(1, 'message.user', { text: 'hello' }) });
    state = chatReducer(state, {
      type: 'snapshot',
      snapshot: snapshot({ latestSeq: 1, sessions: [session()], pendingApprovals: [], activeCommands: [] }),
    });

    expect(state.events).toHaveLength(1);
    expect(state.approvals).toEqual({});
    expect(state.commands).toEqual({});
    expect(state.acknowledgements).toEqual({});
    expect(deriveTimeline(state, SESSION)).toEqual([
      expect.objectContaining({ type: 'user', text: 'hello' }),
    ]);
  });

  it('clears events and metadata when the stream ID changes and rejects late old-stream frames', () => {
    let state = withSnapshot({ pendingApprovals: [approval()], activeCommands: [command()] });
    state = chatReducer(state, { type: 'event', event: event(1, 'message.user', { text: 'old stream' }) });
    state = chatReducer(state, {
      type: 'snapshot',
      snapshot: snapshot({
        streamId: STREAM_B,
        sessions: [session('abababab-abab-4bab-8bab-abababababab')],
      }),
    });
    expect(state.events).toEqual([]);
    expect(state.contiguousSeq).toBe(0);
    expect(state.approvals).toEqual({});
    expect(state.commands).toEqual({});

    const afterLateFrame = chatReducer(state, {
      type: 'event',
      event: event(2, 'message.user', { text: 'late old stream' }),
    });
    expect(afterLateFrame).toBe(state);
  });
});

describe('derived approvals and assistant corrections', () => {
  it('applies approval.state updates and removes resolved approvals from the pending list', () => {
    let state = withSnapshot({ pendingApprovals: [approval()] });
    expect(derivePendingApprovals(state)).toHaveLength(1);
    state = chatReducer(state, {
      type: 'event',
      event: event(1, 'approval.state', approval('denied')),
    });
    expect(derivePendingApprovals(state)).toEqual([]);
    expect(state.approvals[APPROVAL]?.status).toBe('denied');
  });

  it('applies the daemon partial command.status payload to snapshot commands', () => {
    let state = withSnapshot({ activeCommands: [command()] });
    state = chatReducer(state, {
      type: 'event',
      event: event(1, 'command.status', { commandId: COMMAND, status: 'succeeded' }),
    });
    expect(state.commands[COMMAND]).toEqual(expect.objectContaining({
      commandId: COMMAND,
      sessionId: SESSION,
      status: 'succeeded',
    }));
  });

  it('replaces speculative assistant deltas with a complete correction', () => {
    let state = withSnapshot();
    state = chatReducer(state, { type: 'event', event: event(1, 'assistant.delta', { messageId: 'msg-1', blockIndex: 0, delta: 'Hel' }) });
    state = chatReducer(state, { type: 'event', event: event(2, 'assistant.delta', { messageId: 'msg-1', blockIndex: 0, delta: 'lo' }) });
    state = chatReducer(state, {
      type: 'event',
      event: event(3, 'assistant.message', {
        messageId: 'msg-1',
        blockIndex: 0,
        content: [{ type: 'text', text: 'Corrected response' }],
        corrected: true,
      }),
    });
    const assistants = deriveTimeline(state, SESSION).filter((item) => item.type === 'assistant');
    expect(assistants).toEqual([
      expect.objectContaining({ text: 'Corrected response', complete: true }),
    ]);
  });

  it('combines tool input, result and diff into one plain-text card model', () => {
    let state = withSnapshot();
    state = chatReducer(state, { type: 'event', event: event(1, 'tool.input_delta', { toolUseId: 'tool-1', delta: '{"path":' }) });
    state = chatReducer(state, { type: 'event', event: event(2, 'tool.call', { toolUseId: 'tool-1', toolName: 'Read', input: { path: '/tmp/a' } }) });
    state = chatReducer(state, { type: 'event', event: event(3, 'tool.result', { toolUseId: 'tool-1', result: 'contents' }) });
    state = chatReducer(state, { type: 'event', event: event(4, 'tool.diff', { toolUseId: 'tool-1', diff: '-old\n+new' }) });
    expect(deriveTimeline(state, SESSION)).toEqual([
      expect.objectContaining({
        type: 'tool',
        toolName: 'Read',
        input: { path: '/tmp/a' },
        result: 'contents',
        diff: '-old\n+new',
      }),
    ]);
  });
});

describe('background task timeline', () => {
  const running = {
    taskId: 'agent-1',
    runId: 'run-2',
    toolUseId: 'tool-agent-1',
    taskType: 'local_agent',
    subagentType: 'general-purpose',
    description: 'Research the architecture',
    background: true,
    status: 'running',
  };

  it('merges full task snapshots and reconstructs terminal state during replay', () => {
    const events = [
      event(1, 'task.state', running),
      event(2, 'task.state', { ...running, summary: 'Reading the model files' }),
      event(3, 'task.state', { ...running, status: 'completed', summary: 'Architecture report ready' }),
    ];
    let live = withSnapshot();
    for (const item of events) live = chatReducer(live, { type: 'event', event: item });
    const expected = deriveTimeline(live, SESSION);
    expect(expected).toEqual([
      expect.objectContaining({
        type: 'task',
        state: expect.objectContaining({ status: 'completed', summary: 'Architecture report ready' }),
      }),
    ]);

    let replayed = withSnapshot();
    for (const item of [...events].reverse()) replayed = chatReducer(replayed, { type: 'event', event: item });
    expect(deriveTimeline(replayed, SESSION)).toEqual(expected);
  });

  it('does not let a late older run regress the visible task state', () => {
    let state = withSnapshot();
    state = chatReducer(state, { type: 'event', event: event(1, 'task.state', running) });
    state = chatReducer(state, {
      type: 'event',
      event: event(2, 'task.state', { ...running, runId: 'run-1', status: 'completed', summary: 'Old result' }),
    });
    expect(deriveTimeline(state, SESSION)).toEqual([
      expect.objectContaining({ type: 'task', state: expect.objectContaining({ runId: 'run-2', status: 'running' }) }),
    ]);
  });

  it('hides empty success metadata but unwraps real final text', () => {
    let state = withSnapshot();
    state = chatReducer(state, {
      type: 'event',
      event: event(1, 'run.result', {
        status: 'succeeded',
        result: { sessionId: crypto.randomUUID(), status: 'succeeded', result: '', subtype: 'success' },
      }),
    });
    expect(deriveTimeline(state, SESSION)).toEqual([]);
    state = chatReducer(state, {
      type: 'event',
      event: event(2, 'run.result', {
        status: 'succeeded',
        result: { sessionId: crypto.randomUUID(), status: 'succeeded', result: 'Final summary', subtype: 'success' },
      }),
    });
    expect(deriveTimeline(state, SESSION)).toEqual([
      expect.objectContaining({ type: 'run', text: 'Final summary' }),
    ]);
  });
});
