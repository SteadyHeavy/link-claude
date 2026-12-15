import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { type RawData } from 'ws';
import {
  PROTOCOL_VERSION,
  type DaemonMessage,
  type DeviceCommand,
  type RelayDeviceMessage,
  type StreamEvent,
} from '@link-claude/protocol';
import { ensurePrivateDirectory, type DaemonConfig } from '../src/config.js';
import { createPairing, enrollDaemon } from '../src/control.js';
import { Logger } from '../src/logger.js';
import { LocalMockDriver } from '../src/mock-driver.js';
import { DaemonRuntime } from '../src/runtime.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const origin = 'http://127.0.0.1:18787';
const enrollmentSecret = 'local-e2e-secret';
type Incoming = DaemonMessage | RelayDeviceMessage;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class DeviceClient {
  readonly messages: Incoming[] = [];
  closeCode?: number;

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data: RawData) => {
      this.messages.push(JSON.parse(data.toString()) as Incoming);
    });
    socket.on('close', (code) => { this.closeCode = code; });
  }

  static async connect(cookie: string): Promise<DeviceClient> {
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/ws/device`, {
      headers: { Origin: origin, Cookie: cookie },
    });
    const client = new DeviceClient(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return client;
  }

  send(command: DeviceCommand): void {
    this.socket.send(JSON.stringify(command));
  }

  async waitFor<T extends Incoming>(predicate: (message: Incoming) => message is T, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let index = 0;
    for (;;) {
      for (; index < this.messages.length; index += 1) {
        const message = this.messages[index]!;
        if (predicate(message)) return message;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for device message');
      await sleep(20);
    }
  }

  async waitForEvent(predicate: (event: StreamEvent) => boolean): Promise<StreamEvent> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const found = this.messages.find((message): message is Extract<DaemonMessage, { type: 'event' }> =>
        message.type === 'event' && predicate(message.event));
      if (found) return found.event;
      if (Date.now() > deadline) throw new Error('Timed out waiting for stream event');
      await sleep(20);
    }
  }

  close(): void {
    this.socket.close();
  }

  terminate(): void {
    this.socket.terminate();
  }
}

async function waitForRelay(child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Wrangler exited early:\n${output()}`);
    try {
      const response = await fetch(`${origin}/api/health`);
      if (response.ok) return;
    } catch {
      // Retry while workerd starts.
    }
    if (Date.now() > deadline) throw new Error(`Wrangler startup timed out:\n${output()}`);
    await sleep(250);
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function main(): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), 'link-claude-e2e-'));
  ensurePrivateDirectory(stateDir);
  let logs = '';
  const localWrangler = join(root, 'node_modules', 'wrangler-ubuntu20', 'bin', 'wrangler.js');
  const child = spawn(process.execPath, [
    localWrangler,
    'dev',
    '--config', 'apps/relay/wrangler.jsonc',
    '--ip', '127.0.0.1',
    '--port', '18787',
    '--var', `LINK_CLAUDE_ENROLL_TOKEN:${enrollmentSecret}`,
    '--var', 'ALLOW_INSECURE_HTTP:true',
  ], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (data: Buffer) => { logs = `${logs}${data}`.slice(-20_000); });
  child.stderr?.on('data', (data: Buffer) => { logs = `${logs}${data}`.slice(-20_000); });
  let runtime: DaemonRuntime | undefined;
  const devices: DeviceClient[] = [];
  process.env.LINK_CLAUDE_ALLOW_INSECURE_RELAY = 'true';
  delete process.env.LINK_CLAUDE_RELAY_PROXY;

  try {
    await waitForRelay(child, () => logs);
    const enrolled = await enrollDaemon(`${origin.replace('http:', 'ws:')}/`, enrollmentSecret);
    const config: DaemonConfig = {
      version: 1,
      relayUrl: `${origin.replace('http:', 'ws:')}/`,
      daemonId: enrolled.daemonId,
      createdAt: new Date().toISOString(),
      workspaces: [{ id: 'default', name: 'Default', root }],
    };
    runtime = new DaemonRuntime(config, enrolled.token, new LocalMockDriver(), new Logger(stateDir), stateDir);
    runtime.start();
    const pairing = await createPairing(config.relayUrl, config.daemonId, enrolled.token);
    const pairResponse = await fetch(`${origin}/api/devices/pair`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ setup: pairing.setup, label: 'E2E device' }),
    });
    if (!pairResponse.ok) throw new Error(`Pairing failed: ${pairResponse.status}`);
    const me = await pairResponse.json() as { device: { id: string } };
    const setCookie = pairResponse.headers.get('set-cookie');
    const cookie = setCookie?.split(';')[0];
    if (!cookie) throw new Error('Pairing did not set a device cookie');

    const device = await DeviceClient.connect(cookie);
    devices.push(device);
    await device.waitFor((message): message is Extract<RelayDeviceMessage, { type: 'relay.status' }> =>
      message.type === 'relay.status' && message.daemonOnline);
    device.send({ v: PROTOCOL_VERSION, type: 'hello', requestId: crypto.randomUUID(), afterSeq: 0 });
    await device.waitFor((message): message is Extract<DaemonMessage, { type: 'snapshot' }> => message.type === 'snapshot');

    const commandId = crypto.randomUUID();
    const submit: DeviceCommand = {
      v: PROTOCOL_VERSION,
      type: 'command.submit',
      requestId: crypto.randomUUID(),
      commandId,
      workspaceId: 'default',
      text: 'hello from e2e',
    };
    device.send(submit);
    await device.waitForEvent((event) => event.commandId === commandId && event.kind === 'run.result');
    device.send(submit);
    await device.waitForEvent((event) => event.commandId === commandId && event.kind === 'command.ack' &&
      (event.payload as { status?: string }).status === 'duplicate');
    const userEvents = device.messages.filter((message) => message.type === 'event' &&
      message.event.commandId === commandId && message.event.kind === 'message.user');
    if (userEvents.length !== 1) throw new Error('Duplicate command executed more than once');

    const approvalCommandId = crypto.randomUUID();
    device.send({
      v: PROTOCOL_VERSION,
      type: 'command.submit',
      requestId: crypto.randomUUID(),
      commandId: approvalCommandId,
      workspaceId: 'default',
      text: 'approval please',
    });
    const pending = await device.waitForEvent((event) => event.commandId === approvalCommandId && event.kind === 'approval.state' &&
      (event.payload as { approval?: { status?: string } }).approval?.status === 'pending');
    const approval = (pending.payload as { approval: { approvalId: string } }).approval;
    device.send({
      v: PROTOCOL_VERSION,
      type: 'approval.respond',
      requestId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      approvalId: approval.approvalId,
      decision: 'approve',
    });
    const approvalResult = await device.waitForEvent((event) => event.commandId === approvalCommandId && event.kind === 'run.result' &&
      (event.payload as { status?: string }).status === 'succeeded');
    const deletedSessionId = approvalResult.sessionId;
    if (!deletedSessionId) throw new Error('Approval session ID was not emitted');

    const replayDevice = await DeviceClient.connect(cookie);
    devices.push(replayDevice);
    await replayDevice.waitFor((message): message is Extract<RelayDeviceMessage, { type: 'relay.status' }> =>
      message.type === 'relay.status' && message.daemonOnline);
    replayDevice.send({ v: PROTOCOL_VERSION, type: 'hello', requestId: crypto.randomUUID(), afterSeq: 0 });
    await replayDevice.waitFor((message): message is Extract<DaemonMessage, { type: 'snapshot' }> => message.type === 'snapshot');
    let afterSeq = 0;
    const replayed: StreamEvent[] = [];
    for (;;) {
      const requestId = crypto.randomUUID();
      replayDevice.send({ v: PROTOCOL_VERSION, type: 'replay.request', requestId, afterSeq });
      const chunk = await replayDevice.waitFor((message): message is Extract<DaemonMessage, { type: 'replay.chunk' }> =>
        message.type === 'replay.chunk' && message.requestId === requestId);
      replayed.push(...chunk.events);
      afterSeq = chunk.nextAfterSeq;
      if (!chunk.hasMore) break;
    }
    if (!replayed.some((event) => event.commandId === commandId && event.kind === 'message.user')) {
      throw new Error('Replay did not contain the original command');
    }

    const deleteCommandId = crypto.randomUUID();
    device.send({
      v: PROTOCOL_VERSION,
      type: 'session.delete',
      requestId: crypto.randomUUID(),
      commandId: deleteCommandId,
      sessionId: deletedSessionId,
    });
    const deleted = await device.waitForEvent((event) => event.kind === 'session.deleted' && event.sessionId === deletedSessionId);
    replayDevice.send({ v: PROTOCOL_VERSION, type: 'hello', requestId: crypto.randomUUID(), afterSeq: 0 });
    const deletionSnapshot = await replayDevice.waitFor((message): message is Extract<DaemonMessage, { type: 'snapshot' }> =>
      message.type === 'snapshot' && message.snapshot.streamId === deleted.streamId);
    if (deletionSnapshot.snapshot.sessions.some((session) => session.id === deletedSessionId)) {
      throw new Error('Deleted session remained in snapshot');
    }
    const deletionReplayRequestId = crypto.randomUUID();
    replayDevice.send({ v: PROTOCOL_VERSION, type: 'replay.request', requestId: deletionReplayRequestId, afterSeq: 0 });
    const deletionReplay = await replayDevice.waitFor((message): message is Extract<DaemonMessage, { type: 'replay.chunk' }> =>
      message.type === 'replay.chunk' && message.requestId === deletionReplayRequestId);
    if (deletionReplay.events.some((event) => event.kind === 'message.user'
      && (event.payload as { text?: string }).text === 'approval please')) {
      throw new Error('Deleted prompt remained in replay');
    }

    const revoke = await fetch(`${origin}/api/devices/${me.device.id}`, {
      method: 'DELETE',
      headers: { Origin: origin, Cookie: cookie },
    });
    if (revoke.status !== 204) throw new Error(`Device revocation failed: ${revoke.status}`);
    const revokedMe = await fetch(`${origin}/api/me`, { headers: { Cookie: cookie } });
    if (revokedMe.status !== 401) throw new Error('Revoked cookie still authenticates');
    console.log('E2E passed: enroll, pair, chat, dedup, approval, replay, session delete, revoke (mock Agent only)');
  } finally {
    for (const device of devices) device.terminate();
    if (runtime) await runtime.stop();
    await stopChild(child);
    rmSync(stateDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
