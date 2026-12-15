import {
  LIMITS,
  type DeviceCommand,
  type Target,
} from '@link-claude/protocol';
import type { AgentDriver } from './agent.js';
import { ApprovalManager } from './approval.js';
import type { DaemonConfig } from './config.js';
import { RelayConnector } from './connector.js';
import type { Logger } from './logger.js';
import { Runner } from './runner.js';
import { Store } from './store.js';

export class DaemonRuntime {
  readonly store: Store;
  private readonly approvals: ApprovalManager;
  private readonly runner: Runner;
  private readonly connector: RelayConnector;
  private stopping = false;

  constructor(
    private readonly config: DaemonConfig,
    token: string,
    driver: AgentDriver,
    private readonly logger: Logger,
    private readonly stateDir: string,
    private readonly refreshWorkspaces: () => void = () => undefined,
  ) {
    this.store = new Store(stateDir);
    this.store.setEventListener((event, target) => {
      if (!this.connector.sendEvent(event, target)) {
        // The SQLite event remains authoritative. Devices recover it by seq.
      }
    });
    this.approvals = new ApprovalManager(this.store, config.approvalTtlMs ?? LIMITS.approvalTtlMs);
    this.runner = new Runner(
      this.store,
      driver,
      config.workspaces,
      this.approvals,
      stateDir,
      config.model,
    );
    this.connector = new RelayConnector(config, token, {
      onCommand: (command, deviceId, connectionId) => this.handleCommand(command, deviceId, connectionId),
      onConnection: (online) => this.logger.info(online ? 'Relay connected' : 'Relay disconnected'),
    });
  }

  start(): void {
    this.store.recoverInterrupted();
    this.connector.start();
    this.logger.info(`Daemon started for ${this.config.daemonId}`);
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    await this.connector.stop();
    this.approvals.stop();
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 5000);
      void this.runner.stop().finally(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    this.store.recoverInterrupted();
    this.store.close();
    this.logger.info('Daemon stopped');
  }

  private async handleCommand(command: DeviceCommand, deviceId: string, connectionId: string): Promise<void> {
    const target: Target = { deviceId, connectionId };
    const requestId = command.requestId;
    const commandId = 'commandId' in command ? command.commandId : undefined;
    try {
      switch (command.type) {
        case 'hello': {
          this.refreshWorkspaces();
          this.connector.sendSnapshot(target, this.store.snapshot(this.config.workspaces));
          return;
        }
        case 'replay.request': {
          this.sendReplay(target, requestId, command.knownStreamId && command.knownStreamId !== this.store.streamId ? 0 : command.afterSeq);
          return;
        }
        case 'command.submit': {
          this.refreshWorkspaces();
          const execution = this.runner.submit(command, deviceId, target);
          if (execution.kind === 'conflict') this.connector.sendError(target, requestId, commandId, 'command_id_conflict', 'Command ID was already used for a different request');
          return;
        }
        case 'session.delete': {
          const execution = await this.runner.deleteSession(command, deviceId, target);
          if (execution.kind === 'conflict') this.connector.sendError(target, requestId, commandId, 'command_id_conflict', 'Command ID was already used for a different request');
          return;
        }
        case 'command.cancel': {
          const execution = this.runner.cancel(command, deviceId, target);
          if (execution.kind === 'conflict') this.connector.sendError(target, requestId, commandId, 'command_id_conflict', 'Command ID was already used for a different request');
          return;
        }
        case 'approval.respond': {
          const execution = this.approvals.respond(command, deviceId, target);
          if (execution.kind === 'conflict') this.connector.sendError(target, requestId, commandId, 'command_id_conflict', 'Command ID was already used for a different request');
          return;
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : 'internal_error';
      this.connector.sendError(target, requestId, commandId, code.slice(0, 100), 'Command was rejected');
    }
  }

  private sendReplay(target: Target, requestId: string, afterSeq: number): void {
    const events = this.store.eventsAfter(afterSeq, Math.min(50, LIMITS.replayEvents));
    const nextAfterSeq = events.at(-1)?.seq ?? afterSeq;
    const hasMore = this.store.eventsAfter(nextAfterSeq, 1).length > 0;
    if (!this.connector.sendReplay(target, requestId, events, hasMore, nextAfterSeq)) {
      if (events.length > 1) {
        const first = events[0]!;
        this.connector.sendReplay(target, requestId, [first], true, first.seq);
      } else if (events.length === 1) {
        this.connector.sendError(target, requestId, undefined, 'replay_frame_too_large', 'An event exceeds the relay frame limit');
      }
    }
  }
}
