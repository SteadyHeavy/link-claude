import { describe, expect, it } from 'vitest';
import {
  clearDeviceCookie,
  deviceCookie,
  deviceCookieName,
  LOCAL_COOKIE_NAME,
  PRODUCTION_COOKIE_NAME,
  readCookie,
} from '../src/cookies.js';
import { isSameOrigin } from '../src/origin.js';

describe('device cookies', () => {
  it('uses a Secure host cookie in production', () => {
    const env = { ALLOW_INSECURE_HTTP: 'false' };
    expect(deviceCookieName(env)).toBe(PRODUCTION_COOKIE_NAME);
    const cookie = deviceCookie('ld1.token.value', env);
    expect(cookie).toContain('__Host-link_claude=');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=');
    expect(cookie).not.toContain('Domain=');
    expect(clearDeviceCookie(env)).toContain('Max-Age=0');
  });

  it('only downgrades the cookie under explicit local configuration', () => {
    const env = { ALLOW_INSECURE_HTTP: 'true' };
    expect(deviceCookieName(env)).toBe(LOCAL_COOKIE_NAME);
    const cookie = deviceCookie('secret', env);
    expect(cookie.startsWith('link_claude=')).toBe(true);
    expect(cookie).not.toContain('Secure');
    expect(cookie).toContain('HttpOnly');
  });

  it('rejects duplicate credentials instead of choosing one', () => {
    expect(readCookie('a=1; __Host-link_claude=first; b=2', PRODUCTION_COOKIE_NAME)).toBe('first');
    expect(readCookie('__Host-link_claude=first; __Host-link_claude=second', PRODUCTION_COOKIE_NAME)).toBeUndefined();
    expect(readCookie('__Host-link_claude=', PRODUCTION_COOKIE_NAME)).toBeUndefined();
  });
});

describe('Origin validation', () => {
  it('accepts only an exact serialized same origin', () => {
    expect(isSameOrigin('https://relay.example/ws/device', 'https://relay.example')).toBe(true);
    expect(isSameOrigin('https://relay.example/ws/device', 'https://relay.example/')).toBe(false);
    expect(isSameOrigin('https://relay.example/ws/device', 'https://relay.example/path')).toBe(false);
    expect(isSameOrigin('https://relay.example/ws/device', 'https://evil.example')).toBe(false);
    expect(isSameOrigin('https://relay.example/ws/device', 'http://relay.example')).toBe(false);
    expect(isSameOrigin('https://relay.example/ws/device', null)).toBe(false);
    expect(isSameOrigin('http://localhost:8787/ws/device', 'http://localhost:8787')).toBe(true);
  });
});
