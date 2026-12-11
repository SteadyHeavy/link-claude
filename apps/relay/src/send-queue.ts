import { LIMITS, utf8Size } from '@link-claude/protocol';

export interface SendSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
}

/** A per-connection serial queue. It is deliberately in-memory and non-authoritative. */
export class SendQueue {
  private tail: Promise<void> = Promise.resolve();
  private pendingEvents = 0;
  private pendingBytes = 0;
  private closed = false;

  constructor(
    private readonly socket: SendSocket,
    private readonly maxEvents: number = LIMITS.relayQueuedEvents,
    private readonly maxBytes: number = LIMITS.relayQueuedBytes,
  ) {}

  enqueue(message: string): boolean {
    if (this.closed) return false;
    const bytes = utf8Size(message);
    if (
      this.pendingEvents >= this.maxEvents ||
      this.pendingBytes + bytes > this.maxBytes
    ) {
      this.closed = true;
      this.socket.close(1013, 'Slow consumer; reconnect and replay');
      return false;
    }

    this.pendingEvents += 1;
    this.pendingBytes += bytes;
    this.tail = this.tail.then(async () => {
      try {
        await this.socket.send(message);
      } catch {
        this.closed = true;
        this.socket.close(1011, 'Send failed');
      } finally {
        this.pendingEvents -= 1;
        this.pendingBytes -= bytes;
      }
    });
    return true;
  }

  settled(): Promise<void> {
    return this.tail;
  }
}

export class SocketSender {
  private readonly queues = new WeakMap<WebSocket, SendQueue>();

  send(socket: WebSocket, value: unknown): boolean {
    let queue = this.queues.get(socket);
    if (queue === undefined) {
      queue = new SendQueue(socket);
      this.queues.set(socket, queue);
    }
    return queue.enqueue(JSON.stringify(value));
  }
}
