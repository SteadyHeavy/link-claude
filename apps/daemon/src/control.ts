import {
  enrolledSchema,
  LIMITS,
  pairingCreateSchema,
  pairingCreatedSchema,
  parseTextFrame,
  PROTOCOL_VERSION,
  type Enrolled,
  type PairingCreated,
} from '@link-claude/protocol';
import WebSocket, { type RawData } from 'ws';
import { relayEndpoint } from './config.js';
import { createRelayProxyAgent } from './relay-proxy.js';

function controlText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

async function controlRequest<T>(options: {
  url: URL;
  token: string;
  send?: object;
  parse: (text: string) => T;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const ws = new WebSocket(options.url, {
      agent: createRelayProxyAgent(),
      headers: { Authorization: `Bearer ${options.token}` },
      rejectUnauthorized: true,
      handshakeTimeout: 15_000,
      maxPayload: LIMITS.controlFrameBytes,
    });
    const timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error('Relay control request timed out'));
    }, 20_000);
    const finish = (callback: () => void): void => {
      clearTimeout(timeout);
      ws.close();
      callback();
    };
    ws.once('open', () => {
      if (options.send) ws.send(JSON.stringify(options.send));
    });
    ws.once('message', (data) => {
      try {
        const result = options.parse(controlText(data));
        finish(() => resolve(result));
      } catch {
        finish(() => reject(new Error('Relay returned an invalid control response')));
      }
    });
    ws.once('error', () => finish(() => reject(new Error('Relay control connection failed'))));
    ws.once('close', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Relay control connection closed (${code})`));
    });
  });
}

export function enrollDaemon(relayUrl: string, enrollmentToken: string): Promise<Enrolled> {
  return controlRequest({
    url: relayEndpoint(relayUrl, '/ws/enroll'),
    token: enrollmentToken,
    parse: (text) => parseTextFrame(text, LIMITS.controlFrameBytes, enrolledSchema),
  });
}

export function createPairing(relayUrl: string, daemonId: string, daemonToken: string): Promise<PairingCreated> {
  return controlRequest({
    url: relayEndpoint(relayUrl, `/ws/daemon/${daemonId}/control`),
    token: daemonToken,
    send: { v: PROTOCOL_VERSION, type: 'pairing.create' },
    parse: (text) => {
      pairingCreateSchema.parse({ v: PROTOCOL_VERSION, type: 'pairing.create' });
      return parseTextFrame(text, LIMITS.controlFrameBytes, pairingCreatedSchema);
    },
  });
}
