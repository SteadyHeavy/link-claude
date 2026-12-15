import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';
import {
  deleteSession as deleteSdkSession,
  query,
  type HookInput,
  type HookJSONOutput,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentDriver, AgentRunRequest, AgentRunResult, AgentSessionDeleteRequest } from './agent.js';
import { evaluateToolPolicy } from './policy.js';
import { StreamNormalizer } from './stream.js';

const require = createRequire(import.meta.url);

function resolveClaudeCodeExecutable(): string | undefined {
  if (process.platform !== 'linux' || process.arch !== 'x64') return undefined;
  // Workspace installs can nest this package; the SDK's default lookup only checks beside itself.
  const packageJson = require.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/package.json');
  return join(dirname(packageJson), 'claude');
}

export class AgentSdkDriver implements AgentDriver {
  async deleteSession(request: AgentSessionDeleteRequest): Promise<void> {
    try {
      await deleteSdkSession(request.sdkSessionId, { dir: request.workspace.root });
    } catch (error) {
      if (!(error instanceof Error) || !/not found/i.test(error.message)) throw error;
    }
    await rm(join(request.claudeConfigDir, 'session-env', request.sdkSessionId), { recursive: true, force: true });
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const abortController = new AbortController();
    const abort = (): void => abortController.abort();
    if (request.signal.aborted) abort();
    request.signal.addEventListener('abort', abort, { once: true });
    const normalizer = new StreamNormalizer();
    let sdkSessionId = request.sdkSessionId;

    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield {
        type: 'user',
        message: { role: 'user', content: request.text },
        parent_tool_use_id: null,
      };
    }

    const preToolUse = async (input: HookInput, toolUseID: string | undefined): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PreToolUse') return { continue: true };
      const toolInput = typeof input.tool_input === 'object' && input.tool_input !== null
        ? input.tool_input as Record<string, unknown>
        : {};
      const policy = await evaluateToolPolicy(request.workspace.root, input.tool_name, toolInput);
      request.audit(`pre_tool_use.${policy.decision}`, {
        toolUseId: toolUseID ?? input.tool_use_id,
        toolName: input.tool_name,
        input: toolInput,
        reason: policy.reason,
      });
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: policy.decision,
          permissionDecisionReason: policy.reason,
        },
      };
    };

    const environment: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: request.claudeConfigDir };
    delete environment.LINK_CLAUDE_ENROLL_TOKEN;
    delete environment.LINK_CLAUDE_DAEMON_TOKEN;
    delete environment.LINK_CLAUDE_RELAY_PROXY;

    const claudeCodeExecutable = resolveClaudeCodeExecutable();
    const running = query({
      prompt: prompt(),
      options: {
        cwd: request.workspace.root,
        ...(claudeCodeExecutable ? { pathToClaudeCodeExecutable: claudeCodeExecutable } : {}),
        ...(sdkSessionId ? { resume: sdkSessionId } : {}),
        ...(request.model ? { model: request.model } : {}),
        includePartialMessages: true,
        permissionMode: request.permissionMode,
        ...(request.permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        settingSources: [],
        abortController,
        env: environment,
        hooks: { PreToolUse: [{ hooks: [preToolUse] }] },
        canUseTool: async (toolName, input, options) => {
          const policy = await evaluateToolPolicy(request.workspace.root, toolName, input);
          if (policy.decision === 'deny') return { behavior: 'deny', message: policy.reason, toolUseID: options.toolUseID };
          if (policy.decision === 'allow') return { behavior: 'allow', updatedInput: input, toolUseID: options.toolUseID };
          try {
            const approval = await request.requestApproval({ toolUseId: options.toolUseID, toolName, input });
            request.audit(approval.allow ? 'permission.approved' : 'permission.denied', {
              toolUseId: options.toolUseID,
              toolName,
              reason: approval.reason,
            });
            return approval.allow
              ? { behavior: 'allow', updatedInput: input, toolUseID: options.toolUseID }
              : { behavior: 'deny', message: approval.reason, toolUseID: options.toolUseID };
          } catch {
            return { behavior: 'deny', message: 'Approval failed closed', toolUseID: options.toolUseID };
          }
        },
      },
    });

    try {
      for await (const message of running) {
        if ('session_id' in message && typeof message.session_id === 'string' && sdkSessionId !== message.session_id) {
          sdkSessionId = message.session_id;
          request.onSdkSession(sdkSessionId);
          request.emit('daemon.notice', { level: 'debug', code: 'sdk.session', message: 'SDK session updated' });
        }
        if (message.type === 'stream_event') normalizer.streamEvent(message.event, request.emit);
        if (message.type === 'assistant') normalizer.assistant(message.message, request.emit);
        if (message.type === 'user') normalizer.toolResult(message.message, request.emit);
        if (message.type === 'result') {
          const isError = message.subtype !== 'success' || message.is_error;
          const result = message.subtype === 'success'
            ? message.result
            : 'errors' in message && Array.isArray(message.errors)
              ? message.errors.join('\n')
              : `Agent ended with ${message.subtype}`;
          return { sdkSessionId, result, isError, subtype: message.subtype };
        }
      }
      throw new Error('Agent stream ended without a result');
    } finally {
      request.signal.removeEventListener('abort', abort);
      running.close();
    }
  }
}
