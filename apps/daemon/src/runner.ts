import { join } from 'node:path';
import type { DeviceCommand, Target, Workspace } from '@link-claude/protocol';
import { LIMITS, permissionModeSchema } from '@link-claude/protocol';
import type { AgentDriver, AgentRunRequest } from './agent.js';
import type { ApprovalManager } from './approval.js';
import type { CommandExecution, InternalSession, Store } from './store.js';

interface WorkspaceState {
  queue: string[];
  running?: string;
}

export class Runner {
  private readonly states = new Map<string, WorkspaceState>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly deletionTasks = new Set<Promise<CommandExecution>>();
  private readonly deletingSessions = new Set<string>();
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly driver: AgentDriver,
    private readonly workspaces: Workspace[],
    private readonly approvals: ApprovalManager,
    private readonly stateDir: string,
    private readonly model?: string,
  ) {}

  submit(command: Extract<DeviceCommand, { type: 'command.submit' }>, deviceId: string, target: Target): CommandExecution {
    const workspace = this.workspaces.find((entry) => entry.id === command.workspaceId);
    if (!workspace) throw new Error('workspace_not_found');
    const execution = this.store.executeCommand({
      commandId: command.commandId,
      deviceId,
      request: {
        type: command.type,
        workspaceId: command.workspaceId,
        sessionId: command.sessionId,
        permissionMode: command.permissionMode,
        text: command.text,
      },
      target,
      mutate: () => {
        if (this.stopped) return { status: 'rejected', result: { error: 'daemon_stopping' }, workspaceId: workspace.id };
        if (command.sessionId && this.deletingSessions.has(command.sessionId)) {
          return {
            status: 'rejected',
            result: { error: 'session_deleting' },
            workspaceId: workspace.id,
            sessionId: command.sessionId,
          };
        }
        if (this.store.countActiveInWorkspace(workspace.id) >= LIMITS.workspaceQueue) {
          return { status: 'rejected', result: { error: 'queue_full' }, workspaceId: workspace.id };
        }
        try {
          const session = this.store.ensureSession(workspace.id, command.sessionId, command.text);
          this.store.appendEvent('message.user', { commandId: command.commandId, text: command.text }, {
            commandId: command.commandId,
            workspaceId: workspace.id,
            sessionId: session.id,
          });
          return {
            status: 'queued',
            result: { sessionId: session.id, status: 'queued' },
            workspaceId: workspace.id,
            sessionId: session.id,
          };
        } catch (error) {
          return {
            status: 'rejected',
            result: { error: error instanceof Error ? error.message : 'session_not_found' },
            workspaceId: workspace.id,
            sessionId: command.sessionId,
          };
        }
      },
    });
    if (execution.kind === 'accepted' && execution.status === 'queued') this.enqueue(command.commandId, workspace.id);
    return execution;
  }

  async deleteSession(
    command: Extract<DeviceCommand, { type: 'session.delete' }>,
    deviceId: string,
    target: Target,
  ): Promise<CommandExecution> {
    const task = this.performSessionDeletion(command, deviceId, target);
    this.deletionTasks.add(task);
    try {
      return await task;
    } finally {
      this.deletionTasks.delete(task);
    }
  }

  private async performSessionDeletion(
    command: Extract<DeviceCommand, { type: 'session.delete' }>,
    deviceId: string,
    target: Target,
  ): Promise<CommandExecution> {
    let session: InternalSession | undefined;
    let workspace: Workspace | undefined;
    const reservation = this.store.executeCommand({
      commandId: command.commandId,
      deviceId,
      request: { type: command.type, sessionId: command.sessionId },
      target,
      mutate: () => {
        if (this.stopped) return { status: 'rejected', result: { error: 'daemon_stopping' } };
        if (this.deletingSessions.has(command.sessionId)) {
          return { status: 'rejected', result: { error: 'session_deleting' } };
        }
        session = this.store.getSession(command.sessionId);
        if (!session) return { status: 'rejected', result: { error: 'session_not_found' } };
        workspace = this.workspaces.find((entry) => entry.id === session!.workspaceId);
        if (!workspace) return { status: 'rejected', result: { error: 'workspace_not_found' } };
        if (this.store.countActiveInSession(command.sessionId) > 0) {
          return { status: 'rejected', result: { error: 'session_busy' }, workspaceId: workspace.id };
        }
        if (session.sdkSessionId && this.store.countSharedSdkSession(session.id, session.sdkSessionId) > 0) {
          return { status: 'rejected', result: { error: 'sdk_session_shared' }, workspaceId: workspace.id };
        }
        return {
          status: 'running',
          result: { sessionId: session.id, status: 'deleting' },
          workspaceId: workspace.id,
        };
      },
    });
    if (reservation.kind !== 'accepted' || reservation.status !== 'running' || !session || !workspace) return reservation;

    const deletingSession = session;
    const deletingWorkspace = workspace;
    this.deletingSessions.add(deletingSession.id);
    try {
      if (deletingSession.sdkSessionId && this.driver.deleteSession) {
        await this.driver.deleteSession({
          sdkSessionId: deletingSession.sdkSessionId,
          workspace: deletingWorkspace,
          claudeConfigDir: join(this.stateDir, 'claude-config'),
        });
      }
      return this.store.completeSessionDeletion({
        commandId: command.commandId,
        sessionId: deletingSession.id,
        target,
      });
    } catch (error) {
      return this.store.failSessionDeletion(command.commandId, target, error);
    } finally {
      this.deletingSessions.delete(deletingSession.id);
    }
  }

  cancel(command: Extract<DeviceCommand, { type: 'command.cancel' }>, deviceId: string, target: Target): CommandExecution {
    let abortTarget: string | undefined;
    const execution = this.store.executeCommand({
      commandId: command.commandId,
      deviceId,
      request: { type: command.type, targetCommandId: command.targetCommandId },
      target,
      mutate: () => {
        const existing = this.store.getCommand(command.targetCommandId);
        if (!existing) return { status: 'rejected', result: { error: 'command_not_found' } };
        const context = { workspaceId: existing.workspaceId, sessionId: existing.sessionId };
        if (['queued'].includes(existing.status)) {
          this.store.setCommandStatus(existing.commandId, 'cancelled', { sessionId: existing.sessionId, status: 'cancelled' });
          return { status: 'succeeded', result: { targetCommandId: existing.commandId, status: 'cancelled' }, ...context };
        }
        if (['running', 'waiting_approval'].includes(existing.status)) {
          this.store.setCommandStatus(existing.commandId, 'cancelling', { sessionId: existing.sessionId, status: 'cancelling' });
          abortTarget = existing.commandId;
          return { status: 'succeeded', result: { targetCommandId: existing.commandId, status: 'cancelling' }, ...context };
        }
        return {
          status: 'succeeded',
          result: { targetCommandId: existing.commandId, status: existing.status },
          ...context,
        };
      },
    });
    if (execution.kind === 'accepted' && abortTarget) {
      this.approvals.cancelForCommand(abortTarget);
      this.controllers.get(abortTarget)?.abort();
    }
    return execution;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const controller of this.controllers.values()) controller.abort();
    await Promise.allSettled([...this.tasks, ...this.deletionTasks]);
  }

  private enqueue(commandId: string, workspaceId: string): void {
    const state = this.states.get(workspaceId) ?? { queue: [] };
    state.queue.push(commandId);
    this.states.set(workspaceId, state);
    this.pump(workspaceId);
  }

  private pump(workspaceId: string): void {
    const state = this.states.get(workspaceId)!;
    if (this.stopped || state.running) return;
    while (state.queue.length > 0) {
      const commandId = state.queue.shift()!;
      const command = this.store.getCommand(commandId);
      if (!command || command.status !== 'queued') continue;
      state.running = commandId;
      const controller = new AbortController();
      this.controllers.set(commandId, controller);
      const task = this.execute(commandId, workspaceId, controller).finally(() => {
        this.tasks.delete(task);
        this.controllers.delete(commandId);
        state.running = undefined;
        this.pump(workspaceId);
      });
      this.tasks.add(task);
      return;
    }
  }

  private async execute(commandId: string, workspaceId: string, controller: AbortController): Promise<void> {
    const command = this.store.getCommand(commandId)!;
    const workspace = this.workspaces.find((entry) => entry.id === workspaceId)!;
    const session = this.store.getSession(command.sessionId)!;
    this.store.setCommandStatus(commandId, 'running', { sessionId: session.id, status: 'running' });
    try {
      const request: AgentRunRequest = {
        commandId,
        sessionId: session.id,
        ...(session.sdkSessionId ? { sdkSessionId: session.sdkSessionId } : {}),
        workspace,
        text: this.promptFor(commandId),
        permissionMode: this.permissionModeFor(commandId),
        claudeConfigDir: join(this.stateDir, 'claude-config'),
        ...(this.model ? { model: this.model } : {}),
        signal: controller.signal,
        emit: (kind, payload) => this.store.appendEvent(kind, payload, {
          commandId,
          workspaceId,
          sessionId: session.id,
        }),
        onSdkSession: (sdkSessionId) => this.store.setSdkSessionId(session.id, sdkSessionId),
        requestApproval: (approval) => this.approvals.request(commandId, approval),
        audit: (action, details) => this.store.audit({
          commandId,
          sessionId: session.id,
          action,
          details,
        }),
      };
      const result = await this.driver.run(request);
      if (result.sdkSessionId) this.store.setSdkSessionId(session.id, result.sdkSessionId);
      const current = this.store.getCommand(commandId);
      const cancelled = !this.stopped && (controller.signal.aborted || current?.status === 'cancelling');
      const status = this.stopped ? 'interrupted_unknown' : cancelled ? 'cancelled' : result.isError ? 'failed' : 'succeeded';
      this.store.setCommandStatus(commandId, status, {
        sessionId: session.id,
        status,
        result: result.result,
        subtype: result.subtype,
      }, this.stopped ? 'Daemon stopped; side effects are unknown' : result.isError && !cancelled ? result.result : undefined);
    } catch (error) {
      const current = this.store.getCommand(commandId);
      const cancelled = !this.stopped && (controller.signal.aborted || current?.status === 'cancelling');
      const status = this.stopped ? 'interrupted_unknown' : cancelled ? 'cancelled' : 'failed';
      const message = this.stopped
        ? 'Daemon stopped; side effects are unknown'
        : cancelled
          ? 'Cancelled by device'
          : error instanceof Error ? error.message : 'Agent failed';
      this.store.setCommandStatus(commandId, status, {
        sessionId: session.id,
        status,
      }, message);
    }
  }

  private promptFor(commandId: string): string {
    const request = this.store.getCommandRequest(commandId);
    if (typeof request.text !== 'string') throw new Error('Stored prompt is invalid');
    return request.text;
  }

  private permissionModeFor(commandId: string) {
    const request = this.store.getCommandRequest(commandId);
    return permissionModeSchema.parse(request.permissionMode ?? 'auto');
  }
}
