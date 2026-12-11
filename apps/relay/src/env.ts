export interface Env {
  DAEMON_OBJECT: DurableObjectNamespace;
  ASSETS: Fetcher;
  LINK_CLAUDE_ENROLL_TOKEN: string;
  ALLOW_INSECURE_HTTP?: string;
}

export function allowsInsecureHttp(env: Pick<Env, 'ALLOW_INSECURE_HTTP'>): boolean {
  return env.ALLOW_INSECURE_HTTP === 'true';
}
