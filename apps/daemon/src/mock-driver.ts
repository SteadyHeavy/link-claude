import type { AgentDriver, AgentRunRequest, AgentRunResult } from './agent.js';

/** Local development only. This driver never imports or calls the Agent SDK. */
export class LocalMockDriver implements AgentDriver {
  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (request.text.toLowerCase().includes('approval')) {
      const approval = await request.requestApproval({
        toolUseId: `mock-${request.commandId}`,
        toolName: 'Bash',
        input: { command: 'printf "mock approval\\n"' },
      });
      request.emit('tool.call', {
        toolUseId: `mock-${request.commandId}`,
        toolName: 'Bash',
        input: { command: 'printf "mock approval\\n"' },
      });
      request.emit('tool.result', {
        toolUseId: `mock-${request.commandId}`,
        result: approval.allow ? 'mock approval\n' : 'denied',
        isError: !approval.allow,
      });
      return { result: approval.reason, isError: !approval.allow, subtype: approval.allow ? 'success' : 'denied' };
    }
    const text = `Mock response: ${request.text}`;
    request.emit('assistant.delta', { messageId: `mock-${request.commandId}`, blockIndex: 0, delta: text });
    request.emit('assistant.message', {
      messageId: `mock-${request.commandId}`,
      blockIndex: 0,
      content: [{ type: 'text', text }],
      corrected: false,
    });
    return { result: text, isError: false, subtype: 'success' };
  }
}
