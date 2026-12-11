import { LIMITS } from '@link-claude/protocol';
import { equalSecretHashes } from './tokens.js';

export interface PairingRecord {
  daemonId: string;
  secretHash: string;
  expiresAt: number;
  attempts: number;
}

export type PairingFailure = 'missing' | 'expired' | 'exhausted' | 'invalid';

export type PairingConsumption =
  | { ok: true; record?: undefined }
  | { ok: false; reason: PairingFailure; record?: PairingRecord };

export function newPairingRecord(
  daemonId: string,
  secretHash: string,
  now: number,
): PairingRecord {
  return {
    daemonId,
    secretHash,
    expiresAt: now + LIMITS.pairingTtlMs,
    attempts: 0,
  };
}

/**
 * Pure single-use state transition. A returned undefined record means delete it;
 * otherwise the caller persists the returned record. Successful use always deletes.
 */
export function consumePairing(
  record: PairingRecord | undefined,
  daemonId: string,
  presentedHash: string,
  now: number,
): PairingConsumption {
  if (record === undefined || record.daemonId !== daemonId) {
    return { ok: false, reason: 'missing' };
  }
  if (now >= record.expiresAt) {
    return { ok: false, reason: 'expired' };
  }
  if (record.attempts >= LIMITS.pairingMaxAttempts) {
    return { ok: false, reason: 'exhausted', record };
  }
  if (!equalSecretHashes(record.secretHash, presentedHash)) {
    const updated = { ...record, attempts: record.attempts + 1 };
    return {
      ok: false,
      reason: updated.attempts >= LIMITS.pairingMaxAttempts ? 'exhausted' : 'invalid',
      record: updated,
    };
  }
  return { ok: true };
}
