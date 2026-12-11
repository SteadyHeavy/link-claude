import {
  query,
  type HookInput,
  type HookJSONOutput,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentDriver, AgentRunRequest, AgentRunResult } from './agent.js';
import { evaluateToolPolicy } from './policy.js';
import { StreamNormalizer } from './stream.js';

export class AgentSdkDriver implements AgentDriver {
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

    const running = query({
      prompt: prompt(),
      options: {
        cwd: request.workspace.root,
        ...(sdkSessionId ? { resume: sdkSessionId } : {}),
        model: request.model ?? 'claude-opus-5-5',
        includePartialMessages: true,
        permissionMode: 'default',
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
