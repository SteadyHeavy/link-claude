import type { CommandExecution, Store } from './store.js';
import type { ApprovalRequest } from './agent.js';
import type { DeviceCommand, Target } from '@link-claude/protocol';

interface Waiter {
  resolve: (result: { allow: boolean; reason: string }) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalManager {
  private readonly waiters = new Map<string, Waiter>();
  private stopped = false;

  constructor(private readonly store: Store, private readonly ttlMs: number) {}

  async request(commandId: string, request: ApprovalRequest): Promise<{ allow: boolean; reason: string }> {
    if (this.stopped) return { allow: false, reason: 'Daemon is stopping' };
    const approval = this.store.createApproval({ commandId, ...request, ttlMs: this.ttlMs });
    this.store.setCommandStatus(commandId, 'waiting_approval');
    return new Promise((resolve) => {
      const delay = Math.max(1, Date.parse(approval.expiresAt) - Date.now());
      const timer = setTimeout(() => {
        const resolution = this.store.resolveApproval(approval.approvalId, 'expired', 'Approval timed out');
        if (resolution.changed) this.finish(approval.approvalId, { allow: false, reason: 'Approval timed out' });
      }, delay);
      this.waiters.set(approval.approvalId, { resolve, timer });
    });
  }

  respond(command: Extract<DeviceCommand, { type: 'approval.respond' }>, deviceId: string, target: Target): CommandExecution {
    let resolution: { changed: boolean } = { changed: false };
    const execution = this.store.executeCommand({
      commandId: command.commandId,
      deviceId,
      request: {
        type: command.type,
        approvalId: command.approvalId,
        decision: command.decision,
      },
      target,
      mutate: () => {
        const approval = this.store.getApproval(command.approvalId);
        if (!approval) {
          return { status: 'rejected', result: { error: 'approval_not_found' } };
        }
        if (approval.status !== 'pending') {
          return { status: 'rejected', result: { error: 'approval_not_pending', approval } };
        }
        const status = command.decision === 'approve' ? 'approved' : 'denied';
        resolution = this.store.resolveApproval(command.approvalId, status, `Device ${deviceId} selected ${command.decision}`);
        if (!resolution.changed) return { status: 'rejected', result: { error: 'approval_not_pending' } };
        return { status: 'succeeded', result: { approval: this.store.getApproval(command.approvalId) } };
      },
    });
    if (execution.kind === 'accepted' && resolution.changed) {
      this.finish(command.approvalId, {
        allow: command.decision === 'approve',
        reason: command.decision === 'approve' ? 'Approved once' : 'Denied by device',
      });
    }
    return execution;
  }

  cancelForCommand(commandId: string): void {
    for (const [approvalId, waiter] of this.waiters) {
      const approval = this.store.getApproval(approvalId);
      if (approval?.commandId !== commandId || approval.status !== 'pending') continue;
      const resolution = this.store.resolveApproval(approvalId, 'cancelled', 'Command cancelled by device');
      if (!resolution.changed) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      waiter.resolve({ allow: false, reason: 'Command cancelled by device' });
    }
  }

  stop(): void {
    this.stopped = true;
    for (const [approvalId, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ allow: false, reason: 'Daemon stopped; side effects are unknown' });
      this.waiters.delete(approvalId);
    }
  }

  private finish(approvalId: string, result: { allow: boolean; reason: string }): void {
    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      waiter.resolve(result);
    }
    const approval = this.store.getApproval(approvalId);
    if (approval) {
      const command = this.store.getCommand(approval.commandId);
      if (command?.status === 'waiting_approval') this.store.setCommandStatus(command.commandId, 'running');
    }
  }
}
