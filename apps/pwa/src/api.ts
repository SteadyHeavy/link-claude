export interface Device {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface PairingIdentity {
  daemonId: string;
  device: Device;
  daemonOnline: boolean;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function isDevice(value: unknown): value is Device {
  if (typeof value !== 'object' || value === null) return false;
  const device = value as Record<string, unknown>;
  return typeof device.id === 'string'
    && typeof device.label === 'string'
    && typeof device.createdAt === 'string'
    && typeof device.lastSeenAt === 'string';
}

function parseIdentity(value: unknown): PairingIdentity {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid server response');
  const identity = value as Record<string, unknown>;
  if (typeof identity.daemonId !== 'string'
    || typeof identity.daemonOnline !== 'boolean'
    || !isDevice(identity.device)) {
    throw new Error('Invalid server response');
  }
  return {
    daemonId: identity.daemonId,
    device: identity.device,
    daemonOnline: identity.daemonOnline,
  };
}

async function responseError(response: Response): Promise<ApiError> {
  let message = `Request failed (${response.status})`;
  try {
    const body = await response.json() as unknown;
    if (typeof body === 'object' && body !== null) {
      const candidate = (body as Record<string, unknown>).message;
      if (typeof candidate === 'string') message = candidate;
    }
  } catch {
    // Keep the status-based message when the server did not return JSON.
  }
  return new ApiError(response.status, message);
}

export async function pairDevice(setup: string, label: string): Promise<PairingIdentity> {
  const response = await fetch('/api/devices/pair', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ setup, label }),
  });
  if (!response.ok) throw await responseError(response);
  return parseIdentity(await response.json());
}

export async function getIdentity(): Promise<PairingIdentity> {
  const response = await fetch('/api/me', { credentials: 'same-origin' });
  if (!response.ok) throw await responseError(response);
  return parseIdentity(await response.json());
}

export async function listDevices(): Promise<Device[]> {
  const response = await fetch('/api/devices', { credentials: 'same-origin' });
  if (!response.ok) throw await responseError(response);
  const body = await response.json() as unknown;
  if (typeof body !== 'object' || body === null) throw new Error('Invalid server response');
  const devices = (body as Record<string, unknown>).devices;
  if (!Array.isArray(devices) || !devices.every(isDevice)) throw new Error('Invalid server response');
  return [...devices];
}

export async function revokeDevice(deviceId: string): Promise<void> {
  const response = await fetch(`/api/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  if (response.status !== 204) throw await responseError(response);
}

export async function logoutDevice(): Promise<void> {
  const response = await fetch('/api/logout', {
    method: 'POST',
    credentials: 'same-origin',
  });
  if (!response.ok) throw await responseError(response);
}
