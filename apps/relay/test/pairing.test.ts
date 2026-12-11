import { LIMITS } from '@link-claude/protocol';
import { describe, expect, it } from 'vitest';
import { consumePairing, newPairingRecord } from '../src/pairing.js';

const daemonId = '6f0f79dc-0e6d-4a2b-a2c4-32f20f3ac5c1';
const correctHash = 'a'.repeat(64);
const wrongHash = 'b'.repeat(64);
const now = 1_800_000_000_000;

describe('pairing state transitions', () => {
  it('expires lazily at the TTL boundary', () => {
    const record = newPairingRecord(daemonId, correctHash, now);
    expect(record.expiresAt - now).toBe(LIMITS.pairingTtlMs);
    expect(consumePairing(record, daemonId, correctHash, record.expiresAt - 1).ok).toBe(true);
    const expired = consumePairing(record, daemonId, correctHash, record.expiresAt);
    expect(expired).toMatchObject({ ok: false, reason: 'expired' });
    expect(expired.record).toBeUndefined();
  });

  it('consumes a successful setup exactly once', () => {
    const record = newPairingRecord(daemonId, correctHash, now);
    const first = consumePairing(record, daemonId, correctHash, now + 1);
    expect(first.ok).toBe(true);
    expect(first.record).toBeUndefined();
    expect(consumePairing(first.record, daemonId, correctHash, now + 2)).toMatchObject({
      ok: false,
      reason: 'missing',
    });
  });

  it('counts failed attempts and permanently exhausts the setup', () => {
    let record = newPairingRecord(daemonId, correctHash, now);
    for (let attempt = 1; attempt <= LIMITS.pairingMaxAttempts; attempt += 1) {
      const result = consumePairing(record, daemonId, wrongHash, now + attempt);
      expect(result.ok).toBe(false);
      expect(result.record?.attempts).toBe(attempt);
      record = result.record as typeof record;
    }
    const exhausted = consumePairing(record, daemonId, correctHash, now + 100);
    expect(exhausted).toMatchObject({ ok: false, reason: 'exhausted' });
    expect(exhausted.record?.attempts).toBe(LIMITS.pairingMaxAttempts);
  });

  it('does not consume a record belonging to another daemon', () => {
    const record = newPairingRecord(daemonId, correctHash, now);
    expect(consumePairing(record, '26f7d6d5-162f-4c3b-b7d0-a66195e19968', correctHash, now)).toMatchObject({
      ok: false,
      reason: 'missing',
    });
  });
});
