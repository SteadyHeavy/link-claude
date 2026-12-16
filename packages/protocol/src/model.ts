import { z } from 'zod';

export const idSchema = z.string().uuid();
export const workspaceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const permissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']);
export const timestampSchema = z.string().datetime();
export const seqSchema = z.number().int().positive().safe();
export const cursorSchema = z.number().int().nonnegative().safe();
export const recordSchema = z.record(z.string(), z.unknown());

export const workspaceSchema = z.object({
  id: workspaceIdSchema,
  name: z.string().min(1).max(100),
  root: z.string().min(1).max(4096),
}).strict();

export const sessionSchema = z.object({
  id: idSchema,
  workspaceId: workspaceIdSchema,
  title: z.string().min(1).max(200),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

export const commandStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted_unknown',
  'rejected',
]);

export const commandInfoSchema = z.object({
  commandId: idSchema,
  workspaceId: workspaceIdSchema,
  sessionId: idSchema,
  status: commandStatusSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  error: z.string().max(2000).optional(),
}).strict();

export const approvalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'expired',
  'cancelled',
  'interrupted_unknown',
]);

export const approvalSchema = z.object({
  approvalId: idSchema,
  commandId: idSchema,
  toolUseId: z.string().min(1).max(512),
  toolName: z.string().min(1).max(200),
  input: recordSchema,
  status: approvalStatusSchema,
  expiresAt: timestampSchema,
  resolvedAt: timestampSchema.optional(),
  reason: z.string().max(2000).optional(),
}).strict();

export const targetSchema = z.object({
  deviceId: idSchema,
  connectionId: idSchema.optional(),
}).strict();

export const eventKindSchema = z.enum([
  'command.ack',
  'command.status',
  'session.upsert',
  'session.deleted',
  'message.user',
  'assistant.delta',
  'assistant.message',
  'tool.input_delta',
  'tool.call',
  'tool.result',
  'tool.diff',
  'task.state',
  'approval.state',
  'run.result',
  'daemon.notice',
]);

export const streamEventSchema = z.object({
  streamId: idSchema,
  seq: seqSchema,
  eventId: idSchema,
  kind: eventKindSchema,
  occurredAt: timestampSchema,
  workspaceId: workspaceIdSchema.optional(),
  sessionId: idSchema.optional(),
  commandId: idSchema.optional(),
  payload: z.unknown(),
}).strict();

export const snapshotSchema = z.object({
  streamId: idSchema,
  latestSeq: cursorSchema,
  workspaces: z.array(workspaceSchema).max(100),
  sessions: z.array(sessionSchema).max(1000),
  pendingApprovals: z.array(approvalSchema).max(1000),
  activeCommands: z.array(commandInfoSchema).max(1000),
}).strict();

export type PermissionMode = z.infer<typeof permissionModeSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type CommandStatus = z.infer<typeof commandStatusSchema>;
export type CommandInfo = z.infer<typeof commandInfoSchema>;
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;
export type Approval = z.infer<typeof approvalSchema>;
export type Target = z.infer<typeof targetSchema>;
export type EventKind = z.infer<typeof eventKindSchema>;
export type StreamEvent = z.infer<typeof streamEventSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
