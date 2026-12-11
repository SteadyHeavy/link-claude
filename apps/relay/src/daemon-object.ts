import {
  LIMITS,
  PROTOCOL_VERSION,
  ProtocolError,
  daemonMessageSchema,
  deviceCommandSchema,
  idSchema,
  pairingCreateSchema,
  parseTextFrame,
  utf8Size,
} from '@link-claude/protocol';
import type {
  DaemonMessage,
  DeviceCommand,
  Target,
} from '@link-claude/protocol';
import { deviceCookieName, readCookie } from './cookies.js';
import type { Env } from './env.js';
import { isCurrentEpoch, nextEpoch } from './epoch.js';
import { bearerToken, emptyResponse, errorResponse, jsonResponse } from './http.js';
import { consumePairing, newPairingRecord } from './pairing.js';
import type { PairingRecord } from './pairing.js';
import { consumeRateToken, initialRateState } from './rate-limit.js';
import type { RateState } from './rate-limit.js';
import { SocketSender } from './send-queue.js';
import {
  createDeviceToken,
  createPairingSetup,
  equalSecretHashes,
  hashSecret,
  parseDaemonToken,
  parseDeviceToken,
  randomSecret,
} from './tokens.js';

const DAEMON_KEY = 'daemon';
const PAIRING_KEY = 'pairing';
const DEVICE_PREFIX = 'device:';

interface DaemonRecord {
  daemonId: string;
  tokenHash: string;
  epoch: number;
}

interface DeviceRecord {
  id: string;
  daemonId: string;
  label: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
}

interface BaseAttachment {
  daemonId: string;
  connectionId: string;
}

interface DaemonAttachment extends BaseAttachment {
  role: 'daemon';
  epoch: number;
}

interface ControlAttachment extends BaseAttachment {
  role: 'control';
}

interface DeviceAttachment extends BaseAttachment {
  role: 'device';
  deviceId: string;
  rate: RateState;
}

type SocketAttachment = DaemonAttachment | ControlAttachment | DeviceAttachment;

export class DaemonObject {
  private readonly sender = new SocketSender();
  private readonly departedSockets = new WeakSet<WebSocket>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === '/internal/enroll' && request.method === 'POST') {
        return await this.enroll(request);
      }
      const daemonMatch = /^\/internal\/ws\/daemon\/([0-9a-f-]+)$/i.exec(path);
      if (daemonMatch?.[1] !== undefined && request.method === 'GET') {
        return await this.connectDaemon(request, daemonMatch[1]);
      }
      const controlMatch = /^\/internal\/ws\/control\/([0-9a-f-]+)$/i.exec(path);
      if (controlMatch?.[1] !== undefined && request.method === 'GET') {
        return await this.connectControl(request, controlMatch[1]);
      }
      if (path === '/internal/ws/device' && request.method === 'GET') {
        return await this.connectDevice(request);
      }
      if (path === '/internal/pair' && request.method === 'POST') {
        return await this.pairDevice(request);
      }
      if (path === '/internal/me' && request.method === 'GET') {
        return await this.me(request);
      }
      if (path === '/internal/devices' && request.method === 'GET') {
        return await this.devices(request);
      }
      const revokeMatch = /^\/internal\/devices\/([0-9a-f-]+)\/revoke$/i.exec(path);
      if (revokeMatch?.[1] !== undefined && request.method === 'DELETE') {
        return await this.revokeDevice(request, revokeMatch[1]);
      }
      return errorResponse(404, 'not_found', 'Not found');
    } catch {
      return errorResponse(500, 'internal_error', 'Internal error');
    }
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = this.attachment(socket);
    if (attachment === undefined || typeof message !== 'string') {
      socket.close(1008, 'Invalid frame');
      return;
    }

    try {
      if (attachment.role === 'daemon') {
        await this.daemonFrame(socket, attachment, message);
      } else if (attachment.role === 'control') {
        await this.controlFrame(socket, attachment, message);
      } else {
        await this.deviceFrame(socket, attachment, message);
      }
    } catch (error) {
      if (error instanceof ProtocolError) {
        socket.close(error.code === 'frame_too_large' ? 1009 : 1008, 'Invalid frame');
      } else {
        socket.close(1011, 'Internal error');
      }
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    await this.daemonDeparted(socket);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    socket.close(1011, 'Connection error');
    await this.daemonDeparted(socket);
  }

  private async enroll(request: Request): Promise<Response> {
    const body = await readObject(request);
    if (
      !idSchema.safeParse(body.daemonId).success ||
      typeof body.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.tokenHash)
    ) {
      return errorResponse(400, 'invalid_enrollment', 'Invalid enrollment');
    }
    const daemonId = body.daemonId as string;
    return await this.ctx.blockConcurrencyWhile(async () => {
      if (await this.daemon() !== undefined) {
        return errorResponse(409, 'already_enrolled', 'Daemon is already enrolled');
      }
      const record: DaemonRecord = { daemonId, tokenHash: body.tokenHash as string, epoch: 0 };
      await this.ctx.storage.put(DAEMON_KEY, record);
      return emptyResponse(204);
    });
  }

  private async connectDaemon(request: Request, daemonId: string): Promise<Response> {
    if (!idSchema.safeParse(daemonId).success || !isWebSocketRequest(request)) {
      return errorResponse(400, 'invalid_upgrade', 'WebSocket upgrade required');
    }
    if (!await this.authenticateDaemon(request, daemonId)) {
      return errorResponse(401, 'unauthorized', 'Unauthorized');
    }

    return await this.ctx.blockConcurrencyWhile(async () => {
      const daemon = await this.daemon();
      if (daemon === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');
      const epoch = nextEpoch(daemon.epoch);
      await this.ctx.storage.put(DAEMON_KEY, { ...daemon, epoch });

      for (const candidate of this.ctx.getWebSockets()) {
        if (this.attachment(candidate)?.role === 'daemon') {
          candidate.close(1012, 'Replaced by a newer connection');
        }
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.ctx.acceptWebSocket(server, ['daemon']);
      this.attach(server, {
        role: 'daemon',
        daemonId,
        epoch,
        connectionId: crypto.randomUUID(),
      });
      this.sender.send(server, {
        v: PROTOCOL_VERSION,
        type: 'relay.welcome',
        daemonId,
        epoch,
      });
      this.broadcastStatus(true, epoch);
      return upgradeResponse(client);
    });
  }

  private async connectControl(request: Request, daemonId: string): Promise<Response> {
    if (!idSchema.safeParse(daemonId).success || !isWebSocketRequest(request)) {
      return errorResponse(400, 'invalid_upgrade', 'WebSocket upgrade required');
    }
    if (!await this.authenticateDaemon(request, daemonId)) {
      return errorResponse(401, 'unauthorized', 'Unauthorized');
    }
    const daemon = await this.daemon();
    if (daemon === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ['control']);
    this.attach(server, {
      role: 'control',
      daemonId,
      connectionId: crypto.randomUUID(),
    });
    return upgradeResponse(client);
  }

  private async connectDevice(request: Request): Promise<Response> {
    if (!isWebSocketRequest(request)) {
      return errorResponse(400, 'invalid_upgrade', 'WebSocket upgrade required');
    }
    const parsed = this.requestDeviceToken(request);
    if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');

    return await this.ctx.blockConcurrencyWhile(async () => {
      const device = await this.authenticateDevice(parsed);
      if (device === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');
      const daemon = await this.daemon();
      if (daemon === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');

      const now = new Date().toISOString();
      const updated = { ...device, lastSeenAt: now };
      await this.ctx.storage.put(deviceKey(device.id), updated);
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      const connectionId = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, ['device', device.id]);
      this.attach(server, {
        role: 'device',
        daemonId: device.daemonId,
        deviceId: device.id,
        connectionId,
        rate: initialRateState(Date.now()),
      });
      const daemonSocket = this.currentDaemonSocket(daemon);
      this.sender.send(server, {
        v: PROTOCOL_VERSION,
        type: 'relay.status',
        deviceId: device.id,
        connectionId,
        daemonOnline: daemonSocket !== undefined,
        daemonEpoch: daemonSocket === undefined ? null : daemon.epoch,
      });
      return upgradeResponse(client);
    });
  }

  private async pairDevice(request: Request): Promise<Response> {
    const body = await readObject(request);
    if (
      !idSchema.safeParse(body.daemonId).success ||
      typeof body.secretHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.secretHash) ||
      typeof body.label !== 'string' || body.label.trim().length === 0 || body.label.trim().length > 80
    ) {
      return errorResponse(400, 'pairing_failed', 'Pairing failed');
    }
    const daemonId = body.daemonId as string;
    const secretHash = body.secretHash as string;
    const label = (body.label as string).trim();

    return await this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<PairingRecord>(PAIRING_KEY);
      const consumed = consumePairing(stored, daemonId, secretHash, Date.now());
      if (consumed.record === undefined) {
        await this.ctx.storage.delete(PAIRING_KEY);
      } else {
        await this.ctx.storage.put(PAIRING_KEY, consumed.record);
      }
      if (!consumed.ok) return errorResponse(400, 'pairing_failed', 'Pairing failed');

      const id = crypto.randomUUID();
      const secret = randomSecret();
      const token = createDeviceToken(daemonId, id, secret);
      const now = new Date().toISOString();
      const device: DeviceRecord = {
        id,
        daemonId,
        label,
        tokenHash: await hashSecret('device', daemonId, secret, id),
        createdAt: now,
        lastSeenAt: now,
      };
      await this.ctx.storage.put(deviceKey(id), device);
      const daemon = await this.daemon();
      return jsonResponse({
        daemonId,
        token,
        device: publicDevice(device),
        daemonOnline: daemon !== undefined && this.currentDaemonSocket(daemon) !== undefined,
      });
    });
  }

  private async me(request: Request): Promise<Response> {
    const parsed = this.requestDeviceToken(request);
    if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');
    const device = await this.authenticateDevice(parsed);
    const daemon = await this.daemon();
    if (device === undefined || daemon === undefined) {
      return errorResponse(401, 'unauthorized', 'Unauthorized');
    }
    return jsonResponse({
      daemonId: daemon.daemonId,
      device: publicDevice(device),
      daemonOnline: this.currentDaemonSocket(daemon) !== undefined,
    });
  }

  private async devices(request: Request): Promise<Response> {
    const parsed = this.requestDeviceToken(request);
    if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');
    if (await this.authenticateDevice(parsed) === undefined) {
      return errorResponse(401, 'unauthorized', 'Unauthorized');
    }
    const stored = await this.ctx.storage.list<DeviceRecord>({ prefix: DEVICE_PREFIX });
    const devices = [...stored.values()]
      .map(publicDevice)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    return jsonResponse({ devices });
  }

  private async revokeDevice(request: Request, id: string): Promise<Response> {
    if (!idSchema.safeParse(id).success) return errorResponse(404, 'not_found', 'Not found');
    const parsed = this.requestDeviceToken(request);
    if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized');
    return await this.ctx.blockConcurrencyWhile(async () => {
      if (await this.authenticateDevice(parsed) === undefined) {
        return errorResponse(401, 'unauthorized', 'Unauthorized');
      }
      const device = await this.ctx.storage.get<DeviceRecord>(deviceKey(id));
      if (device === undefined || device.daemonId !== parsed.daemonId) {
        return errorResponse(404, 'not_found', 'Not found');
      }
      const revoked = { ...device, revokedAt: device.revokedAt ?? new Date().toISOString() };
      await this.ctx.storage.put(deviceKey(id), revoked);
      for (const socket of this.ctx.getWebSockets()) {
        const attachment = this.attachment(socket);
        if (attachment?.role === 'device' && attachment.deviceId === id) {
          socket.close(4401, 'Device revoked');
        }
      }
      return emptyResponse(204);
    });
  }

  private async daemonFrame(
    socket: WebSocket,
    attachment: DaemonAttachment,
    text: string,
  ): Promise<void> {
    const message = parseTextFrame(text, LIMITS.daemonFrameBytes, daemonMessageSchema);
    const daemon = await this.daemon();
    if (daemon === undefined || message.daemonId !== attachment.daemonId) {
      socket.close(1008, 'Invalid daemon identity');
      return;
    }
    if (!isCurrentEpoch(message.daemonId, message.epoch, daemon.daemonId, daemon.epoch) ||
        message.epoch !== attachment.epoch) {
      // Late frames from replaced data connections have no side effects.
      return;
    }

    if (message.type === 'event' && message.target === undefined) {
      for (const candidate of this.ctx.getWebSockets()) {
        if (this.attachment(candidate)?.role === 'device') this.sender.send(candidate, message);
      }
      return;
    }
    if (message.target !== undefined) this.sendTarget(message.target, message);
  }

  private async controlFrame(
    socket: WebSocket,
    attachment: ControlAttachment,
    text: string,
  ): Promise<void> {
    parseTextFrame(text, LIMITS.controlFrameBytes, pairingCreateSchema);
    const secret = randomSecret();
    const setup = createPairingSetup(attachment.daemonId, secret);
    const now = Date.now();
    const record = newPairingRecord(
      attachment.daemonId,
      await hashSecret('pairing', attachment.daemonId, secret),
      now,
    );
    await this.ctx.storage.put(PAIRING_KEY, record);
    this.sender.send(socket, {
      v: PROTOCOL_VERSION,
      type: 'pairing.created',
      setup,
      expiresAt: new Date(record.expiresAt).toISOString(),
    });
  }

  private async deviceFrame(
    socket: WebSocket,
    attachment: DeviceAttachment,
    text: string,
  ): Promise<void> {
    const rate = consumeRateToken(attachment.rate, Date.now());
    this.attach(socket, { ...attachment, rate: rate.state });
    if (!rate.allowed) {
      socket.close(1008, 'Rate limit exceeded');
      return;
    }

    const command = parseTextFrame(text, LIMITS.deviceFrameBytes, deviceCommandSchema);
    const [device, daemon] = await Promise.all([
      this.ctx.storage.get<DeviceRecord>(deviceKey(attachment.deviceId)),
      this.daemon(),
    ]);
    if (device === undefined || device.revokedAt !== undefined || daemon === undefined) {
      socket.close(1008, 'Device revoked');
      return;
    }
    await this.ctx.storage.put(deviceKey(device.id), {
      ...device,
      lastSeenAt: new Date().toISOString(),
    });

    const daemonSocket = this.currentDaemonSocket(daemon);
    if (daemonSocket === undefined) {
      this.sender.send(socket, relayOfflineError(command));
      return;
    }
    this.sender.send(daemonSocket, {
      v: PROTOCOL_VERSION,
      type: 'device.command',
      deviceId: attachment.deviceId,
      connectionId: attachment.connectionId,
      command,
    });
  }

  private async authenticateDaemon(request: Request, daemonId: string): Promise<boolean> {
    const token = bearerToken(request);
    if (token === undefined) return false;
    const parsed = parseDaemonToken(token);
    if (parsed === undefined || parsed.daemonId !== daemonId) return false;
    const daemon = await this.daemon();
    if (daemon === undefined || daemon.daemonId !== daemonId) return false;
    const presentedHash = await hashSecret('daemon', daemonId, parsed.secret);
    return equalSecretHashes(daemon.tokenHash, presentedHash);
  }

  private requestDeviceToken(request: Request): ReturnType<typeof parseDeviceToken> {
    const token = readCookie(request.headers.get('Cookie'), deviceCookieName(this.env));
    return token === undefined ? undefined : parseDeviceToken(token);
  }

  private async authenticateDevice(
    parsed: NonNullable<ReturnType<typeof parseDeviceToken>>,
  ): Promise<DeviceRecord | undefined> {
    const daemon = await this.daemon();
    if (daemon === undefined || daemon.daemonId !== parsed.daemonId) return undefined;
    const device = await this.ctx.storage.get<DeviceRecord>(deviceKey(parsed.deviceId));
    if (device === undefined || device.daemonId !== parsed.daemonId || device.revokedAt !== undefined) {
      return undefined;
    }
    const presentedHash = await hashSecret('device', parsed.daemonId, parsed.secret, parsed.deviceId);
    return equalSecretHashes(device.tokenHash, presentedHash) ? device : undefined;
  }

  private currentDaemonSocket(daemon: DaemonRecord, exclude?: WebSocket): WebSocket | undefined {
    if (daemon.epoch <= 0) return undefined;
    return this.ctx.getWebSockets().find((socket) => {
      if (socket === exclude) return false;
      const attachment = this.attachment(socket);
      return attachment?.role === 'daemon' &&
        attachment.daemonId === daemon.daemonId && attachment.epoch === daemon.epoch;
    });
  }

  private sendTarget(target: Target, message: DaemonMessage): void {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = this.attachment(socket);
      if (
        attachment?.role === 'device' && attachment.deviceId === target.deviceId &&
        (target.connectionId === undefined || attachment.connectionId === target.connectionId)
      ) {
        this.sender.send(socket, message);
      }
    }
  }

  private broadcastStatus(online: boolean, epoch: number): void {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = this.attachment(socket);
      if (attachment?.role !== 'device') continue;
      this.sender.send(socket, {
        v: PROTOCOL_VERSION,
        type: 'relay.status',
        deviceId: attachment.deviceId,
        connectionId: attachment.connectionId,
        daemonOnline: online,
        daemonEpoch: online ? epoch : null,
      });
    }
  }

  private async daemonDeparted(socket: WebSocket): Promise<void> {
    if (this.departedSockets.has(socket)) return;
    this.departedSockets.add(socket);
    const departed = this.attachment(socket);
    if (departed?.role !== 'daemon') return;
    const daemon = await this.daemon();
    if (daemon === undefined || departed.epoch !== daemon.epoch) return;
    if (this.currentDaemonSocket(daemon, socket) !== undefined) return;
    this.broadcastStatus(false, daemon.epoch);
  }

  private async daemon(): Promise<DaemonRecord | undefined> {
    return await this.ctx.storage.get<DaemonRecord>(DAEMON_KEY);
  }

  private attachment(socket: WebSocket): SocketAttachment | undefined {
    try {
      return socket.deserializeAttachment() as SocketAttachment | undefined;
    } catch {
      return undefined;
    }
  }

  private attach(socket: WebSocket, attachment: SocketAttachment): void {
    if (utf8Size(JSON.stringify(attachment)) >= LIMITS.attachmentBytes) {
      throw new RangeError('WebSocket attachment is too large');
    }
    socket.serializeAttachment(attachment);
  }
}

function publicDevice(device: DeviceRecord): {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
} {
  return {
    id: device.id,
    label: device.label,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.revokedAt === undefined ? {} : { revokedAt: device.revokedAt }),
  };
}

function relayOfflineError(command: DeviceCommand): {
  v: typeof PROTOCOL_VERSION;
  type: 'relay.error';
  code: 'daemon_offline';
  message: string;
  retryable: true;
  requestId: string;
  commandId?: string;
} {
  return {
    v: PROTOCOL_VERSION,
    type: 'relay.error',
    code: 'daemon_offline',
    message: 'Daemon is offline; retry explicitly after it reconnects',
    retryable: true,
    requestId: command.requestId,
    ...('commandId' in command ? { commandId: command.commandId } : {}),
  };
}

function deviceKey(id: string): string {
  return `${DEVICE_PREFIX}${id}`;
}

function isWebSocketRequest(request: Request): boolean {
  return request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
}

function upgradeResponse(socket: WebSocket): Response {
  return new Response(null, { status: 101, webSocket: socket });
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (utf8Size(text) > 8192) throw new TypeError('Body too large');
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object');
  }
  return value as Record<string, unknown>;
}
