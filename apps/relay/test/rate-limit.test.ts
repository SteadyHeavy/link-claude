import { LIMITS } from '@link-claude/protocol';
import { describe, expect, it } from 'vitest';
import { consumeRateToken, initialRateState } from '../src/rate-limit.js';

describe('device token bucket', () => {
  it('allows the configured burst and rejects sustained frames above 20 fps', () => {
    let state = initialRateState(1_000);
    for (let frame = 0; frame < LIMITS.deviceBurst; frame += 1) {
      const result = consumeRateToken(state, 1_000);
      expect(result.allowed).toBe(true);
      state = result.state;
    }
    expect(consumeRateToken(state, 1_000).allowed).toBe(false);
  });

  it('refills gradually without exceeding burst capacity', () => {
    let state = initialRateState(0);
    state = { ...state, tokens: 0 };
    expect(consumeRateToken(state, 49).allowed).toBe(false);
    const one = consumeRateToken(state, 50);
    expect(one.allowed).toBe(true);
    expect(one.state.tokens).toBe(0);
    const full = consumeRateToken({ tokens: LIMITS.deviceBurst - 1, updatedAt: 0 }, 10_000);
    expect(full.state.tokens).toBeLessThanOrEqual(LIMITS.deviceBurst - 1);
  });
});
