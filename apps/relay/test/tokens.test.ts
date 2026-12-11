import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  createDaemonToken,
  createDeviceToken,
  createPairingSetup,
  equalSecretHashes,
  hashSecret,
  parseDaemonToken,
  parseDeviceToken,
  parsePairingSetup,
  randomSecret,
} from '../src/tokens.js';

const daemonId = '6f0f79dc-0e6d-4a2b-a2c4-32f20f3ac5c1';
const deviceId = '26f7d6d5-162f-4c3b-b7d0-a66195e19968';

describe('tokens and hashes', () => {
  it('generates at least 256 bits of base64url secret material', () => {
    const secret = randomSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secret).not.toContain('=');
    expect(randomSecret()).not.toBe(secret);
  });

  it('round-trips all token formats and rejects malformed identities', () => {
    const daemon = createDaemonToken(daemonId);
    const pairing = createPairingSetup(daemonId);
    const device = createDeviceToken(daemonId, deviceId);
    expect(parseDaemonToken(daemon)).toMatchObject({ purpose: 'daemon', daemonId });
    expect(parsePairingSetup(pairing)).toMatchObject({ purpose: 'pairing', daemonId });
    expect(parseDeviceToken(device)).toMatchObject({ purpose: 'device', daemonId, deviceId });
    expect(parseDaemonToken(pairing)).toBeUndefined();
    expect(parseDeviceToken(daemon)).toBeUndefined();
    expect(parseDaemonToken(`lc1.not-a-uuid.${randomSecret()}`)).toBeUndefined();
    expect(parseDeviceToken(`ld1.${daemonId}.${deviceId}.short`)).toBeUndefined();
  });

  it('domain-separates SHA-256 hashes by purpose, daemon and device', async () => {
    const secret = randomSecret();
    const daemonHash = await hashSecret('daemon', daemonId, secret);
    expect(daemonHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashSecret('daemon', daemonId, secret)).toBe(daemonHash);
    expect(await hashSecret('pairing', daemonId, secret)).not.toBe(daemonHash);
    expect(await hashSecret('device', daemonId, secret, deviceId)).not.toBe(daemonHash);
    expect(daemonHash).not.toContain(secret);
    expect(equalSecretHashes(daemonHash, await hashSecret('daemon', daemonId, secret))).toBe(true);
    expect(equalSecretHashes(daemonHash, '0'.repeat(64))).toBe(false);
  });

  it('uses fixed-size digests for enrollment token comparison', async () => {
    expect(await constantTimeEqual('correct', 'correct')).toBe(true);
    expect(await constantTimeEqual('correct', 'incorrect')).toBe(false);
    expect(await constantTimeEqual('short', 'a much longer value')).toBe(false);
  });
});
