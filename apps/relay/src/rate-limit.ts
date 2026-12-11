import { LIMITS } from '@link-claude/protocol';

export interface RateState {
  tokens: number;
  updatedAt: number;
}

export function initialRateState(now: number): RateState {
  return { tokens: LIMITS.deviceBurst, updatedAt: now };
}

export function consumeRateToken(
  previous: RateState,
  now: number,
  framesPerSecond = LIMITS.deviceFramesPerSecond,
  burst = LIMITS.deviceBurst,
): { state: RateState; allowed: boolean } {
  const elapsed = Math.max(0, now - previous.updatedAt);
  const tokens = Math.min(burst, previous.tokens + elapsed * framesPerSecond / 1000);
  const state = { tokens, updatedAt: now };
  if (tokens < 1) return { state, allowed: false };
  return { state: { ...state, tokens: tokens - 1 }, allowed: true };
}
