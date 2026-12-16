import type {
  SDKMessage,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { EventKind, TaskStatePayload } from '@link-claude/protocol';

type Emit = (kind: EventKind, payload: unknown) => void;

type TaskStatus = TaskStatePayload['status'];

interface TrackedTask {
  state: TaskStatePayload;
  hidden: boolean;
  terminalNotification: boolean;
}

function runKey(taskId: string, runId?: string): string {
  return runId ? `${taskId}\0${runId}` : taskId;
}

function terminalStatus(status: string): status is 'completed' | 'failed' | 'stopped' {
  return status === 'completed' || status === 'failed' || status === 'stopped';
}

/** Tracks SDK background work independently from the text of turn results. */
export class SdkBackgroundTracker {
  private readonly tasks = new Map<string, TrackedTask>();
  private liveBackground = new Map<string, string | undefined>();
  private readonly awaitingNotifications = new Map<string, string | undefined>();
  private readonly pendingReports = new Set<string>();
  private readonly seenNotifications = new Set<string>();
  private latestResultValue?: SDKResultMessage;
  private lastResultIndex?: number;

  get latestResult(): SDKResultMessage | undefined {
    return this.latestResultValue;
  }

  get hasTerminalError(): boolean {
    return this.latestResultValue !== undefined
      && (this.latestResultValue.subtype !== 'success' || this.latestResultValue.is_error);
  }

  get canFinish(): boolean {
    return this.latestResultValue !== undefined
      && this.liveBackground.size === 0
      && this.awaitingNotifications.size === 0
      && this.pendingReports.size === 0;
  }

  /** Returns true for SDK task messages, including snapshots with no visible UI change. */
  handle(message: SDKMessage, emit: Emit): boolean {
    if (message.type !== 'system') return false;
    switch (message.subtype) {
      case 'background_tasks_changed':
        this.replaceLiveTasks(message.tasks, emit);
        return true;
      case 'task_started': {
        const task = this.task(message.task_id, message.run_id);
        if (!task) return true;
        task.hidden = message.skip_transcript === true || message.ambient === true;
        task.state = {
          ...task.state,
          description: message.description || task.state.description,
          ...(message.task_type ? { taskType: message.task_type } : {}),
          ...(message.subagent_type ? { subagentType: message.subagent_type } : {}),
          ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
          background: message.is_backgrounded ?? task.state.background,
          status: 'running',
        };
        if (task.state.background && !task.hidden) this.registerBackground(task);
        else this.unregisterBackground(task.state.taskId);
        this.emit(task, emit);
        return true;
      }
      case 'task_updated': {
        const task = this.task(message.task_id, message.run_id);
        if (!task) return true;
        const patch = message.patch;
        if (patch.is_backgrounded !== undefined) task.state.background = patch.is_backgrounded;
        if (patch.description !== undefined) task.state.description = patch.description;
        if (patch.error !== undefined) task.state.error = patch.error;
        if (patch.status !== undefined) {
          task.state.status = patch.status === 'killed' ? 'stopped' : patch.status;
        }
        if (task.state.background && !task.hidden && !terminalStatus(task.state.status)) this.registerBackground(task);
        if (!task.state.background || task.hidden) this.unregisterBackground(task.state.taskId);
        this.emit(task, emit);
        return true;
      }
      case 'task_progress': {
        const task = this.task(message.task_id, message.run_id);
        if (!task) return true;
        task.state = {
          ...task.state,
          description: message.description || task.state.description,
          ...(message.subagent_type ? { subagentType: message.subagent_type } : {}),
          ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
          ...(message.summary !== undefined ? { summary: message.summary } : {}),
        };
        this.emit(task, emit);
        return true;
      }
      case 'task_notification': {
        const existed = this.tasks.has(message.task_id);
        const task = this.task(message.task_id, message.run_id);
        if (!task) return true;
        task.hidden = message.ambient === true || message.skip_transcript === true || task.hidden;
        task.state = {
          ...task.state,
          // A notification without a preceding start is treated as background work.
          background: task.state.background || this.liveBackground.has(message.task_id) || !existed,
          status: message.status,
          summary: message.summary,
          ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
          ...(message.status === 'failed' ? { error: message.summary } : {}),
        };
        const key = runKey(message.task_id, task.state.runId);
        const duplicate = this.seenNotifications.has(key);
        this.seenNotifications.add(key);
        task.terminalNotification = true;
        this.liveBackground.delete(message.task_id);
        this.awaitingNotifications.delete(message.task_id);
        if (task.state.background && !task.hidden && !duplicate) this.pendingReports.add(key);
        this.emit(task, emit);
        return true;
      }
      default:
        return false;
    }
  }

  /** Returns whether input can close, and whether the result is a terminal error. */
  observeResult(message: SDKResultMessage): { done: boolean; error: boolean; duplicate: boolean } {
    if (message.result_index !== undefined && this.lastResultIndex !== undefined) {
      if (message.result_index <= this.lastResultIndex) return { done: false, error: false, duplicate: true };
      if (message.result_index > this.lastResultIndex + 1) {
        throw new Error(`Agent result stream lost result ${this.lastResultIndex + 1}`);
      }
    }
    if (message.result_index !== undefined) this.lastResultIndex = message.result_index;
    this.latestResultValue = message;
    const oldestReport = this.pendingReports.values().next().value as string | undefined;
    if (oldestReport !== undefined) this.pendingReports.delete(oldestReport);
    const error = this.hasTerminalError;
    return { done: error || this.canFinish, error, duplicate: false };
  }

  private task(taskId: string, runId?: string): TrackedTask | undefined {
    const existing = this.tasks.get(taskId);
    if (existing?.state.runId && runId && runId < existing.state.runId) return undefined;
    if (existing && (!runId || !existing.state.runId || runId === existing.state.runId)) {
      if (runId && !existing.state.runId) {
        existing.state.runId = runId;
        if (this.awaitingNotifications.has(taskId)) this.awaitingNotifications.set(taskId, runId);
        if (this.liveBackground.has(taskId)) this.liveBackground.set(taskId, runId);
      }
      return existing;
    }

    const previous = existing?.state;
    const task: TrackedTask = {
      state: {
        taskId,
        ...(runId ? { runId } : {}),
        ...(previous?.toolUseId ? { toolUseId: previous.toolUseId } : {}),
        ...(previous?.taskType ? { taskType: previous.taskType } : {}),
        ...(previous?.subagentType ? { subagentType: previous.subagentType } : {}),
        ...(previous?.description ? { description: previous.description } : {}),
        background: previous?.background ?? false,
        status: 'pending',
      },
      hidden: existing?.hidden ?? false,
      terminalNotification: false,
    };
    this.tasks.set(taskId, task);
    this.awaitingNotifications.delete(taskId);
    return task;
  }

  private registerBackground(task: TrackedTask): void {
    if (task.terminalNotification || task.hidden) return;
    const { taskId, runId } = task.state;
    this.liveBackground.set(taskId, runId);
    this.awaitingNotifications.set(taskId, runId);
  }

  private unregisterBackground(taskId: string): void {
    this.liveBackground.delete(taskId);
    this.awaitingNotifications.delete(taskId);
  }

  private replaceLiveTasks(entries: Array<{
    task_id: string;
    run_id?: string;
    task_type: string;
    subagent_type?: string;
    description: string;
    ambient?: boolean;
  }>, emit: Emit): void {
    const next = new Map<string, string | undefined>();
    for (const entry of entries) {
      const task = this.task(entry.task_id, entry.run_id);
      if (!task) continue;
      task.hidden = entry.ambient === true || task.hidden;
      task.state = {
        ...task.state,
        description: entry.description || task.state.description,
        taskType: entry.task_type,
        ...(entry.subagent_type ? { subagentType: entry.subagent_type } : {}),
        background: true,
        ...(terminalStatus(task.state.status) ? {} : { status: 'running' as TaskStatus }),
      };
      if (task.hidden) {
        this.unregisterBackground(entry.task_id);
      } else {
        next.set(entry.task_id, task.state.runId);
        this.registerBackground(task);
      }
      this.emit(task, emit);
    }
    this.liveBackground = next;
  }

  private emit(task: TrackedTask, emit: Emit): void {
    if (!task.hidden) emit('task.state', task.state);
  }
}
