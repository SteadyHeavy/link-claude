import { allowsInsecureHttp } from './env.js';
import type { Env } from './env.js';

export const PRODUCTION_COOKIE_NAME = '__Host-link_claude';
export const LOCAL_COOKIE_NAME = 'link_claude';
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export function deviceCookieName(env: Pick<Env, 'ALLOW_INSECURE_HTTP'>): string {
  return allowsInsecureHttp(env) ? LOCAL_COOKIE_NAME : PRODUCTION_COOKIE_NAME;
}

export function readCookie(
  cookieHeader: string | null,
  name: string,
): string | undefined {
  if (cookieHeader === null) return undefined;
  let value: string | undefined;
  for (const item of cookieHeader.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0) continue;
    const key = item.slice(0, separator).trim();
    if (key !== name) continue;
    // Ambiguous duplicate credentials are rejected rather than selected.
    if (value !== undefined) return undefined;
    value = item.slice(separator + 1).trim();
  }
  return value === '' ? undefined : value;
}

export function deviceCookie(
  token: string,
  env: Pick<Env, 'ALLOW_INSECURE_HTTP'>,
): string {
  const secure = allowsInsecureHttp(env) ? '' : '; Secure';
  return `${deviceCookieName(env)}=${token}; Path=/; Max-Age=${DEVICE_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict${secure}`;
}

export function clearDeviceCookie(env: Pick<Env, 'ALLOW_INSECURE_HTTP'>): string {
  const secure = allowsInsecureHttp(env) ? '' : '; Secure';
  return `${deviceCookieName(env)}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict${secure}`;
}
