import {
  approvalSchema,
  commandInfoSchema,
  commandStatusSchema,
  idSchema,
  sessionSchema,
  taskStatePayloadSchema,
  toolCallPayloadSchema,
  type Approval,
  type CommandInfo,
  type CommandStatus,
  type Session,
  type TaskStatePayload,
} from '@link-claude/protocol';

export interface CommandAck {
  commandId: string;
  status: 'accepted' | 'duplicate' | 'rejected';
  sessionId?: string;
  result?: unknown;
  error?: string;
}

export interface ToolResultPayload {
  toolUseId: string;
  result: unknown;
  isError: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  return typeof record[key] === 'string' ? record[key] : null;
}

export function parseCommandAck(value: unknown): CommandAck | null {
  const record = asRecord(value);
  if (!record || !idSchema.safeParse(record.commandId).success) return null;
  if (record.status !== 'accepted' && record.status !== 'duplicate' && record.status !== 'rejected') {
    return null;
  }
  if (record.sessionId !== undefined && !idSchema.safeParse(record.sessionId).success) return null;
  if (record.error !== undefined && typeof record.error !== 'string') return null;
  return {
    commandId: record.commandId as string,
    status: record.status,
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId as string } : {}),
    ...(Object.hasOwn(record, 'result') ? { result: record.result } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
  };
}

export function parseSessionUpsert(value: unknown): Session | null {
  const direct = sessionSchema.safeParse(value);
  if (direct.success) return direct.data;
  const wrapped = sessionSchema.safeParse(asRecord(value)?.session);
  return wrapped.success ? wrapped.data : null;
}

export function parseCommandStatus(value: unknown): CommandInfo | null {
  const direct = commandInfoSchema.safeParse(value);
  if (direct.success) return direct.data;
  const wrapped = commandInfoSchema.safeParse(asRecord(value)?.command);
  return wrapped.success ? wrapped.data : null;
}

export function parseCommandStatusUpdate(value: unknown): {
  commandId: string;
  status: CommandStatus;
  error?: string;
} | null {
  const record = asRecord(value);
  if (!record || !idSchema.safeParse(record.commandId).success) return null;
  const status = commandStatusSchema.safeParse(record.status);
  if (!status.success) return null;
  if (record.error !== undefined && typeof record.error !== 'string') return null;
  return {
    commandId: record.commandId as string,
    status: status.data,
    ...(record.error !== undefined ? { error: record.error as string } : {}),
  };
}

export function parseApprovalState(value: unknown): Approval | null {
  const direct = approvalSchema.safeParse(value);
  if (direct.success) return direct.data;
  const wrapped = approvalSchema.safeParse(asRecord(value)?.approval);
  return wrapped.success ? wrapped.data : null;
}

export function parseUserText(value: unknown): string | null {
  const record = asRecord(value);
  return record ? stringField(record, 'text') : null;
}

export function parseAssistantDelta(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  return stringField(record, 'delta') ?? stringField(record, 'text');
}

export function parseAssistantMessage(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const direct = stringField(record, 'text') ?? stringField(record, 'content');
  if (direct !== null) return direct;
  if (!Array.isArray(record.content)) return null;
  for (const value of record.content) {
    const block = asRecord(value);
    if (block?.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return null;
}

export function parseAssistantMessageId(value: unknown): string | null {
  const record = asRecord(value);
  return record ? stringField(record, 'messageId') : null;
}

export function parseAssistantBlockIndex(value: unknown): number | null {
  const record = asRecord(value);
  const index = record?.blockIndex;
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : null;
}

export function parseToolUseId(value: unknown): string | null {
  const record = asRecord(value);
  return record ? stringField(record, 'toolUseId') : null;
}

export function parseToolInputDelta(value: unknown): { toolUseId: string; delta: string } | null {
  const record = asRecord(value);
  if (!record) return null;
  const toolUseId = stringField(record, 'toolUseId');
  const delta = stringField(record, 'delta') ?? stringField(record, 'inputJsonDelta');
  return toolUseId && delta !== null ? { toolUseId, delta } : null;
}

export function parseToolCall(value: unknown) {
  const parsed = toolCallPayloadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseTaskState(value: unknown): TaskStatePayload | null {
  const parsed = taskStatePayloadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseToolResult(value: unknown): ToolResultPayload | null {
  const record = asRecord(value);
  if (!record) return null;
  const toolUseId = stringField(record, 'toolUseId');
  if (!toolUseId) return null;
  const hasResult = Object.hasOwn(record, 'result');
  const hasContent = Object.hasOwn(record, 'content');
  if (!hasResult && !hasContent) return null;
  return {
    toolUseId,
    result: hasResult ? record.result : record.content,
    isError: record.isError === true,
  };
}

export function parseToolDiff(value: unknown): { toolUseId: string; diff: string } | null {
  const record = asRecord(value);
  if (!record) return null;
  const toolUseId = stringField(record, 'toolUseId');
  const diff = stringField(record, 'diff') ?? stringField(record, 'patch');
  return toolUseId && diff !== null ? { toolUseId, diff } : null;
}

export function parseNotice(value: unknown): string | null {
  const record = asRecord(value);
  return record ? stringField(record, 'message') : null;
}

export function formatPlainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
