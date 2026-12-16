import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Workspace } from '@link-claude/protocol';

const configSchema = z.object({
  version: z.literal(1),
  relayUrl: z.string(),
  daemonId: z.string().uuid(),
  createdAt: z.string().datetime(),
  model: z.string().min(1).max(200).optional(),
  approvalTtlMs: z.number().int().min(1000).max(60 * 60 * 1000).optional(),
  workspaces: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    name: z.string().min(1).max(100),
    root: z.string().min(1).max(4096),
  }).strict()).min(1).max(100),
}).strict();

export type DaemonConfig = z.infer<typeof configSchema>;

export function stateDirectory(): string {
  return resolve(process.env.LINK_CLAUDE_STATE_DIR ?? join(homedir(), '.local', 'state', 'link-claude'));
}

export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateFile(path: string, contents: string, exclusive = false): void {
  writeFileSync(path, contents, { mode: 0o600, flag: exclusive ? 'wx' : 'w' });
  chmodSync(path, 0o600);
}

export function validateRelayUrl(value: string, allowInsecure = false): URL {
  const url = new URL(value);
  const secure = url.protocol === 'wss:';
  const localDevelopment = allowInsecure && url.protocol === 'ws:';
  if (!secure && !localDevelopment) throw new Error('Relay URL must use wss://');
  if (secure && url.port && url.port !== '443') throw new Error('Relay WSS port must be 443');
  if (!url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Relay URL must not contain credentials, query or fragment');
  }
  return url;
}

export function relayEndpoint(relayUrl: string, pathname: string): URL {
  const url = validateRelayUrl(relayUrl, process.env.LINK_CLAUDE_ALLOW_INSECURE_RELAY === 'true');
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url;
}

export function loadConfig(stateDir = stateDirectory()): { config: DaemonConfig; token: string } {
  const config = configSchema.parse(JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8')));
  validateRelayUrl(config.relayUrl, process.env.LINK_CLAUDE_ALLOW_INSECURE_RELAY === 'true');
  const token = readFileSync(join(stateDir, 'daemon-token'), 'utf8').trim();
  if (!token.startsWith('lc1.') || token.length < 40) throw new Error('Invalid daemon token file');
  return { config, token };
}

export function saveInitialConfig(stateDir: string, config: DaemonConfig, token: string): void {
  ensurePrivateDirectory(stateDir);
  ensurePrivateDirectory(join(stateDir, 'claude-config'));
  writePrivateFile(join(stateDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, true);
  writePrivateFile(join(stateDir, 'daemon-token'), `${token}\n`, true);
}

function canonicalWorkspaceRoot(inputPath: string): string {
  if (!isAbsolute(inputPath)) throw new Error('Workspace path must be absolute');
  const root = realpathSync(resolve(inputPath));
  if (!statSync(root).isDirectory()) throw new Error(`Workspace is not a directory: ${root}`);
  if (root.length > 4096) throw new Error('Workspace path is too long');
  return root;
}

export interface RuntimeWorkspaceOptions {
  homeDirectory?: string;
  warn?: (message: string) => void;
}

export function resolveRuntimeWorkspaces(
  configured: readonly Workspace[],
  options: RuntimeWorkspaceOptions = {},
): Workspace[] {
  const warn = options.warn ?? ((): void => {});
  const workspaces: Workspace[] = [];
  const ids = new Map<string, string>();
  const roots = new Set<string>();

  for (const workspace of configured) {
    const root = canonicalWorkspaceRoot(workspace.root);
    const previousRoot = ids.get(workspace.id);
    if (previousRoot && previousRoot !== root) throw new Error(`Duplicate workspace ID: ${workspace.id}`);
    ids.set(workspace.id, root);
    if (roots.has(root)) continue;
    roots.add(root);
    workspaces.push({ ...workspace, root });
  }

  let home: string;
  let entries: string[];
  try {
    home = canonicalWorkspaceRoot(options.homeDirectory ?? homedir());
    entries = readdirSync(home).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  } catch (error) {
    warn(`Home workspace discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    return workspaces;
  }

  if (!roots.has(home)) {
    const baseId = `home-${createHash('sha256').update(home).digest('hex').slice(0, 24)}`;
    let id = baseId;
    for (let suffix = 2; ids.has(id); suffix += 1) id = `${baseId}-${suffix}`;
    ids.set(id, home);
    roots.add(home);
    workspaces.push({ id, name: 'home', root: home });
  }

  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const candidate = join(home, name);
    let root: string;
    try {
      const stat = lstatSync(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      root = canonicalWorkspaceRoot(candidate);
    } catch (error) {
      warn(`Skipping home workspace ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (roots.has(root)) continue;
    if (workspaces.length >= 100) {
      warn('Home workspace discovery stopped at the 100-workspace limit');
      break;
    }

    const baseId = `home-${createHash('sha256').update(root).digest('hex').slice(0, 24)}`;
    let id = baseId;
    for (let suffix = 2; ids.has(id); suffix += 1) id = `${baseId}-${suffix}`;
    const displayName = Array.from(name).slice(0, 100).join('');
    ids.set(id, root);
    roots.add(root);
    workspaces.push({ id, name: displayName, root });
  }

  return workspaces;
}

export function appendNewWorkspaces(current: Workspace[], latest: readonly Workspace[]): void {
  const known = new Set(current.map((workspace) => workspace.id));
  for (const workspace of latest) {
    if (current.length >= 100) break;
    if (known.has(workspace.id)) continue;
    known.add(workspace.id);
    current.push(workspace);
  }
}

export function resolveWorkspaces(values: string[]): Workspace[] {
  const inputs = values.length > 0 ? values : [`default=${process.cwd()}`];
  const seen = new Set<string>();
  return inputs.map((value) => {
    const separator = value.indexOf('=');
    if (separator < 1) throw new Error('Workspace must be ID=absolute-path');
    const id = value.slice(0, separator);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error(`Invalid or duplicate workspace ID: ${id}`);
    }
    seen.add(id);
    const root = canonicalWorkspaceRoot(value.slice(separator + 1));
    return { id, name: id, root };
  });
}

export class StateLock {
  private acquired = false;
  private readonly nonce = randomUUID();

  constructor(private readonly stateDir: string) {}

  private get path(): string {
    return join(this.stateDir, 'daemon.lock');
  }

  acquire(): void {
    ensurePrivateDirectory(this.stateDir);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.path, 'wx', 0o600);
        writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce: this.nonce }));
        closeSync(fd);
        chmodSync(this.path, 0o600);
        this.acquired = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const owner = this.readOwner();
        if (owner && processAlive(owner.pid)) {
          throw new Error(`Another daemon is already running with PID ${owner.pid}`);
        }
        unlinkSync(this.path);
      }
    }
    throw new Error('Could not acquire daemon state lock');
  }

  release(): void {
    if (!this.acquired) return;
    const owner = this.readOwner();
    if (owner?.nonce === this.nonce && existsSync(this.path)) unlinkSync(this.path);
    this.acquired = false;
  }

  private readOwner(): { pid: number; nonce: string } | undefined {
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as { pid?: number; nonce?: string };
      return typeof value.pid === 'number' && typeof value.nonce === 'string'
        ? { pid: value.pid, nonce: value.nonce }
        : undefined;
    } catch {
      return undefined;
    }
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
