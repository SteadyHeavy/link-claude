import { describe, expect, it } from 'vitest';
import { StreamNormalizer } from '../src/stream.js';

describe('stream normalization', () => {
  it('accumulates text and tool JSON, then emits full correction and proposed diff', () => {
    const normalizer = new StreamNormalizer();
    const events: Array<{ kind: string; payload: unknown }> = [];
    const emit = (kind: string, payload: unknown): void => { events.push({ kind, payload }); };
    normalizer.streamEvent({ type: 'message_start', message: { id: 'message-1' } }, emit);
    normalizer.streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, emit);
    normalizer.streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hel' } }, emit);
    normalizer.streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }, emit);
    normalizer.streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: 'Edit' } }, emit);
    normalizer.streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } }, emit);
    normalizer.streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"a"}' } }, emit);
    expect(normalizer.accumulatedText(0)).toBe('hello');
    expect(normalizer.accumulatedInput(1)).toBe('{"file_path":"a"}');
    normalizer.assistant({ id: 'message-1', content: [{ type: 'text', text: 'hello!' }] }, emit);
    normalizer.assistant({
      id: 'message-1',
      content: [{ type: 'tool_use', id: 'tool-1', name: 'Edit', input: { file_path: 'a', old_string: 'x', new_string: 'y' } }],
    }, emit);
    expect(events.some((event) => event.kind === 'assistant.message')).toBe(true);
    expect(events.some((event) => event.kind === 'tool.call')).toBe(true);
    expect(events.some((event) => event.kind === 'tool.diff')).toBe(true);
  });
});
