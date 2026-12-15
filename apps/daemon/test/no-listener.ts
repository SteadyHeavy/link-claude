import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePrivateDirectory, saveInitialConfig, type DaemonConfig } from '../src/config.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const stateDir = mkdtempSync(join(tmpdir(), 'link-claude-no-listener-'));
const daemonId = crypto.randomUUID();
const token = `lc1.${daemonId}.${'a'.repeat(43)}`;
const config: DaemonConfig = {
  version: 1,
  relayUrl: 'ws://127.0.0.1:65534',
  daemonId,
  createdAt: new Date().toISOString(),
  workspaces: [{ id: 'default', name: 'Default', root }],
};
saveInitialConfig(stateDir, config, token);
const child = spawn(process.execPath, [
  join(root, 'apps', 'daemon', 'dist', 'cli.js'),
  'run',
  '--mock-agent',
  '--state-dir',
  stateDir,
], {
  env: {
    ...process.env,
    LINK_CLAUDE_ALLOW_INSECURE_RELAY: 'true',
    LINK_CLAUDE_ALLOW_MOCK_AGENT: 'true',
    LINK_CLAUDE_RELAY_PROXY: undefined,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (data: Buffer) => { output += data.toString(); });
child.stderr.on('data', (data: Buffer) => { output += data.toString(); });
const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

async function main(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!output.includes('Daemon started')) {
    if (child.exitCode !== null) throw new Error(`Daemon exited early:\n${output}`);
    if (Date.now() > deadline) throw new Error(`Daemon startup timed out:\n${output}`);
    await sleep(50);
  }
  await sleep(500);
  const pid = child.pid;
  if (!pid) throw new Error('Missing daemon PID');
  for (const args of [['-ltnp'], ['-lxnp'], ['-lunp']]) {
    const lines = execFileSync('ss', args, { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes(`pid=${pid},`));
    if (lines.length > 0) throw new Error(`Daemon has a listener:\n${lines.join('\n')}`);
  }
  const directories = [stateDir, join(stateDir, 'claude-config')];
  const files = ['config.json', 'daemon-token', 'daemon.sqlite3', 'daemon.log'];
  for (const path of directories) {
    if (mode(path) !== 0o700) throw new Error(`Directory is not 0700: ${path}`);
  }
  for (const name of files) {
    const path = join(stateDir, name);
    if (mode(path) !== 0o600) throw new Error(`File is not 0600: ${path}`);
  }
  for (const name of ['daemon.sqlite3-wal', 'daemon.sqlite3-shm']) {
    const path = join(stateDir, name);
    if (existsSync(path) && mode(path) !== 0o600) throw new Error(`SQLite sidecar is not 0600: ${path}`);
  }
  if (output.includes(token)) throw new Error('Daemon token appeared in logs');
  console.log('No-listener and permission checks passed (mock Agent, no Relay listener)');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
}).finally(async () => {
  if (child.exitCode === null) child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(stateDir, { recursive: true, force: true });
});
