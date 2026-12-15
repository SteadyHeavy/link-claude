import type { EventKind, PermissionMode, Workspace } from '@link-claude/protocol';

export interface ApprovalRequest {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface AgentRunRequest {
  commandId: string;
  sessionId: string;
  sdkSessionId?: string;
  workspace: Workspace;
  text: string;
  permissionMode: PermissionMode;
  claudeConfigDir: string;
  model?: string;
  signal: AbortSignal;
  emit: (kind: EventKind, payload: unknown) => void;
  onSdkSession: (sessionId: string) => void;
  requestApproval: (request: ApprovalRequest) => Promise<{ allow: boolean; reason: string }>;
  audit: (action: string, details: unknown) => void;
}

export interface AgentRunResult {
  sdkSessionId?: string;
  result: string;
  isError: boolean;
  subtype: string;
}

export interface AgentSessionDeleteRequest {
  sdkSessionId: string;
  workspace: Workspace;
  claudeConfigDir: string;
}

export interface AgentDriver {
  run(request: AgentRunRequest): Promise<AgentRunResult>;
  deleteSession?(request: AgentSessionDeleteRequest): Promise<void>;
}
