export const PROTOCOL_VERSION = 1 as const;

export const LIMITS = {
  deviceFrameBytes: 32 * 1024,
  daemonFrameBytes: 1024 * 1024,
  controlFrameBytes: 16 * 1024,
  promptCharacters: 32 * 1024,
  replayEvents: 200,
  deviceFramesPerSecond: 20,
  deviceBurst: 40,
  relayQueuedEvents: 256,
  relayQueuedBytes: 1024 * 1024,
  workspaceQueue: 32,
  pairingTtlMs: 10 * 60 * 1000,
  pairingMaxAttempts: 5,
  approvalTtlMs: 5 * 60 * 1000,
  attachmentBytes: 16 * 1024,
} as const;
