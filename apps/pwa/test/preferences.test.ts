import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyPreferences, loadPreferences, savePreferences } from '../src/preferences';

const values = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
});

afterEach(() => values.clear());

describe('PWA preferences', () => {
  it('defaults missing and invalid permission modes to auto', () => {
    expect(loadPreferences()).toEqual(emptyPreferences);
    values.set('link-claude:pwa-preferences:v1', JSON.stringify({ permissionMode: 'invalid' }));
    expect(loadPreferences().permissionMode).toBe('auto');
  });

  it('round-trips the selected permission mode', () => {
    savePreferences({ ...emptyPreferences, permissionMode: 'plan' });
    expect(loadPreferences().permissionMode).toBe('plan');
  });
});
