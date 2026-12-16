import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentRunRequest } from '../src/agent.js';
import { AgentSdkDriver } from '../src/sdk-driver.js';
import { waitFor, workspace } from './helpers.js';

const { queryMock, closeMock } = vi.hoisted(() => ({ queryMock: vi.fn(), closeMock: vi.fn() }));

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, query: queryMock };
});

const sessionId = crypto.randomUUID();
const cleanup: AbortController[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const controller of cleanup.splice(0)) controller.abort();
});

function success(result: string, resultIndex: number): SDKMessage {
  return {
    type: 'result', subtype: 'success', result, result_index: resultIndex,
    is_error: false, session_id: sessionId,
  } as SDKMessage;
}

function failure(resultIndex = 0): SDKMessage {
  return {
    type: 'result', subtype: 'error_during_execution', errors: ['boom'], result_index: resultIndex,
    is_error: true, session_id: sessionId,
  } as SDKMessage;
}

function started(taskId: string, runId = 'run-1'): SDKMessage {
  return {
    type: 'system', subtype: 'task_started', task_id: taskId, run_id: runId,
    tool_use_id: `tool-${taskId}`, description: `Research ${taskId}`,
    task_type: 'local_agent', subagent_type: 'general-purpose', is_backgrounded: true,
    session_id: sessionId,
  } as SDKMessage;
}

function notification(taskId: string, runId = 'run-1', status: 'completed' | 'failed' | 'stopped' = 'completed'): SDKMessage {
  return {
    type: 'system', subtype: 'task_notification', task_id: taskId, run_id: runId,
    status, summary: `${taskId} ${status}`, output_file: `/private/${taskId}.jsonl`,
    session_id: sessionId,
  } as SDKMessage;
}

function snapshot(taskIds: string[]): SDKMessage {
  return {
    type: 'system', subtype: 'background_tasks_changed',
    tasks: taskIds.map((taskId) => ({
      task_id: taskId, run_id: 'run-1', task_type: 'local_agent',
      description: `Research ${taskId}`, subagent_type: 'general-purpose',
    })),
    session_id: sessionId,
  } as SDKMessage;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

interface FakeQueryState {
  promptDone: boolean;
  drained: boolean;
  closedAfterDrain: boolean;
}

function installQuery(items: Array<SDKMessage | Promise<SDKMessage>>, waitForPromptClose = true): FakeQueryState {
  const state: FakeQueryState = { promptDone: false, drained: false, closedAfterDrain: false };
  closeMock.mockImplementation(() => { state.closedAfterDrain = state.drained; });
  queryMock.mockImplementation((args: {
    prompt: AsyncGenerator<SDKUserMessage>;
    options: { abortController: AbortController };
  }) => {
    const input = args.prompt[Symbol.asyncIterator]();
    const signal = args.options.abortController.signal;
    const generator = (async function* () {
      const first = await input.next();
      if (first.done) throw new Error('Expected an initial prompt');
      const closing = input.next();
      let rejectAbort!: (error: Error) => void;
      const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
      const onAbort = (): void => rejectAbort(new Error('Aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      try {
        for (const item of items) yield await Promise.race([item, aborted]);
        if (waitForPromptClose) {
          const closed = await Promise.race([closing, aborted]);
          state.promptDone = closed.done === true;
        }
        state.drained = true;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    })();
    return Object.assign(generator, { close: closeMock });
  });
  return state;
}

function request(events: Array<{ kind: string; payload: unknown }> = []) {
  const controller = new AbortController();
  cleanup.push(controller);
  const value: AgentRunRequest = {
    commandId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    workspace,
    text: 'Research with three agents',
    permissionMode: 'auto',
    claudeConfigDir: '/tmp/link-claude-test-config',
    signal: controller.signal,
    emit: (kind, payload) => { events.push({ kind, payload }); },
    onSdkSession: vi.fn(),
    requestApproval: vi.fn(),
    audit: vi.fn(),
  };
  return { value, controller, events };
}

describe('AgentSdkDriver background task lifecycle', () => {
  it('keeps input and the query open through empty interim results and drains the final summary', async () => {
    const firstNotification = deferred<SDKMessage>();
    const remainingNotifications = deferred<SDKMessage>();
    const state = installQuery([
      snapshot(['a', 'b', 'c']),
      started('a'), started('b'), started('c'),
      {
        type: 'system', subtype: 'task_progress', task_id: 'a', run_id: 'run-1',
        description: 'Research a', summary: 'Reading the architecture', session_id: sessionId,
      } as SDKMessage,
      {
        type: 'system', subtype: 'task_updated', task_id: 'a', run_id: 'run-1',
        patch: { status: 'paused' }, session_id: sessionId,
      } as SDKMessage,
      success('', 0),
      firstNotification.promise,
      success('', 1),
      remainingNotifications.promise,
      notification('c'),
      success('', 2),
      success('All three reports are complete', 3),
      { type: 'system', subtype: 'prompt_suggestion', suggestion: 'next', session_id: sessionId } as SDKMessage,
      {
        type: 'assistant', parent_tool_use_id: 'agent-parent',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'nested-tool', name: 'Bash', input: {} }] },
        session_id: crypto.randomUUID(),
      } as SDKMessage,
    ]);
    const { value, events } = request();
    let settled = false;
    const running = new AgentSdkDriver().run(value).finally(() => { settled = true; });

    await waitFor(() => events.some((event) => event.kind === 'task.state'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(closeMock).not.toHaveBeenCalled();
    expect(state.promptDone).toBe(false);

    firstNotification.resolve(notification('a'));
    await waitFor(() => events.some((event) => event.kind === 'task.state'
      && (event.payload as { taskId?: string }).taskId === 'a'
      && (event.payload as { status?: string }).status === 'completed'));
    expect(settled).toBe(false);
    expect(closeMock).not.toHaveBeenCalled();

    remainingNotifications.resolve(notification('b', 'run-1', 'failed'));
    const result = await running;

    expect(result).toMatchObject({
      sdkSessionId: sessionId,
      result: 'All three reports are complete',
      isError: false,
      subtype: 'success',
    });
    expect(state.promptDone).toBe(true);
    expect(state.drained).toBe(true);
    expect(state.closedAfterDrain).toBe(true);
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.kind === 'task.state'
      && ['completed', 'failed', 'stopped'].includes((event.payload as { status: string }).status))).toHaveLength(3);
    expect(events.some((event) => event.kind === 'task.state'
      && (event.payload as { status?: string }).status === 'paused'
      && (event.payload as { summary?: string }).summary === 'Reading the architecture')).toBe(true);
    expect(events.some((event) => event.kind === 'tool.call'
      && (event.payload as { toolUseId?: string }).toolUseId === 'nested-tool')).toBe(false);
    expect(events.every((event) => !JSON.stringify(event.payload).includes('/private/'))).toBe(true);
    expect(queryMock.mock.calls[0]?.[0].options.agentProgressSummaries).toBe(true);
  });

  it('returns a terminal SDK error result after query throws', async () => {
    installQuery([failure()]);
    const { value } = request();
    const result = await new AgentSdkDriver().run(value);
    expect(result).toMatchObject({ result: 'boom', isError: true, subtype: 'error_during_execution' });
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('cancels the whole query instead of waiting for outstanding background work', async () => {
    const pending = deferred<SDKMessage>();
    installQuery([started('a'), success('', 0), pending.promise]);
    const { value, controller } = request();
    const running = new AgentSdkDriver().run(value);
    await waitFor(() => value.onSdkSession.mock.calls.length > 0);
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('fails instead of reporting success when the stream ends with pending reports', async () => {
    installQuery([started('a'), success('', 0)], false);
    const { value } = request();
    await expect(new AgentSdkDriver().run(value)).rejects.toThrow('before background tasks');
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('ignores terminal events from an older task run', async () => {
    installQuery([
      started('a', 'run-2'),
      notification('a', 'run-1'),
      success('new run still pending', 0),
    ], false);
    const { value, events } = request();
    await expect(new AgentSdkDriver().run(value)).rejects.toThrow('before background tasks');
    expect(events.some((event) => event.kind === 'task.state'
      && (event.payload as { status?: string }).status === 'completed')).toBe(false);
  });

  it('does not confuse a replaced live snapshot with a terminal notification', async () => {
    installQuery([
      snapshot(['a', 'b']),
      snapshot(['a']),
      notification('a'),
      success('Report for a', 0),
      snapshot([]),
      success('No report for b', 1),
    ], false);
    const { value } = request();
    await expect(new AgentSdkDriver().run(value)).rejects.toThrow('before background tasks');
  });

  it('waits for a result that reports a terminal notification', async () => {
    installQuery([started('a'), success('', 0), notification('a')], false);
    const { value } = request();
    await expect(new AgentSdkDriver().run(value)).rejects.toThrow('before background tasks');
  });

  it('does not wait for ambient housekeeping tasks or their reports', async () => {
    const state = installQuery([
      { ...started('housekeeping'), ambient: true } as SDKMessage,
      success('done', 0),
      { ...notification('housekeeping'), ambient: true } as SDKMessage,
    ]);
    const { value, events } = request();
    await expect(new AgentSdkDriver().run(value)).resolves.toMatchObject({ result: 'done', isError: false });
    expect(state.promptDone).toBe(true);
    expect(events.some((event) => event.kind === 'task.state')).toBe(false);
  });

  it('closes a simple query after its first final result when no background work exists', async () => {
    const state = installQuery([success('done', 0)]);
    const { value } = request();
    await expect(new AgentSdkDriver().run(value)).resolves.toMatchObject({ result: 'done', isError: false });
    expect(state.promptDone).toBe(true);
    expect(state.closedAfterDrain).toBe(true);
  });
});
