import {
  daemonMessageSchema,
  LIMITS,
  relayDeviceMessageSchema,
  utf8Size,
  type DaemonMessage,
  type RelayDeviceMessage,
} from '@link-claude/protocol';

export type IncomingSocketMessage = DaemonMessage | RelayDeviceMessage;

export function parseSocketMessage(text: string): IncomingSocketMessage {
  if (utf8Size(text) > LIMITS.daemonFrameBytes) throw new Error('Frame is too large');
  const value = JSON.parse(text) as unknown;
  const daemon = daemonMessageSchema.safeParse(value);
  if (daemon.success) return daemon.data;
  const relay = relayDeviceMessageSchema.safeParse(value);
  if (relay.success) return relay.data;
  throw new Error('Invalid protocol message');
}

export async function socketDataText(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof Blob) return data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  throw new Error('Unsupported WebSocket frame');
}

export function deviceSocketUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/ws/device`;
}
