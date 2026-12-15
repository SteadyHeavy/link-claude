import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentSdkDriver } from '../src/sdk-driver.js';
import { temporaryState, workspace } from './helpers.js';

const cleanup: string[] = [];
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('AgentSdkDriver session deletion', () => {
  it('deletes only the target Claude resume data and preserves workspace files', async () => {
    const stateDir = temporaryState();
    cleanup.push(stateDir);
    const configDir = join(stateDir, 'claude-config');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const sdkSessionId = crypto.randomUUID();
    const otherSessionId = crypto.randomUUID();
    const projectDir = join(configDir, 'projects', '-tmp');
    mkdirSync(join(projectDir, sdkSessionId), { recursive: true });
    mkdirSync(join(configDir, 'session-env', sdkSessionId), { recursive: true });
    writeFileSync(join(projectDir, `${sdkSessionId}.jsonl`), 'target transcript');
    writeFileSync(join(projectDir, sdkSessionId, 'subagent.jsonl'), 'subagent');
    writeFileSync(join(configDir, 'session-env', sdkSessionId, 'env.json'), '{}');
    writeFileSync(join(projectDir, `${otherSessionId}.jsonl`), 'other transcript');
    const workspaceFile = join(workspace.root, `link-claude-sdk-driver-test-${crypto.randomUUID()}`);
    writeFileSync(workspaceFile, 'keep');
    cleanup.push(workspaceFile);

    await new AgentSdkDriver().deleteSession({ sdkSessionId, workspace, claudeConfigDir: configDir });

    expect(existsSync(join(projectDir, `${sdkSessionId}.jsonl`))).toBe(false);
    expect(existsSync(join(projectDir, sdkSessionId))).toBe(false);
    expect(existsSync(join(configDir, 'session-env', sdkSessionId))).toBe(false);
    expect(existsSync(join(projectDir, `${otherSessionId}.jsonl`))).toBe(true);
    expect(existsSync(workspaceFile)).toBe(true);
  });
});
