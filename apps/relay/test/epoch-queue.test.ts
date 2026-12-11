import { describe, expect, it, vi } from 'vitest';
import { isCurrentEpoch, nextEpoch } from '../src/epoch.js';
import { SendQueue } from '../src/send-queue.js';
import type { SendSocket } from '../src/send-queue.js';

class FakeSocket implements SendSocket {
  readonly sent: string[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];

  send(message: string): void {
    this.sent.push(message);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
  }
}

describe('daemon epochs', () => {
  it('increments monotonically and rejects stale or mismatched frames', () => {
    const daemonId = '6f0f79dc-0e6d-4a2b-a2c4-32f20f3ac5c1';
    expect(nextEpoch(undefined)).toBe(1);
    expect(nextEpoch(41)).toBe(42);
    expect(isCurrentEpoch(daemonId, 41, daemonId, 42)).toBe(false);
    expect(isCurrentEpoch(daemonId, 42, daemonId, 42)).toBe(true);
    expect(isCurrentEpoch('26f7d6d5-162f-4c3b-b7d0-a66195e19968', 42, daemonId, 42)).toBe(false);
    expect(isCurrentEpoch(daemonId, 1, daemonId, 0)).toBe(false);
  });
});

describe('serial send queue', () => {
  it('preserves send order', async () => {
    const socket = new FakeSocket();
    const queue = new SendQueue(socket, 10, 100);
    expect(queue.enqueue('first')).toBe(true);
    expect(queue.enqueue('second')).toBe(true);
    expect(queue.enqueue('third')).toBe(true);
    await queue.settled();
    expect(socket.sent).toEqual(['first', 'second', 'third']);
  });

  it('closes a slow consumer at the event limit', async () => {
    const socket = new FakeSocket();
    const queue = new SendQueue(socket, 3, 100);
    expect(queue.enqueue('1')).toBe(true);
    expect(queue.enqueue('2')).toBe(true);
    expect(queue.enqueue('3')).toBe(true);
    expect(queue.enqueue('4')).toBe(false);
    expect(socket.closes[0]?.code).toBe(1013);
    expect(queue.enqueue('5')).toBe(false);
    await queue.settled();
    expect(socket.sent).toEqual(['1', '2', '3']);
  });

  it('enforces queued UTF-8 bytes and closes with 1013', async () => {
    const socket = new FakeSocket();
    const queue = new SendQueue(socket, 10, 5);
    expect(queue.enqueue('ab')).toBe(true);
    expect(queue.enqueue('cde')).toBe(true);
    expect(queue.enqueue('x')).toBe(false);
    expect(socket.closes[0]?.code).toBe(1013);
    await queue.settled();
  });

  it('fails closed without exposing a send exception', async () => {
    const socket = new FakeSocket();
    const send = vi.spyOn(socket, 'send').mockImplementation(() => {
      throw new Error('sensitive implementation detail');
    });
    const queue = new SendQueue(socket);
    expect(queue.enqueue('event')).toBe(true);
    await expect(queue.settled()).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    expect(socket.closes).toEqual([{ code: 1011, reason: 'Send failed' }]);
  });
});
