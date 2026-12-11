import { ProtocolError, utf8Size } from '@link-claude/protocol';

interface BodySchema<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: unknown };
}

export function securityHeaders(allowInsecureHttp = false): Headers {
  const headers = new Headers({
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  if (!allowInsecureHttp) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  return headers;
}

export function jsonResponse(
  value: unknown,
  status = 200,
  options: { allowInsecureHttp?: boolean; headers?: HeadersInit } = {},
): Response {
  const headers = securityHeaders(options.allowInsecureHttp);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  new Headers(options.headers).forEach((header, name) => headers.set(name, header));
  return new Response(JSON.stringify(value), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  allowInsecureHttp = false,
): Response {
  return jsonResponse({ error: { code, message } }, status, { allowInsecureHttp });
}

export function emptyResponse(
  status: number,
  options: { allowInsecureHttp?: boolean; headers?: HeadersInit } = {},
): Response {
  const headers = securityHeaders(options.allowInsecureHttp);
  headers.set('Cache-Control', 'no-store');
  new Headers(options.headers).forEach((header, name) => headers.set(name, header));
  return new Response(null, { status, headers });
}

export async function parseJsonBody<T>(
  request: Request,
  schema: BodySchema<T>,
  maxBytes: number,
): Promise<T> {
  const text = await request.text();
  if (utf8Size(text) > maxBytes) {
    throw new ProtocolError('frame_too_large', 'Request body is too large');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError('invalid_json', 'Request body is not valid JSON');
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ProtocolError('invalid_message', 'Request body does not match the protocol');
  }
  return result.data;
}

export function secureAssetResponse(response: Response, allowInsecureHttp: boolean): Response {
  const secured = new Response(response.body, response);
  securityHeaders(allowInsecureHttp).forEach((value, name) => secured.headers.set(name, value));
  return secured;
}

export function bearerToken(request: Request): string | undefined {
  const authorization = request.headers.get('Authorization');
  if (authorization === null) return undefined;
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  return match?.[1];
}
