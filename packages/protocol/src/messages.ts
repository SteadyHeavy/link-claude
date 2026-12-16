import { z } from 'zod';
import { LIMITS, PROTOCOL_VERSION } from './limits.js';
import {
  cursorSchema,
  idSchema,
  permissionModeSchema,
  recordSchema,
  snapshotSchema,
  streamEventSchema,
  targetSchema,
  workspaceIdSchema,
} from './model.js';

const version = z.literal(PROTOCOL_VERSION);
const commandBase = { v: version, requestId: idSchema } as const;

export const deviceCommandSchema = z.discriminatedUnion('type', [
  z.object({
    ...commandBase,
    type: z.literal('hello'),
    afterSeq: cursorSchema,
    knownStreamId: idSchema.optional(),
  }).strict(),
  z.object({
    ...commandBase,
    type: z.literal('command.submit'),
    commandId: idSchema,
    workspaceId: workspaceIdSchema,
    sessionId: idSchema.optional(),
    permissionMode: permissionModeSchema.default('auto'),
    text: z.string().min(1).max(LIMITS.promptCharacters),
  }).strict(),
  z.object({
    ...commandBase,
    type: z.literal('session.delete'),
    commandId: idSchema,
    sessionId: idSchema,
  }).strict(),
  z.object({
    ...commandBase,
    type: z.literal('command.cancel'),
    commandId: idSchema,
    targetCommandId: idSchema,
  }).strict(),
  z.object({
    ...commandBase,
    type: z.literal('approval.respond'),
    commandId: idSchema,
    approvalId: idSchema,
    decision: z.enum(['approve', 'deny']),
  }).strict(),
  z.object({
    ...commandBase,
    type: z.literal('replay.request'),
    afterSeq: cursorSchema,
    knownStreamId: idSchema.optional(),
  }).strict(),
]);

export const relayDaemonCommandSchema = z.object({
  v: version,
  type: z.literal('device.command'),
  deviceId: idSchema,
  connectionId: idSchema,
  command: deviceCommandSchema,
}).strict();

export const daemonEventSchema = z.object({
  v: version,
  type: z.literal('event'),
  daemonId: idSchema,
  epoch: z.number().int().positive().safe(),
  target: targetSchema.optional(),
  event: streamEventSchema,
}).strict();

export const daemonSnapshotSchema = z.object({
  v: version,
  type: z.literal('snapshot'),
  daemonId: idSchema,
  epoch: z.number().int().positive().safe(),
  target: targetSchema,
  snapshot: snapshotSchema,
}).strict();

export const daemonReplaySchema = z.object({
  v: version,
  type: z.literal('replay.chunk'),
  daemonId: idSchema,
  epoch: z.number().int().positive().safe(),
  target: targetSchema,
  requestId: idSchema,
  events: z.array(streamEventSchema).max(LIMITS.replayEvents),
  hasMore: z.boolean(),
  nextAfterSeq: cursorSchema,
}).strict();

export const daemonErrorSchema = z.object({
  v: version,
  type: z.literal('error'),
  daemonId: idSchema,
  epoch: z.number().int().positive().safe(),
  target: targetSchema.optional(),
  requestId: idSchema.optional(),
  commandId: idSchema.optional(),
  code: z.string().min(1).max(100),
  message: z.string().min(1).max(2000),
}).strict();

export const daemonMessageSchema = z.discriminatedUnion('type', [
  daemonEventSchema,
  daemonSnapshotSchema,
  daemonReplaySchema,
  daemonErrorSchema,
]);

export const relayStatusSchema = z.object({
  v: version,
  type: z.literal('relay.status'),
  deviceId: idSchema,
  connectionId: idSchema,
  daemonOnline: z.boolean(),
  daemonEpoch: z.number().int().positive().safe().nullable(),
}).strict();

export const relayErrorSchema = z.object({
  v: version,
  type: z.literal('relay.error'),
  code: z.string().min(1).max(100),
  message: z.string().min(1).max(2000),
  retryable: z.boolean(),
  requestId: idSchema.optional(),
  commandId: idSchema.optional(),
}).strict();

export const relayDeviceMessageSchema = z.discriminatedUnion('type', [
  relayStatusSchema,
  relayErrorSchema,
]);

export const relayWelcomeSchema = z.object({
  v: version,
  type: z.literal('relay.welcome'),
  daemonId: idSchema,
  epoch: z.number().int().positive().safe(),
}).strict();

export const relayDaemonMessageSchema = z.discriminatedUnion('type', [
  relayWelcomeSchema,
  relayDaemonCommandSchema,
]);

export const pairingCreateSchema = z.object({
  v: version,
  type: z.literal('pairing.create'),
}).strict();

export const pairingCreatedSchema = z.object({
  v: version,
  type: z.literal('pairing.created'),
  setup: z.string().min(20).max(512),
  expiresAt: z.string().datetime(),
}).strict();

export const enrolledSchema = z.object({
  v: version,
  type: z.literal('enrolled'),
  daemonId: idSchema,
  token: z.string().min(40).max(512),
}).strict();

export const pairRequestSchema = z.object({
  setup: z.string().min(20).max(512),
  label: z.string().trim().min(1).max(80),
}).strict();

export const approvalDecisionPayloadSchema = z.object({
  approvalId: idSchema,
  decision: z.enum(['approve', 'deny']),
}).strict();

export const toolCallPayloadSchema = z.object({
  toolUseId: z.string().min(1).max(512),
  toolName: z.string().min(1).max(200),
  input: recordSchema,
}).strict();

export const taskStatePayloadSchema = z.object({
  taskId: z.string().min(1).max(512),
  runId: z.string().min(1).max(512).optional(),
  toolUseId: z.string().min(1).max(512).optional(),
  taskType: z.string().min(1).max(200).optional(),
  subagentType: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(4000).optional(),
  background: z.boolean(),
  status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'stopped']),
  summary: z.string().max(100_000).optional(),
  error: z.string().max(10_000).optional(),
}).strict();

export type TaskStatePayload = z.infer<typeof taskStatePayloadSchema>;

export type DeviceCommand = z.infer<typeof deviceCommandSchema>;
export type RelayDaemonCommand = z.infer<typeof relayDaemonCommandSchema>;
export type DaemonEvent = z.infer<typeof daemonEventSchema>;
export type DaemonSnapshot = z.infer<typeof daemonSnapshotSchema>;
export type DaemonReplay = z.infer<typeof daemonReplaySchema>;
export type DaemonError = z.infer<typeof daemonErrorSchema>;
export type DaemonMessage = z.infer<typeof daemonMessageSchema>;
export type RelayStatus = z.infer<typeof relayStatusSchema>;
export type RelayError = z.infer<typeof relayErrorSchema>;
export type RelayDeviceMessage = z.infer<typeof relayDeviceMessageSchema>;
export type RelayWelcome = z.infer<typeof relayWelcomeSchema>;
export type RelayDaemonMessage = z.infer<typeof relayDaemonMessageSchema>;
export type PairingCreated = z.infer<typeof pairingCreatedSchema>;
export type Enrolled = z.infer<typeof enrolledSchema>;
export type PairRequest = z.infer<typeof pairRequestSchema>;
