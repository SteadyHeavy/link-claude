import {
  LIMITS,
  parseTextFrame,
  PROTOCOL_VERSION,
  relayDaemonMessageSchema,
  type DaemonMessage,
  type DeviceCommand,
  type Snapshot,
  type StreamEvent,
  type Target,
  utf8Size,
} from '@link-claude/protocol';
import WebSocket, { type RawData } from 'ws';
import type { DaemonConfig } from './config.js';
import { relayEndpoint } from './config.js';
import { createRelayProxyAgent } from './relay-proxy.js';

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

export class RelayConnector {
  private ws?: WebSocket;
  private epoch?: number;
  private reconnectTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private stopped = false;
  private alive = true;

  constructor(
    private readonly config: DaemonConfig,
    private readonly token: string,
    private readonly handlers: {
      onCommand: (command: DeviceCommand, deviceId: string, connectionId: string) => void | Promise<void>;
      onConnection?: (online: boolean) => void;
    },
  ) {}

  get online(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.epoch !== undefined;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = undefined;
    this.epoch = undefined;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        ws.terminate();
        resolve();
      }, 2000);
      ws.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });
      ws.close(1001, 'Daemon stopping');
    });
  }

  sendEvent(event: StreamEvent, target?: Target): boolean {
    return this.send({ v: PROTOCOL_VERSION, type: 'event', daemonId: this.config.daemonId, epoch: this.epoch!, target, event });
  }

  sendSnapshot(target: Target, snapshot: Snapshot): boolean {
    return this.send({ v: PROTOCOL_VERSION, type: 'snapshot', daemonId: this.config.daemonId, epoch: this.epoch!, target, snapshot });
  }

  sendReplay(target: Target, requestId: string, events: StreamEvent[], hasMore: boolean, nextAfterSeq: number): boolean {
    return this.send({
      v: PROTOCOL_VERSION,
      type: 'replay.chunk',
      daemonId: this.config.daemonId,
      epoch: this.epoch!,
      target,
      requestId,
      events,
      hasMore,
      nextAfterSeq,
    });
  }

  sendError(target: Target | undefined, requestId: string | undefined, commandId: string | undefined, code: string, message: string): boolean {
    return this.send({
      v: PROTOCOL_VERSION,
      type: 'error',
      daemonId: this.config.daemonId,
      epoch: this.epoch!,
      target,
      requestId,
      commandId,
      code,
      message,
    });
  }

  private send(message: DaemonMessage): boolean {
    if (!this.online || !this.ws || this.epoch === undefined || this.ws.bufferedAmount > LIMITS.relayQueuedBytes) return false;
    if (message.daemonId !== this.config.daemonId || message.epoch !== this.epoch) return false;
    const text = JSON.stringify(message);
    if (utf8Size(text) > LIMITS.daemonFrameBytes) return false;
    this.ws.send(text);
    return true;
  }

  private connect(): void {
    if (this.stopped) return;
    const url = relayEndpoint(this.config.relayUrl, `/ws/daemon/${this.config.daemonId}`);
    const ws = new WebSocket(url, {
      agent: createRelayProxyAgent(),
      headers: { Authorization: `Bearer ${this.token}` },
      rejectUnauthorized: true,
      handshakeTimeout: 15_000,
      maxPayload: LIMITS.deviceFrameBytes,
    });
    this.ws = ws;
    this.alive = true;
    ws.once('open', () => {
      this.reconnectAttempt = 0;
      this.alive = true;
      this.pingTimer = setInterval(() => {
        if (!this.alive) {
          ws.terminate();
          return;
        }
        this.alive = false;
        ws.ping();
      }, 30_000);
    });
    ws.on('pong', () => { this.alive = true; });
    ws.on('message', (data) => {
      void this.receive(ws, data).catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(1003, 'Protocol error');
      });
    });
    ws.once('close', () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.ws === ws) this.ws = undefined;
      this.epoch = undefined;
      this.handlers.onConnection?.(false);
      this.scheduleReconnect();
    });
    ws.once('error', () => {
      // The close handler owns reconnects. Never log headers or tokens.
    });
  }

  private async receive(ws: WebSocket, data: RawData): Promise<void> {
    if (this.ws !== ws) return;
    const message = parseTextFrame(rawText(data), LIMITS.deviceFrameBytes, relayDaemonMessageSchema);
    if (message.type === 'relay.welcome') {
      if (message.daemonId !== this.config.daemonId) throw new Error('Wrong daemon identity');
      this.epoch = message.epoch;
      this.handlers.onConnection?.(true);
      return;
    }
    if (this.epoch === undefined) throw new Error('Command received before welcome');
    await this.handlers.onCommand(message.command, message.deviceId, message.connectionId);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const base = Math.min(30_000, 1000 * 2 ** this.reconnectAttempt++);
    const delay = Math.floor(base * (0.75 + Math.random() * 0.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }
}
