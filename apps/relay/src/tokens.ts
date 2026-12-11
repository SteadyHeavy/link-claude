export const SECRET_BYTES = 32;

export type TokenPurpose = 'daemon' | 'pairing' | 'device';

interface ParsedToken<P extends TokenPurpose> {
  purpose: P;
  daemonId: string;
  secret: string;
}

export interface ParsedDaemonToken extends ParsedToken<'daemon'> {}

export interface ParsedPairingToken extends ParsedToken<'pairing'> {}

export interface ParsedDeviceToken extends ParsedToken<'device'> {
  deviceId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64URL_SECRET = /^[A-Za-z0-9_-]{43,}$/;

export function randomSecret(bytes = SECRET_BYTES): string {
  if (!Number.isSafeInteger(bytes) || bytes < SECRET_BYTES) {
    throw new RangeError('Secrets must contain at least 32 random bytes');
  }
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  let binary = '';
  for (const byte of buffer) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function createDaemonToken(daemonId: string, secret = randomSecret()): string {
  assertUuid(daemonId);
  return `lc1.${daemonId}.${secret}`;
}

export function createPairingSetup(daemonId: string, secret = randomSecret()): string {
  assertUuid(daemonId);
  return `lp1.${daemonId}.${secret}`;
}

export function createDeviceToken(
  daemonId: string,
  deviceId: string,
  secret = randomSecret(),
): string {
  assertUuid(daemonId);
  assertUuid(deviceId);
  return `ld1.${daemonId}.${deviceId}.${secret}`;
}

export function parseDaemonToken(token: string): ParsedDaemonToken | undefined {
  const parsed = parseToken(token, 'lc1.', 'daemon', 3);
  return parsed?.purpose === 'daemon' ? parsed : undefined;
}

export function parsePairingSetup(setup: string): ParsedPairingToken | undefined {
  const parsed = parseToken(setup, 'lp1.', 'pairing', 3);
  return parsed?.purpose === 'pairing' ? parsed : undefined;
}

export function parseDeviceToken(token: string): ParsedDeviceToken | undefined {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'ld1') return undefined;
  const [, daemonId, deviceId, secret] = parts;
  if (
    daemonId === undefined || deviceId === undefined || secret === undefined ||
    !UUID.test(daemonId) || !UUID.test(deviceId) || !BASE64URL_SECRET.test(secret)
  ) {
    return undefined;
  }
  return { purpose: 'device', daemonId, deviceId, secret };
}

function parseToken<P extends TokenPurpose>(
  token: string,
  prefix: string,
  purpose: P,
  expectedParts: number,
): ParsedToken<P> | undefined {
  const parts = token.split('.');
  if (parts.length !== expectedParts || !token.startsWith(prefix)) return undefined;
  const [, daemonId, secret] = parts;
  if (
    daemonId === undefined || secret === undefined ||
    !UUID.test(daemonId) || !BASE64URL_SECRET.test(secret)
  ) {
    return undefined;
  }
  return { purpose, daemonId, secret };
}

export async function hashSecret(
  purpose: TokenPurpose,
  daemonId: string,
  secret: string,
  deviceId?: string,
): Promise<string> {
  assertUuid(daemonId);
  if (purpose === 'device') {
    if (deviceId === undefined) throw new TypeError('A device token hash requires deviceId');
    assertUuid(deviceId);
  } else if (deviceId !== undefined) {
    throw new TypeError('deviceId is only valid for device token hashes');
  }

  // Length-prefixed domain separation prevents ambiguous concatenation.
  const fields = [purpose, daemonId, deviceId ?? '', secret];
  const material = fields.map((field) => `${field.length}:${field}`).join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function equalSecretHashes(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(left) || !/^[0-9a-f]{64}$/i.test(right)) return false;
  let difference = 0;
  for (let index = 0; index < 64; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right)),
  ]);
  const a = new Uint8Array(leftDigest);
  const b = new Uint8Array(rightDigest);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function assertUuid(value: string): void {
  if (!UUID.test(value)) throw new TypeError('Expected a UUID');
}
