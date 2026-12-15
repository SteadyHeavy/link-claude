import { HttpsProxyAgent } from 'https-proxy-agent';

const invalidProxyMessage = 'Invalid LINK_CLAUDE_RELAY_PROXY; expected http://[user:password@]host[:port] with no path, query or fragment';

export function createRelayProxyAgent() {
  const value = process.env.LINK_CLAUDE_RELAY_PROXY;
  if (value === undefined) return undefined;
  try {
    if (!value.trim()) throw new Error('Empty proxy');
    const url = new URL(value);
    if (url.protocol !== 'http:' || !url.hostname || url.port === '0' || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Unsupported proxy URL');
    }
    return new HttpsProxyAgent(url);
  } catch {
    throw new Error(invalidProxyMessage);
  }
}
