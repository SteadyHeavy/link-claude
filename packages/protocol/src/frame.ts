import type { z } from 'zod';

export class ProtocolError extends Error {
  constructor(
    public readonly code: 'frame_too_large' | 'invalid_json' | 'invalid_message',
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export function utf8Size(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function parseTextFrame<S extends z.ZodType>(
  text: string,
  maxBytes: number,
  schema: S,
): z.infer<S> {
  if (utf8Size(text) > maxBytes) {
    throw new ProtocolError('frame_too_large', `Frame exceeds ${maxBytes} bytes`);
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError('invalid_json', 'Frame is not valid JSON');
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ProtocolError('invalid_message', 'Frame does not match the protocol');
  }
  return result.data as z.infer<S>;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== undefined) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError('Value is not JSON serializable');
}
