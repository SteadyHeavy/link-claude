#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AgentSdkDriver } from './sdk-driver.js';
import {
  loadConfig,
  appendNewWorkspaces,
  resolveRuntimeWorkspaces,
  resolveWorkspaces,
  saveInitialConfig,
  StateLock,
  stateDirectory,
  validateRelayUrl,
  type DaemonConfig,
} from './config.js';
import { createPairing, enrollDaemon } from './control.js';
import { Logger } from './logger.js';
import { LocalMockDriver } from './mock-driver.js';
import { DaemonRuntime } from './runtime.js';
import { createRelayProxyAgent } from './relay-proxy.js';

function argument(name: string, args: string[]): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function argumentsAll(name: string, args: string[]): string[] {
  return args.flatMap((value, index) => value === name && args[index + 1] ? [args[index + 1]!] : []);
}

async function readSecret(prompt: string): Promise<string> {
  if (process.env.LINK_CLAUDE_ENROLL_TOKEN) return process.env.LINK_CLAUDE_ENROLL_TOKEN;
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = '';
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    const cleanup = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
    };
    const onData = (data: Buffer): void => {
      for (const byte of data) {
        if (byte === 3) {
          cleanup();
          reject(new Error('Cancelled'));
          return;
        }
        if (byte === 10 || byte === 13) {
          cleanup();
          resolve(value);
          return;
        }
        if (byte === 127) value = value.slice(0, -1);
        else value += String.fromCharCode(byte);
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  process.umask(0o077);
  const args = process.argv.slice(2);
  const command = args[0];
  const stateDir = argument('--state-dir', args) ?? stateDirectory();
  if (!command || command === '--help' || command === 'help') {
    console.log(`link-claude\n\n  init --relay wss://HOST [--workspace ID=/absolute/path]\n  run\n  pair\n\nState directory: LINK_CLAUDE_STATE_DIR or --state-dir`);
    return;
  }
  if (command === 'init' || command === 'run' || command === 'pair') createRelayProxyAgent();

  if (command === 'init') {
    const relay = argument('--relay', args);
    if (!relay) throw new Error('--relay is required');
    validateRelayUrl(relay, process.env.LINK_CLAUDE_ALLOW_INSECURE_RELAY === 'true');
    if (existsSync(join(stateDir, 'config.json'))) throw new Error('Daemon is already initialized');
    const enrollmentToken = await readSecret('Enrollment secret (hidden): ');
    if (!enrollmentToken) throw new Error('Enrollment secret is required');
    const enrolled = await enrollDaemon(relay, enrollmentToken);
    const config: DaemonConfig = {
      version: 1,
      relayUrl: relay,
      daemonId: enrolled.daemonId,
      createdAt: new Date().toISOString(),
      model: 'claude-opus-5-5',
      workspaces: resolveWorkspaces(argumentsAll('--workspace', args)),
    };
    saveInitialConfig(stateDir, config, enrolled.token);
    console.log(`Daemon initialized: ${config.daemonId}`);
    console.log('The enrollment secret was not saved. Start with: link-claude run');
    return;
  }

  const { config, token } = loadConfig(stateDir);
  if (command === 'pair') {
    const pairing = await createPairing(config.relayUrl, config.daemonId, token);
    console.log(`Setup: ${pairing.setup}`);
    console.log(`Expires: ${pairing.expiresAt}`);
    return;
  }
  if (command !== 'run') throw new Error(`Unknown command: ${command}`);

  const lock = new StateLock(stateDir);
  lock.acquire();
  const logger = new Logger(stateDir);
  const mockAgent = args.includes('--mock-agent');
  if (mockAgent && process.env.LINK_CLAUDE_ALLOW_MOCK_AGENT !== 'true') {
    throw new Error('--mock-agent requires LINK_CLAUDE_ALLOW_MOCK_AGENT=true and must never be used in production');
  }
  process.env.CLAUDE_CONFIG_DIR = join(stateDir, 'claude-config');
  const driver = mockAgent ? new LocalMockDriver() : new AgentSdkDriver();
  const persistedWorkspaces = config.workspaces;
  const runtimeWorkspaces = resolveRuntimeWorkspaces(persistedWorkspaces, {
    warn: (message) => logger.info(`Workspace discovery warning: ${message}`),
  });
  const refreshWorkspaces = (): void => {
    const latest = resolveRuntimeWorkspaces(persistedWorkspaces, {
      warn: (message) => logger.info(`Workspace discovery warning: ${message}`),
    });
    appendNewWorkspaces(runtimeWorkspaces, latest);
  };
  const runtimeConfig = { ...config, workspaces: runtimeWorkspaces };
  const runtime = new DaemonRuntime(runtimeConfig, token, driver, logger, stateDir, refreshWorkspaces);
  runtime.start();
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      void runtime.stop().then(() => {
        lock.release();
        resolve();
      }).catch((error: unknown) => {
        lock.release();
        logger.error(error instanceof Error ? error.message : 'Shutdown failed');
        resolve();
      });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Fatal error');
  process.exitCode = 1;
});
