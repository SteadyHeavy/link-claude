import { pairRequestSchema, PROTOCOL_VERSION } from '@link-claude/protocol';
import type { PairRequest } from '@link-claude/protocol';
import {
  clearDeviceCookie,
  deviceCookie,
  deviceCookieName,
  readCookie,
} from './cookies.js';
import { allowsInsecureHttp } from './env.js';
import type { Env } from './env.js';
import {
  bearerToken,
  emptyResponse,
  errorResponse,
  jsonResponse,
  parseJsonBody,
  secureAssetResponse,
  securityHeaders,
} from './http.js';
import { hasSameOrigin } from './origin.js';
import {
  constantTimeEqual,
  createDaemonToken,
  hashSecret,
  parseDaemonToken,
  parseDeviceToken,
  parsePairingSetup,
  randomSecret,
} from './tokens.js';

export { DaemonObject } from './daemon-object.js';

const INTERNAL_ORIGIN = 'https://relay.invalid';
const PAIR_BODY_BYTES = 8 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const insecure = allowsInsecureHttp(env);
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      // API and WebSocket namespaces always take precedence over Assets/SPA fallback.
      if (path === '/api/health') {
        return request.method === 'GET'
          ? jsonResponse({ ok: true }, 200, { allowInsecureHttp: insecure })
          : errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
      }
      if (path === '/api/devices/pair') {
        if (request.method !== 'POST') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await pair(request, env);
      }
      if (path === '/api/me') {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await forwardDevice(request, env, '/internal/me');
      }
      if (path === '/api/devices') {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await forwardDevice(request, env, '/internal/devices');
      }
      const deviceMatch = /^\/api\/devices\/([0-9a-f-]+)$/i.exec(path);
      if (deviceMatch?.[1] !== undefined) {
        if (request.method !== 'DELETE') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        if (!hasSameOrigin(request)) {
          return errorResponse(403, 'origin_forbidden', 'Origin is not allowed', insecure);
        }
        return await forwardDevice(request, env, `/internal/devices/${deviceMatch[1]}/revoke`);
      }
      if (path === '/api/logout') {
        if (request.method !== 'POST') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        if (!hasSameOrigin(request)) {
          return errorResponse(403, 'origin_forbidden', 'Origin is not allowed', insecure);
        }
        return emptyResponse(204, {
          allowInsecureHttp: insecure,
          headers: { 'Set-Cookie': clearDeviceCookie(env) },
        });
      }
      if (path === '/api' || path.startsWith('/api/')) {
        return errorResponse(404, 'not_found', 'Not found', insecure);
      }

      if (path === '/ws/enroll') {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await enroll(request, env);
      }
      const controlMatch = /^\/ws\/daemon\/([0-9a-f-]+)\/control$/i.exec(path);
      if (controlMatch?.[1] !== undefined) {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await forwardDaemon(request, env, controlMatch[1], true);
      }
      const daemonMatch = /^\/ws\/daemon\/([0-9a-f-]+)$/i.exec(path);
      if (daemonMatch?.[1] !== undefined) {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await forwardDaemon(request, env, daemonMatch[1], false);
      }
      if (path === '/ws/device') {
        if (request.method !== 'GET') {
          return errorResponse(405, 'method_not_allowed', 'Method not allowed', insecure);
        }
        return await connectDevice(request, env);
      }
      if (path === '/ws' || path.startsWith('/ws/') || path === '/internal' || path.startsWith('/internal/')) {
        return errorResponse(404, 'not_found', 'Not found', insecure);
      }

      return secureAssetResponse(await env.ASSETS.fetch(request), insecure);
    } catch {
      return errorResponse(500, 'internal_error', 'Internal error', insecure);
    }
  },
};

async function enroll(request: Request, env: Env): Promise<Response> {
  const insecure = allowsInsecureHttp(env);
  const presented = bearerToken(request);
  if (
    presented === undefined ||
    !await constantTimeEqual(presented, env.LINK_CLAUDE_ENROLL_TOKEN)
  ) {
    return errorResponse(401, 'unauthorized', 'Unauthorized', insecure);
  }
  if (!isWebSocketRequest(request)) {
    return errorResponse(426, 'upgrade_required', 'WebSocket upgrade required', insecure);
  }

  const daemonId = crypto.randomUUID();
  const secret = randomSecret();
  const token = createDaemonToken(daemonId, secret);
  const tokenHash = await hashSecret('daemon', daemonId, secret);
  const stub = daemonObject(env, daemonId);
  const stored = await stub.fetch(`${INTERNAL_ORIGIN}/internal/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ daemonId, tokenHash }),
  });
  if (!stored.ok) return errorResponse(500, 'enrollment_failed', 'Enrollment failed', insecure);

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  server.send(JSON.stringify({
    v: PROTOCOL_VERSION,
    type: 'enrolled',
    daemonId,
    token,
  }));
  server.close(1000, 'Enrolled');
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: securityHeaders(insecure),
  });
}

async function forwardDaemon(
  request: Request,
  env: Env,
  daemonId: string,
  control: boolean,
): Promise<Response> {
  const insecure = allowsInsecureHttp(env);
  const token = bearerToken(request);
  const parsed = token === undefined ? undefined : parseDaemonToken(token);
  if (parsed === undefined || parsed.daemonId !== daemonId) {
    return errorResponse(401, 'unauthorized', 'Unauthorized', insecure);
  }
  if (!isWebSocketRequest(request)) {
    return errorResponse(426, 'upgrade_required', 'WebSocket upgrade required', insecure);
  }
  const path = control ? `/internal/ws/control/${daemonId}` : `/internal/ws/daemon/${daemonId}`;
  const response = await daemonObject(env, daemonId).fetch(new Request(`${INTERNAL_ORIGIN}${path}`, request));
  return secureDoResponse(response, insecure);
}

async function connectDevice(request: Request, env: Env): Promise<Response> {
  const insecure = allowsInsecureHttp(env);
  if (!hasSameOrigin(request)) {
    return errorResponse(403, 'origin_forbidden', 'Origin is not allowed', insecure);
  }
  if (!isWebSocketRequest(request)) {
    return errorResponse(426, 'upgrade_required', 'WebSocket upgrade required', insecure);
  }
  const parsed = requestDeviceToken(request, env);
  if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized', insecure);
  const response = await daemonObject(env, parsed.daemonId).fetch(
    new Request(`${INTERNAL_ORIGIN}/internal/ws/device`, request),
  );
  return secureDoResponse(response, insecure);
}

async function pair(request: Request, env: Env): Promise<Response> {
  const insecure = allowsInsecureHttp(env);
  if (!hasSameOrigin(request)) {
    return errorResponse(403, 'origin_forbidden', 'Origin is not allowed', insecure);
  }
  let body: PairRequest;
  try {
    body = await parseJsonBody(request, pairRequestSchema, PAIR_BODY_BYTES);
  } catch {
    return errorResponse(400, 'invalid_request', 'Invalid pairing request', insecure);
  }
  const setup = parsePairingSetup(body.setup);
  if (setup === undefined) {
    return errorResponse(400, 'pairing_failed', 'Pairing failed', insecure);
  }
  const secretHash = await hashSecret('pairing', setup.daemonId, setup.secret);
  const response = await daemonObject(env, setup.daemonId).fetch(`${INTERNAL_ORIGIN}/internal/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ daemonId: setup.daemonId, secretHash, label: body.label }),
  });
  if (!response.ok) return secureDoResponse(response, insecure);

  const result: unknown = await response.json();
  if (!isInternalPairResult(result)) {
    return errorResponse(500, 'internal_error', 'Internal error', insecure);
  }
  // Deliberately copy only public fields; the internal raw token is cookie-only.
  return jsonResponse({
    daemonId: result.daemonId,
    device: result.device,
    daemonOnline: result.daemonOnline,
  }, 200, {
    allowInsecureHttp: insecure,
    headers: { 'Set-Cookie': deviceCookie(result.token, env) },
  });
}

async function forwardDevice(request: Request, env: Env, path: string): Promise<Response> {
  const insecure = allowsInsecureHttp(env);
  const parsed = requestDeviceToken(request, env);
  if (parsed === undefined) return errorResponse(401, 'unauthorized', 'Unauthorized', insecure);
  const response = await daemonObject(env, parsed.daemonId).fetch(
    new Request(`${INTERNAL_ORIGIN}${path}`, request),
  );
  return secureDoResponse(response, insecure);
}

function requestDeviceToken(request: Request, env: Env): ReturnType<typeof parseDeviceToken> {
  const cookie = readCookie(request.headers.get('Cookie'), deviceCookieName(env));
  return cookie === undefined ? undefined : parseDeviceToken(cookie);
}

function daemonObject(env: Env, daemonId: string): DurableObjectStub {
  return env.DAEMON_OBJECT.get(env.DAEMON_OBJECT.idFromName(daemonId));
}

function secureDoResponse(response: Response, insecure: boolean): Response {
  if (response.status === 101) {
    if (response.webSocket === null) throw new TypeError('Missing WebSocket');
    return new Response(null, {
      status: 101,
      webSocket: response.webSocket,
      headers: securityHeaders(insecure),
    });
  }
  return secureAssetResponse(response, insecure);
}

function isWebSocketRequest(request: Request): boolean {
  return request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
}

interface InternalPairResult {
  daemonId: string;
  token: string;
  daemonOnline: boolean;
  device: {
    id: string;
    label: string;
    createdAt: string;
    lastSeenAt: string;
  };
}

function isInternalPairResult(value: unknown): value is InternalPairResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const device = candidate.device;
  if (typeof device !== 'object' || device === null) return false;
  const publicDevice = device as Record<string, unknown>;
  const parsed = typeof candidate.token === 'string' ? parseDeviceToken(candidate.token) : undefined;
  return parsed !== undefined && parsed.daemonId === candidate.daemonId &&
    parsed.deviceId === publicDevice.id && typeof candidate.daemonOnline === 'boolean' &&
    typeof publicDevice.label === 'string' &&
    typeof publicDevice.createdAt === 'string' && typeof publicDevice.lastSeenAt === 'string';
}
