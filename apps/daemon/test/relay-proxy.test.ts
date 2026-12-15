import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { RelayConnector } from '../src/connector.js';
import { createPairing, enrollDaemon } from '../src/control.js';
import { createRelayProxyAgent } from '../src/relay-proxy.js';
import type { DaemonConfig } from '../src/config.js';
import { waitFor } from './helpers.js';

const cleanups: Array<() => void | Promise<void>> = [];
const daemonId = crypto.randomUUID();
const daemonToken = `lc1.${daemonId}.${'a'.repeat(43)}`;
const enrollmentToken = `enrollment.${'b'.repeat(43)}`;
const invalidProxyMessage = 'Invalid LINK_CLAUDE_RELAY_PROXY; expected http://[user:password@]host[:port] with no path, query or fragment';

async function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  for (const client of server.clients) client.terminate();
  if (!server.clients.size && !server.address()) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function closeHttpServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function relayHarness() {
  const authorizations: Array<string | undefined> = [];
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  relay.on('connection', (socket, request) => {
    authorizations.push(request.headers.authorization);
    if (request.url === '/ws/enroll') {
      socket.send(JSON.stringify({ v: 1, type: 'enrolled', daemonId, token: daemonToken }));
      return;
    }
    if (request.url === `/ws/daemon/${daemonId}/control`) {
      socket.on('message', () => {
        socket.send(JSON.stringify({
          v: 1,
          type: 'pairing.created',
          setup: 'test-setup-that-is-long-enough',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }));
      });
      return;
    }
    if (request.url === `/ws/daemon/${daemonId}`) {
      socket.send(JSON.stringify({ v: 1, type: 'relay.welcome', daemonId, epoch: 1 }));
    }
  });
  await once(relay, 'listening');
  cleanups.push(() => closeWebSocketServer(relay));
  const relayAddress = relay.address() as AddressInfo;
  const relayOrigin = `127.0.0.1:${relayAddress.port}`;

  const connectTargets: Array<string | undefined> = [];
  const proxyAuthorizations: Array<string | undefined> = [];
  const tunnels = new Set<Socket>();
  const proxy = http.createServer((_request, response) => {
    response.writeHead(405);
    response.end();
  });
  proxy.on('connect', (request, client, head) => {
    connectTargets.push(request.url);
    proxyAuthorizations.push(request.headers['proxy-authorization']);
    if (request.url !== relayOrigin) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect(relayAddress.port, '127.0.0.1');
    tunnels.add(client);
    tunnels.add(upstream);
    client.once('close', () => tunnels.delete(client));
    upstream.once('close', () => tunnels.delete(upstream));
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.once('error', () => client.destroy());
    client.once('error', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanups.push(async () => {
    for (const socket of tunnels) socket.destroy();
    await closeHttpServer(proxy);
  });
  const proxyAddress = proxy.address() as AddressInfo;

  return {
    authorizations,
    connectTargets,
    proxyAuthorizations,
    proxyUrl: `http://test-user:test-password@127.0.0.1:${proxyAddress.port}`,
    relayOrigin,
    relayUrl: `ws://${relayOrigin}`,
  };
}

function daemonConfig(relayUrl: string): DaemonConfig {
  return {
    version: 1,
    relayUrl,
    daemonId,
    createdAt: new Date().toISOString(),
    workspaces: [{ id: 'default', name: 'Default', root: '/tmp' }],
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('Relay HTTP CONNECT proxy', () => {
  it('routes enrollment, pairing and the data connector through the explicit proxy', async () => {
    const harness = await relayHarness();
    vi.stubEnv('LINK_CLAUDE_ALLOW_INSECURE_RELAY', 'true');
    vi.stubEnv('LINK_CLAUDE_RELAY_PROXY', harness.proxyUrl);

    const enrolled = await enrollDaemon(harness.relayUrl, enrollmentToken);
    expect(enrolled.daemonId).toBe(daemonId);
    const pairing = await createPairing(harness.relayUrl, daemonId, daemonToken);
    expect(pairing.setup).toBe('test-setup-that-is-long-enough');

    const online: boolean[] = [];
    const connector = new RelayConnector(daemonConfig(harness.relayUrl), daemonToken, {
      onCommand: () => {},
      onConnection: (value) => online.push(value),
    });
    connector.start();
    cleanups.push(() => connector.stop());
    await waitFor(() => connector.online);
    await connector.stop();

    expect(harness.connectTargets).toEqual([harness.relayOrigin, harness.relayOrigin, harness.relayOrigin]);
    expect(harness.authorizations).toEqual([
      `Bearer ${enrollmentToken}`,
      `Bearer ${daemonToken}`,
      `Bearer ${daemonToken}`,
    ]);
    const expectedProxyAuth = `Basic ${Buffer.from('test-user:test-password').toString('base64')}`;
    expect(harness.proxyAuthorizations).toEqual([expectedProxyAuth, expectedProxyAuth, expectedProxyAuth]);
    expect(online).toContain(true);
  });

  it('keeps direct connections when unset and ignores generic proxy variables', async () => {
    const harness = await relayHarness();
    vi.stubEnv('LINK_CLAUDE_ALLOW_INSECURE_RELAY', 'true');
    vi.stubEnv('HTTP_PROXY', harness.proxyUrl);
    vi.stubEnv('HTTPS_PROXY', harness.proxyUrl);
    vi.stubEnv('ALL_PROXY', harness.proxyUrl);

    expect(createRelayProxyAgent()).toBeUndefined();
    await enrollDaemon(harness.relayUrl, enrollmentToken);
    expect(harness.connectTargets).toEqual([]);
  });

  it('rejects invalid values without leaking proxy credentials', () => {
    const invalidValues = [
      '',
      '   ',
      'not-a-url',
      'https://127.0.0.1:8080',
      'socks://127.0.0.1:8080',
      'http://127.0.0.1:0',
      'http://127.0.0.1:8080/path',
      'http://127.0.0.1:8080/?query=yes',
      'http://127.0.0.1:8080/#fragment',
      'http://secret-user:secret-password@127.0.0.1:0',
    ];
    for (const value of invalidValues) {
      vi.stubEnv('LINK_CLAUDE_RELAY_PROXY', value);
      expect(() => createRelayProxyAgent()).toThrow(invalidProxyMessage);
      try {
        createRelayProxyAgent();
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).not.toContain('secret-user');
        expect(message).not.toContain('secret-password');
      }
    }
  });
});
