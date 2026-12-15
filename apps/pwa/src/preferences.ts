import { permissionModeSchema, type PermissionMode } from '@link-claude/protocol';

const STORAGE_KEY = 'link-claude:pwa-preferences:v1';

export interface Preferences {
  daemonId: string | null;
  workspaceId: string | null;
  sessionId: string | null;
  permissionMode: PermissionMode;
}

export const emptyPreferences: Preferences = {
  daemonId: null,
  workspaceId: null,
  sessionId: null,
  permissionMode: 'auto',
};

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function loadPreferences(): Preferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyPreferences;
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return emptyPreferences;
    const record = value as Record<string, unknown>;
    const permissionMode = permissionModeSchema.safeParse(record.permissionMode);
    return {
      daemonId: optionalString(record.daemonId),
      workspaceId: optionalString(record.workspaceId),
      sessionId: optionalString(record.sessionId),
      permissionMode: permissionMode.success ? permissionMode.data : 'auto',
    };
  } catch {
    return emptyPreferences;
  }
}

export function savePreferences(preferences: Preferences): void {
  try {
    // Only identity and selection conveniences are persisted. Chat, stream IDs,
    // seq cursors and unacknowledged commands deliberately never enter storage.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      daemonId: preferences.daemonId,
      workspaceId: preferences.workspaceId,
      sessionId: preferences.sessionId,
      permissionMode: preferences.permissionMode,
    }));
  } catch {
    // Storage can be unavailable in private browsing; in-memory state still works.
  }
}
