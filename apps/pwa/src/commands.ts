import { PROTOCOL_VERSION, type DeviceCommand, type PermissionMode } from '@link-claude/protocol';

export type SideEffectCommand = Extract<
  DeviceCommand,
  { type: 'command.submit' | 'command.cancel' | 'approval.respond' | 'session.delete' }
>;

export interface TrackedCommand {
  command: SideEffectCommand;
  attempts: number;
}

export type CommandTransport = (command: SideEffectCommand) => void;
export type IdFactory = () => string;

export const browserIdFactory: IdFactory = () => crypto.randomUUID();

/**
 * In-memory command identity and retry tracking. Nothing here is persisted, so
 * a reload can never replay a side-effecting command automatically.
 */
export class CommandTracker {
  private readonly commands = new Map<string, TrackedCommand>();

  constructor(private readonly newId: IdFactory = browserIdFactory) {}

  createSubmit(workspaceId: string, text: string, sessionId?: string, permissionMode: PermissionMode = 'auto'): SideEffectCommand {
    return this.track({
      v: PROTOCOL_VERSION,
      type: 'command.submit',
      requestId: this.newId(),
      commandId: this.newId(),
      workspaceId,
      ...(sessionId === undefined ? {} : { sessionId }),
      permissionMode,
      text,
    });
  }

  createSessionDelete(sessionId: string): SideEffectCommand {
    return this.track({
      v: PROTOCOL_VERSION,
      type: 'session.delete',
      requestId: this.newId(),
      commandId: this.newId(),
      sessionId,
    });
  }

  createCancel(targetCommandId: string): SideEffectCommand {
    return this.track({
      v: PROTOCOL_VERSION,
      type: 'command.cancel',
      requestId: this.newId(),
      commandId: this.newId(),
      targetCommandId,
    });
  }

  createApprovalResponse(approvalId: string, decision: 'approve' | 'deny'): SideEffectCommand {
    return this.track({
      v: PROTOCOL_VERSION,
      type: 'approval.respond',
      requestId: this.newId(),
      commandId: this.newId(),
      approvalId,
      decision,
    });
  }

  send(command: SideEffectCommand, transport: CommandTransport): TrackedCommand {
    const tracked = this.commands.get(command.commandId);
    if (!tracked || tracked.command !== command) {
      throw new Error('Command was not created by this tracker');
    }
    transport(command);
    const updated = { command, attempts: tracked.attempts + 1 };
    this.commands.set(command.commandId, updated);
    return updated;
  }

  retry(commandId: string, transport: CommandTransport): TrackedCommand | null {
    const tracked = this.commands.get(commandId);
    if (!tracked) return null;
    return this.send(tracked.command, transport);
  }

  acknowledge(commandId: string): void {
    this.commands.delete(commandId);
  }

  pending(): TrackedCommand[] {
    return [...this.commands.values()];
  }

  clear(): void {
    this.commands.clear();
  }

  private track<T extends SideEffectCommand>(command: T): T {
    if (this.commands.has(command.commandId)) throw new Error('Duplicate command ID');
    this.commands.set(command.commandId, { command, attempts: 0 });
    return command;
  }
}
