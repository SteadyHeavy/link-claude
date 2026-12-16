import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  deviceCommandSchema,
  LIMITS,
  parseTextFrame,
  PROTOCOL_VERSION,
  relayDaemonCommandSchema,
  streamEventSchema,
  taskStatePayloadSchema,
} from '@link-claude/protocol';

const requestId = crypto.randomUUID();

describe('protocol frames', () => {
  it('accepts a command without client-supplied identity', () => {
    const frame = JSON.stringify({
      v: PROTOCOL_VERSION,
      type: 'command.submit',
      requestId,
      commandId: crypto.randomUUID(),
      workspaceId: 'default',
      text: 'hello',
    });
    expect(parseTextFrame(frame, LIMITS.deviceFrameBytes, deviceCommandSchema)).toMatchObject({
      type: 'command.submit',
      permissionMode: 'auto',
    });
  });

  it('accepts every Claude permission mode and rejects invalid values', () => {
    const base = {
      v: PROTOCOL_VERSION,
      type: 'command.submit',
      requestId,
      commandId: crypto.randomUUID(),
      workspaceId: 'default',
      text: 'hello',
    };
    for (const permissionMode of ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']) {
      expect(deviceCommandSchema.parse({ ...base, permissionMode })).toMatchObject({ permissionMode });
    }
    expect(deviceCommandSchema.safeParse({ ...base, permissionMode: 'invalid' }).success).toBe(false);
  });

  it('validates strict session deletion commands', () => {
    const command = {
      v: PROTOCOL_VERSION,
      type: 'session.delete',
      requestId,
      commandId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
    };
    expect(deviceCommandSchema.parse(command)).toEqual(command);
    expect(deviceCommandSchema.safeParse({ ...command, extra: true }).success).toBe(false);
    expect(deviceCommandSchema.safeParse({ ...command, sessionId: 'invalid' }).success).toBe(false);
  });

  it('rejects unknown identity fields and versions', () => {
    const command = {
      v: PROTOCOL_VERSION,
      type: 'hello',
      requestId,
      afterSeq: 0,
      deviceId: crypto.randomUUID(),
    };
    expect(deviceCommandSchema.safeParse(command).success).toBe(false);
    expect(deviceCommandSchema.safeParse({ ...command, v: 2 }).success).toBe(false);
  });

  it('rejects malformed, oversized and invalid frames', () => {
    expect(() => parseTextFrame('{', 100, deviceCommandSchema)).toThrowError(expect.objectContaining({ code: 'invalid_json' }));
    expect(() => parseTextFrame('{}', 100, deviceCommandSchema)).toThrowError(expect.objectContaining({ code: 'invalid_message' }));
    expect(() => parseTextFrame('"é"', 1, deviceCommandSchema)).toThrowError(expect.objectContaining({ code: 'frame_too_large' }));
  });

  it('validates Relay-injected identity separately', () => {
    const command = deviceCommandSchema.parse({
      v: 1,
      type: 'hello',
      requestId,
      afterSeq: 0,
    });
    const forwarded = relayDaemonCommandSchema.parse({
      v: 1,
      type: 'device.command',
      deviceId: crypto.randomUUID(),
      connectionId: crypto.randomUUID(),
      command,
    });
    expect(forwarded.command).toEqual(command);
  });

  it('validates replayable background task state without local output paths', () => {
    const task = taskStatePayloadSchema.parse({
      taskId: 'agent-1',
      runId: 'run-1',
      toolUseId: 'tool-1',
      taskType: 'local_agent',
      description: 'Research the architecture',
      background: true,
      status: 'completed',
      summary: 'Research complete',
    });
    expect(streamEventSchema.parse({
      streamId: crypto.randomUUID(),
      seq: 1,
      eventId: crypto.randomUUID(),
      kind: 'task.state',
      occurredAt: new Date().toISOString(),
      workspaceId: 'default',
      sessionId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      payload: task,
    }).kind).toBe('task.state');
    expect(taskStatePayloadSchema.safeParse({ ...task, output_file: '/private/task.jsonl' }).success).toBe(false);
    expect(taskStatePayloadSchema.safeParse({ ...task, status: 'unknown' }).success).toBe(false);
  });

  it('canonicalizes object keys for request hashes', () => {
    expect(canonicalJson({ b: [2, true], a: 1 })).toBe('{"a":1,"b":[2,true]}');
  });
});
