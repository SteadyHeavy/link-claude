export function isSameOrigin(requestUrl: string, origin: string | null): boolean {
  if (origin === null) return false;
  try {
    const supplied = new URL(origin);
    // Reject paths, credentials, trailing slashes, and comma-separated origins.
    if (origin !== supplied.origin) return false;
    return supplied.origin === new URL(requestUrl).origin;
  } catch {
    return false;
  }
}

export function hasSameOrigin(request: Request): boolean {
  return isSameOrigin(request.url, request.headers.get('Origin'));
}
