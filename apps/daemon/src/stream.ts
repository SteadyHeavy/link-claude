import type { EventKind } from '@link-claude/protocol';

type Emit = (kind: EventKind, payload: unknown) => void;

function proposedDiff(toolName: string, input: Record<string, unknown>): string | undefined {
  const path = typeof input.file_path === 'string' ? input.file_path : 'workspace file';
  if (toolName === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return `--- a/${path}\n+++ b/${path}\n@@ proposed edit @@\n${input.old_string.split('\n').map((line) => `-${line}`).join('\n')}\n${input.new_string.split('\n').map((line) => `+${line}`).join('\n')}`;
  }
  if (toolName === 'Write' && typeof input.content === 'string') {
    return `--- a/${path}\n+++ b/${path}\n@@ proposed write @@\n${input.content.split('\n').map((line) => `+${line}`).join('\n')}`;
  }
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
    const edits = input.edits.flatMap((entry, index) => {
      if (typeof entry !== 'object' || entry === null) return [];
      const edit = entry as Record<string, unknown>;
      if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string') return [];
      return [
        `@@ proposed edit ${index + 1} @@`,
        ...edit.old_string.split('\n').map((line) => `-${line}`),
        ...edit.new_string.split('\n').map((line) => `+${line}`),
      ];
    });
    return edits.length ? `--- a/${path}\n+++ b/${path}\n${edits.join('\n')}` : undefined;
  }
  return undefined;
}

export class StreamNormalizer {
  private readonly toolIds = new Map<number, string>();
  private readonly blockIndices = new Map<string, number>();
  private readonly text = new Map<number, string>();
  private readonly inputJson = new Map<number, string>();
  private messageId: string | null = null;
  private fallbackIndex = 0;

  streamEvent(raw: unknown, emit: Emit): void {
    if (typeof raw !== 'object' || raw === null) return;
    const event = raw as Record<string, unknown>;
    if (event.type === 'message_start') {
      const message = event.message as { id?: unknown } | undefined;
      if (typeof message?.id === 'string') this.messageId = message.id;
      return;
    }
    if (event.type === 'content_block_start' && typeof event.index === 'number') {
      const block = event.content_block as Record<string, unknown> | undefined;
      if (block?.type === 'tool_use' && typeof block.id === 'string') {
        this.toolIds.set(event.index, block.id);
        this.blockIndices.set(block.id, event.index);
      }
      if (block?.type === 'text') this.text.set(event.index, '');
      this.inputJson.set(event.index, '');
      return;
    }
    if (event.type !== 'content_block_delta' || typeof event.index !== 'number') return;
    const delta = event.delta as Record<string, unknown> | undefined;
    if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
      this.text.set(event.index, `${this.text.get(event.index) ?? ''}${delta.text}`);
      emit('assistant.delta', { messageId: this.messageId, blockIndex: event.index, delta: delta.text });
    }
    if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      this.inputJson.set(event.index, `${this.inputJson.get(event.index) ?? ''}${delta.partial_json}`);
      emit('tool.input_delta', {
        toolUseId: this.toolIds.get(event.index) ?? `pending-${event.index}`,
        blockIndex: event.index,
        delta: delta.partial_json,
      });
    }
  }

  assistant(message: unknown, emit: Emit): void {
    if (typeof message !== 'object' || message === null) return;
    const value = message as { id?: unknown; content?: unknown };
    const messageId = typeof value.id === 'string' ? value.id : this.messageId;
    if (!Array.isArray(value.content)) return;
    for (const raw of value.content) {
      if (typeof raw !== 'object' || raw === null) continue;
      const block = raw as Record<string, unknown>;
      let blockIndex = typeof block.id === 'string' ? this.blockIndices.get(block.id) : undefined;
      if (blockIndex === undefined) blockIndex = this.fallbackIndex++;
      emit('assistant.message', {
        messageId,
        blockIndex,
        content: [block],
        corrected: block.type === 'text' && block.text !== (this.text.get(blockIndex) ?? ''),
      });
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        const input = typeof block.input === 'object' && block.input !== null
          ? block.input as Record<string, unknown>
          : {};
        emit('tool.call', { toolUseId: block.id, toolName: block.name, input });
        const diff = proposedDiff(block.name, input);
        if (diff) emit('tool.diff', { toolUseId: block.id, diff, proposed: true });
      }
    }
  }

  toolResult(message: unknown, emit: Emit): void {
    if (typeof message !== 'object' || message === null) return;
    const value = message as { content?: unknown; tool_use_result?: unknown };
    if (!Array.isArray(value.content)) return;
    for (const raw of value.content) {
      if (typeof raw !== 'object' || raw === null) continue;
      const block = raw as Record<string, unknown>;
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      emit('tool.result', {
        toolUseId: block.tool_use_id,
        result: value.tool_use_result ?? block.content ?? '',
        isError: block.is_error === true,
      });
      const patch = this.structuredPatch(value.tool_use_result);
      if (patch) emit('tool.diff', { toolUseId: block.tool_use_id, diff: patch, proposed: false });
    }
  }

  accumulatedText(blockIndex: number): string {
    return this.text.get(blockIndex) ?? '';
  }

  accumulatedInput(blockIndex: number): string {
    return this.inputJson.get(blockIndex) ?? '';
  }

  private structuredPatch(result: unknown): string | undefined {
    if (typeof result !== 'object' || result === null) return undefined;
    const patch = (result as Record<string, unknown>).structuredPatch;
    if (!Array.isArray(patch)) return undefined;
    const lines = patch.flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return [];
      const lines = (entry as Record<string, unknown>).lines;
      return Array.isArray(lines) ? lines.filter((line): line is string => typeof line === 'string') : [];
    });
    return lines.length ? lines.join('\n') : undefined;
  }
}
