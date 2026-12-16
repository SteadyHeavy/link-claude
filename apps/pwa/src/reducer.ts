import type {
  Approval,
  CommandInfo,
  Session,
  Snapshot,
  StreamEvent,
  TaskStatePayload,
  Workspace,
} from '@link-claude/protocol';
import {
  asRecord,
  formatPlainText,
  parseApprovalState,
  parseAssistantBlockIndex,
  parseAssistantDelta,
  parseAssistantMessage,
  parseAssistantMessageId,
  parseCommandAck,
  parseCommandStatus,
  parseCommandStatusUpdate,
  parseNotice,
  parseSessionUpsert,
  parseTaskState,
  parseToolCall,
  parseToolDiff,
  parseToolInputDelta,
  parseToolResult,
  parseToolUseId,
  parseUserText,
  type CommandAck,
} from './payload';

export const MAX_RETAINED_EVENTS = 5000;

export interface ReplayState {
  requestId: string;
  afterSeq: number;
}

export interface ChatState {
  streamId: string | null;
  events: StreamEvent[];
  contiguousSeq: number;
  maxSeq: number;
  knownLatestSeq: number;
  workspaces: Workspace[];
  sessions: Session[];
  approvals: Record<string, Approval>;
  commands: Record<string, CommandInfo>;
  acknowledgements: Record<string, CommandAck>;
  replay: ReplayState | null;
}

export type ChatAction =
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'event'; event: StreamEvent }
  | { type: 'replay.started'; requestId: string; afterSeq: number }
  | {
      type: 'replay.chunk';
      requestId: string;
      events: StreamEvent[];
      hasMore: boolean;
      nextAfterSeq: number;
    }
  | { type: 'replay.cancelled' }
  | { type: 'reset' };

export function initialChatState(): ChatState {
  return {
    streamId: null,
    events: [],
    contiguousSeq: 0,
    maxSeq: 0,
    knownLatestSeq: 0,
    workspaces: [],
    sessions: [],
    approvals: {},
    commands: {},
    acknowledgements: {},
    replay: null,
  };
}

function eventIndex(events: StreamEvent[], seq: number): number {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const middleSeq = events[middle]!.seq;
    if (middleSeq < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

function applyEventMetadata(state: ChatState, event: StreamEvent): ChatState {
  if (event.kind === 'session.upsert') {
    const session = parseSessionUpsert(event.payload);
    if (!session) return state;
    const sessions = state.sessions.filter((item) => item.id !== session.id);
    sessions.push(session);
    return { ...state, sessions };
  }

  if (event.kind === 'command.status') {
    const command = parseCommandStatus(event.payload);
    if (command) {
      return { ...state, commands: { ...state.commands, [command.commandId]: command } };
    }
    const update = parseCommandStatusUpdate(event.payload);
    if (!update || event.commandId !== update.commandId) return state;
    const previous = state.commands[update.commandId];
    const workspaceId = previous?.workspaceId ?? event.workspaceId;
    const sessionId = previous?.sessionId ?? event.sessionId;
    if (!workspaceId || !sessionId) return state;
    const updated: CommandInfo = {
      commandId: update.commandId,
      workspaceId,
      sessionId,
      status: update.status,
      createdAt: previous?.createdAt ?? event.occurredAt,
      updatedAt: event.occurredAt,
      ...(update.error !== undefined ? { error: update.error } : {}),
    };
    return { ...state, commands: { ...state.commands, [update.commandId]: updated } };
  }

  if (event.kind === 'approval.state') {
    const approval = parseApprovalState(event.payload);
    return approval
      ? { ...state, approvals: { ...state.approvals, [approval.approvalId]: approval } }
      : state;
  }

  if (event.kind === 'command.ack') {
    const acknowledgement = parseCommandAck(event.payload);
    return acknowledgement
      ? {
          ...state,
          acknowledgements: {
            ...state.acknowledgements,
            [acknowledgement.commandId]: acknowledgement,
          },
        }
      : state;
  }

  return state;
}

function insertEvent(state: ChatState, event: StreamEvent): ChatState {
  if (state.streamId !== null && event.streamId !== state.streamId) return state;
  // Anything at or below the contiguous cursor has already been incorporated,
  // including old entries that may since have left the bounded retention list.
  if (event.seq <= state.contiguousSeq) return state;

  const index = eventIndex(state.events, event.seq);
  if (state.events[index]?.seq === event.seq) return state;

  const events = [...state.events];
  events.splice(index, 0, event);
  if (events.length > MAX_RETAINED_EVENTS) {
    const excess = events.length - MAX_RETAINED_EVENTS;
    const removableContiguous = eventIndex(events, state.contiguousSeq + 1);
    if (removableContiguous >= excess) {
      events.splice(0, excess);
    } else {
      // Before seq 1 arrives, no old contiguous entries are safe to evict.
      // Drop the high out-of-order tail instead, so replay can still fill the
      // gap. maxSeq remains unchanged and therefore keeps requesting the tail.
      events.splice(events.length - excess, excess);
    }
  }

  let contiguousSeq = state.contiguousSeq;
  while (true) {
    const nextIndex = eventIndex(events, contiguousSeq + 1);
    if (events[nextIndex]?.seq !== contiguousSeq + 1) break;
    contiguousSeq += 1;
  }

  return applyEventMetadata({
    ...state,
    streamId: state.streamId ?? event.streamId,
    events,
    contiguousSeq,
    maxSeq: Math.max(state.maxSeq, event.seq),
    knownLatestSeq: Math.max(state.knownLatestSeq, event.seq),
  }, event);
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'reset':
      return initialChatState();

    case 'snapshot': {
      const { snapshot } = action;
      const sameStream = state.streamId === snapshot.streamId;
      return {
        streamId: snapshot.streamId,
        // A same-stream snapshot refreshes metadata without discarding the
        // already rebuilt chat. A new stream invalidates every old event.
        events: sameStream ? state.events : [],
        contiguousSeq: sameStream ? state.contiguousSeq : 0,
        maxSeq: sameStream ? state.maxSeq : 0,
        knownLatestSeq: sameStream
          ? Math.max(state.knownLatestSeq, snapshot.latestSeq, state.maxSeq)
          : snapshot.latestSeq,
        workspaces: [...snapshot.workspaces],
        sessions: [...snapshot.sessions],
        approvals: Object.fromEntries(
          snapshot.pendingApprovals.map((approval) => [approval.approvalId, approval]),
        ),
        commands: Object.fromEntries(
          snapshot.activeCommands.map((command) => [command.commandId, command]),
        ),
        acknowledgements: {},
        replay: null,
      };
    }

    case 'event':
      return insertEvent(state, action.event);

    case 'replay.started':
      return { ...state, replay: { requestId: action.requestId, afterSeq: action.afterSeq } };

    case 'replay.chunk': {
      if (state.replay?.requestId !== action.requestId) return state;
      let next = state;
      for (const event of action.events) next = insertEvent(next, event);
      return {
        ...next,
        replay: action.hasMore ? next.replay : null,
      };
    }

    case 'replay.cancelled':
      return state.replay === null ? state : { ...state, replay: null };
  }
}

export function hasGap(state: ChatState): boolean {
  return state.maxSeq > state.contiguousSeq;
}

export function needsReplay(state: ChatState): boolean {
  return hasGap(state) || state.knownLatestSeq > Math.max(state.maxSeq, state.contiguousSeq);
}

export function replayAfterSeq(state: ChatState, hintedNextAfterSeq?: number): number {
  // Never trust a high-water hint to skip a hole. Live and replay events can be
  // merged safely because insertion is seq-idempotent.
  if (hasGap(state)) return state.contiguousSeq;
  return Math.max(state.contiguousSeq, hintedNextAfterSeq ?? 0);
}

export type TimelineItem =
  | { type: 'user'; key: string; seq: number; text: string }
  | { type: 'assistant'; key: string; seq: number; text: string; complete: boolean }
  | {
      type: 'tool';
      key: string;
      seq: number;
      toolUseId: string;
      toolName: string;
      rawInput: string;
      input?: Record<string, unknown>;
      hasResult: boolean;
      result?: unknown;
      isError: boolean;
      diff?: string;
    }
  | { type: 'task'; key: string; seq: number; state: TaskStatePayload }
  | { type: 'notice'; key: string; seq: number; text: string }
  | { type: 'ack'; key: string; seq: number; acknowledgement: CommandAck }
  | { type: 'run'; key: string; seq: number; text: string };

type AssistantTimelineItem = Extract<TimelineItem, { type: 'assistant' }>;
type ToolTimelineItem = Extract<TimelineItem, { type: 'tool' }>;
type TaskTimelineItem = Extract<TimelineItem, { type: 'task' }>;

export function deriveTimeline(state: ChatState, sessionId: string | null): TimelineItem[] {
  if (!sessionId) return [];
  const items: TimelineItem[] = [];
  const assistants = new Map<string, AssistantTimelineItem>();
  const tools = new Map<string, ToolTimelineItem>();
  const tasks = new Map<string, TaskTimelineItem>();

  for (const event of state.events) {
    if (event.sessionId !== sessionId && event.kind !== 'command.ack') continue;

    if (event.kind === 'message.user') {
      const text = parseUserText(event.payload);
      if (text !== null) items.push({ type: 'user', key: event.eventId, seq: event.seq, text });
      continue;
    }

    if (event.kind === 'assistant.delta' || event.kind === 'assistant.message') {
      const text = event.kind === 'assistant.delta'
        ? parseAssistantDelta(event.payload)
        : parseAssistantMessage(event.payload);
      if (text === null) continue;
      const messageId = parseAssistantMessageId(event.payload) ?? event.commandId ?? 'current';
      const blockIndex = parseAssistantBlockIndex(event.payload) ?? 0;
      const key = `assistant:${event.sessionId ?? 'none'}:${messageId}:${blockIndex}`;
      let assistant = assistants.get(key);
      if (!assistant) {
        assistant = { type: 'assistant', key, seq: event.seq, text: '', complete: false };
        assistants.set(key, assistant);
        items.push(assistant);
      }
      if (event.kind === 'assistant.delta') assistant.text += text;
      else {
        // The complete assistant message corrects, rather than appends to, the
        // speculative text accumulated from deltas.
        assistant.text = text;
        assistant.complete = true;
      }
      continue;
    }

    if (event.kind.startsWith('tool.')) {
      const toolUseId = parseToolUseId(event.payload);
      if (!toolUseId) continue;
      const key = `tool:${event.sessionId ?? 'none'}:${toolUseId}`;
      let tool = tools.get(key);
      if (!tool) {
        tool = {
          type: 'tool',
          key,
          seq: event.seq,
          toolUseId,
          toolName: 'Tool',
          rawInput: '',
          hasResult: false,
          isError: false,
        };
        tools.set(key, tool);
        items.push(tool);
      }
      if (event.kind === 'tool.input_delta') {
        const delta = parseToolInputDelta(event.payload);
        if (delta) tool.rawInput += delta.delta;
      } else if (event.kind === 'tool.call') {
        const call = parseToolCall(event.payload);
        if (call) {
          tool.toolName = call.toolName;
          tool.input = call.input;
        }
      } else if (event.kind === 'tool.result') {
        const result = parseToolResult(event.payload);
        if (result) {
          tool.result = result.result;
          tool.hasResult = true;
          tool.isError = result.isError;
        }
      } else if (event.kind === 'tool.diff') {
        const diff = parseToolDiff(event.payload);
        if (diff) tool.diff = diff.diff;
      }
      continue;
    }

    if (event.kind === 'task.state') {
      const taskState = parseTaskState(event.payload);
      if (!taskState) continue;
      const key = `task:${event.sessionId ?? 'none'}:${taskState.taskId}`;
      let task = tasks.get(key);
      if (!task) {
        task = { type: 'task', key, seq: event.seq, state: taskState };
        tasks.set(key, task);
        items.push(task);
      } else {
        const currentRun = task.state.runId;
        if (currentRun && taskState.runId && taskState.runId < currentRun) continue;
        task.state = taskState;
      }
      continue;
    }

    if (event.kind === 'approval.state') continue;

    if (event.kind === 'command.ack') {
      const acknowledgement = parseCommandAck(event.payload);
      if (!acknowledgement || acknowledgement.sessionId !== sessionId) continue;
      if (acknowledgement.status === 'rejected') {
        items.push({ type: 'ack', key: event.eventId, seq: event.seq, acknowledgement });
      }
      continue;
    }

    if (event.kind === 'daemon.notice') {
      const text = parseNotice(event.payload);
      if (text !== null) items.push({ type: 'notice', key: event.eventId, seq: event.seq, text });
      continue;
    }

    if (event.kind === 'run.result') {
      const payload = asRecord(event.payload);
      const wrappedResult = asRecord(payload?.result);
      const finalText = typeof wrappedResult?.result === 'string' ? wrappedResult.result : undefined;
      if (payload?.status === 'succeeded' && finalText === '') continue;
      const text = payload?.error !== undefined
        ? formatPlainText(payload.error)
        : finalText !== undefined
          ? finalText
          : payload?.result !== undefined
            ? formatPlainText(payload.result)
            : formatPlainText(payload?.status ?? 'Run finished');
      items.push({ type: 'run', key: event.eventId, seq: event.seq, text });
    }
  }

  return items.sort((left, right) => left.seq - right.seq || left.key.localeCompare(right.key));
}

export function deriveActiveCommands(state: ChatState, sessionId: string | null): CommandInfo[] {
  if (!sessionId) return [];
  const active = new Set(['queued', 'running', 'waiting_approval', 'cancelling']);
  return Object.values(state.commands)
    .filter((command) => command.sessionId === sessionId && active.has(command.status))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function derivePendingApprovals(state: ChatState): Approval[] {
  return Object.values(state.approvals)
    .filter((approval) => approval.status === 'pending')
    .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt));
}
