import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  approvalStatusSchema,
  canonicalJson,
  commandStatusSchema,
  LIMITS,
  type Approval,
  type ApprovalStatus,
  type CommandInfo,
  type CommandStatus,
  type EventKind,
  type Session,
  type Snapshot,
  type StreamEvent,
  type Target,
  type Workspace,
} from '@link-claude/protocol';

interface EventOptions {
  workspaceId?: string;
  sessionId?: string;
  commandId?: string;
  target?: Target;
}

interface PendingEvent {
  event: StreamEvent;
  target?: Target;
}

interface CommandRow {
  command_id: string;
  device_id: string;
  request_json: string;
  request_hash: string;
  workspace_id: string | null;
  session_id: string | null;
  status: string;
  result_json: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface ApprovalRow {
  approval_id: string;
  command_id: string;
  tool_use_id: string;
  tool_name: string;
  input_json: string;
  status: string;
  expires_at: string;
  resolved_at: string | null;
  reason: string | null;
  created_at: string;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  title: string;
  sdk_session_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface InternalSession extends Session {
  sdkSessionId?: string;
}

export interface CommandMutation {
  status: CommandStatus;
  result: unknown;
  workspaceId?: string;
  sessionId?: string;
}

export type CommandExecution =
  | { kind: 'accepted'; commandId: string; status: CommandStatus; result: unknown; sessionId?: string; workspaceId?: string }
  | { kind: 'duplicate'; commandId: string; status: CommandStatus; result: unknown; sessionId?: string; workspaceId?: string }
  | { kind: 'conflict'; commandId: string };

const terminalStatuses = new Set<CommandStatus>(['succeeded', 'failed', 'cancelled', 'interrupted_unknown', 'rejected']);
const now = (): string => new Date().toISOString();

export class Store {
  private readonly db: Database.Database;
  private transactionDepth = 0;
  private pendingEvents: PendingEvent[] = [];
  private eventListener: ((event: StreamEvent, target?: Target) => void) = () => undefined;
  streamId: string;

  constructor(private readonly stateDir: string) {
    const databasePath = join(stateDir, 'daemon.sqlite3');
    this.db = new Database(databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('secure_delete = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        sdk_session_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        request_json TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        workspace_id TEXT,
        session_id TEXT REFERENCES sessions(id),
        status TEXT NOT NULL,
        result_json TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        stream_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        workspace_id TEXT,
        session_id TEXT,
        command_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_command_idx ON events(command_id, seq);
      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL REFERENCES commands(command_id),
        tool_use_id TEXT NOT NULL UNIQUE,
        tool_name TEXT NOT NULL,
        input_json TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals(status);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at TEXT NOT NULL,
        command_id TEXT,
        session_id TEXT,
        tool_use_id TEXT,
        tool_name TEXT,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('stream_id', randomUUID());
    this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run('schema_version', '1');
    this.streamId = (this.db.prepare('SELECT value FROM meta WHERE key = ?').get('stream_id') as { value: string }).value;
    this.chmodDatabaseFiles();
  }

  setEventListener(listener: (event: StreamEvent, target?: Target) => void): void {
    this.eventListener = listener;
  }

  private inTransaction<T>(callback: () => T): T {
    if (this.transactionDepth > 0) return callback();
    this.transactionDepth = 1;
    this.pendingEvents = [];
    try {
      const result = this.db.transaction(callback)();
      this.transactionDepth = 0;
      const events = this.pendingEvents;
      this.pendingEvents = [];
      for (const pending of events) this.eventListener(pending.event, pending.target);
      return result;
    } catch (error) {
      this.transactionDepth = 0;
      this.pendingEvents = [];
      throw error;
    }
  }

  private append(kind: EventKind, payload: unknown, options: EventOptions = {}): StreamEvent {
    const event: StreamEvent = {
      streamId: this.streamId,
      seq: -1,
      eventId: randomUUID(),
      kind,
      occurredAt: now(),
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.commandId ? { commandId: options.commandId } : {}),
      payload,
    };
    const inserted = this.db.prepare(`
      INSERT INTO events(stream_id, event_id, kind, occurred_at, workspace_id, session_id, command_id, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.streamId,
      event.eventId,
      event.kind,
      event.occurredAt,
      options.workspaceId ?? null,
      options.sessionId ?? null,
      options.commandId ?? null,
      JSON.stringify(payload ?? null),
    );
    event.seq = Number(inserted.lastInsertRowid);
    this.pendingEvents.push({ event, ...(options.target ? { target: options.target } : {}) });
    return event;
  }

  appendEvent(kind: EventKind, payload: unknown, options: EventOptions = {}): StreamEvent {
    return this.inTransaction(() => this.append(kind, payload, options));
  }

  executeCommand(options: {
    commandId: string;
    deviceId: string;
    request: Record<string, unknown>;
    target: Target;
    mutate: () => CommandMutation;
  }): CommandExecution {
    return this.inTransaction(() => {
      const requestJson = canonicalJson(options.request);
      const requestHash = createHash('sha256').update(requestJson).digest('hex');
      const existing = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(options.commandId) as CommandRow | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash || existing.device_id !== options.deviceId) {
          return { kind: 'conflict', commandId: options.commandId };
        }
        const result = JSON.parse(existing.result_json) as unknown;
        this.append('command.ack', {
          commandId: options.commandId,
          status: 'duplicate',
          ...(existing.session_id ? { sessionId: existing.session_id } : {}),
          result,
        }, {
          commandId: options.commandId,
          workspaceId: existing.workspace_id ?? undefined,
          sessionId: existing.session_id ?? undefined,
          target: options.target,
        });
        return {
          kind: 'duplicate',
          commandId: options.commandId,
          status: commandStatusSchema.parse(existing.status),
          result,
          sessionId: existing.session_id ?? undefined,
          workspaceId: existing.workspace_id ?? undefined,
        };
      }

      const mutation = options.mutate();
      const timestamp = now();
      this.db.prepare(`
        INSERT INTO commands(command_id, device_id, request_json, request_hash, workspace_id, session_id, status, result_json, error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        options.commandId,
        options.deviceId,
        requestJson,
        requestHash,
        mutation.workspaceId ?? null,
        mutation.sessionId ?? null,
        mutation.status,
        JSON.stringify(mutation.result ?? null),
        mutation.status === 'rejected' ? String((mutation.result as { error?: unknown })?.error ?? 'rejected') : null,
        timestamp,
        timestamp,
      );
      this.append('command.ack', {
        commandId: options.commandId,
        status: mutation.status === 'rejected' ? 'rejected' : 'accepted',
        ...(mutation.sessionId ? { sessionId: mutation.sessionId } : {}),
        result: mutation.result,
      }, {
        commandId: options.commandId,
        workspaceId: mutation.workspaceId,
        sessionId: mutation.sessionId,
        target: options.target,
      });
      return {
        kind: 'accepted',
        commandId: options.commandId,
        status: mutation.status,
        result: mutation.result,
        sessionId: mutation.sessionId,
        workspaceId: mutation.workspaceId,
      };
    });
  }

  ensureSession(workspaceId: string, sessionId: string | undefined, prompt: string): InternalSession {
    if (sessionId) {
      const session = this.getSession(sessionId);
      if (!session || session.workspaceId !== workspaceId) throw new Error('session_not_found');
      return session;
    }
    const timestamp = now();
    const session: InternalSession = {
      id: randomUUID(),
      workspaceId,
      title: prompt.trim().slice(0, 80) || 'New session',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.db.prepare(`
      INSERT INTO sessions(id, workspace_id, title, sdk_session_id, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?)
    `).run(session.id, workspaceId, session.title, timestamp, timestamp);
    this.append('session.upsert', { session: this.publicSession(session) }, { workspaceId, sessionId: session.id });
    return session;
  }

  getSession(sessionId: string): InternalSession | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
    if (!row) return undefined;
    return {
      ...this.publicSession(row),
      ...(row.sdk_session_id ? { sdkSessionId: row.sdk_session_id } : {}),
    };
  }

  setSdkSessionId(sessionId: string, sdkSessionId: string): void {
    this.db.prepare('UPDATE sessions SET sdk_session_id = ?, updated_at = ? WHERE id = ?').run(sdkSessionId, now(), sessionId);
  }

  getCommand(commandId: string): CommandInfo | undefined {
    const row = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(commandId) as CommandRow | undefined;
    return row && row.workspace_id && row.session_id ? this.commandInfo(row) : undefined;
  }

  getCommandRequest(commandId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT request_json FROM commands WHERE command_id = ?').get(commandId) as { request_json: string } | undefined;
    if (!row) throw new Error('command_not_found');
    return JSON.parse(row.request_json) as Record<string, unknown>;
  }

  getCommandDevice(commandId: string): string | undefined {
    const row = this.db.prepare('SELECT device_id FROM commands WHERE command_id = ?').get(commandId) as { device_id: string } | undefined;
    return row?.device_id;
  }

  countActiveInWorkspace(workspaceId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM commands
      WHERE workspace_id = ? AND status IN ('queued', 'running', 'waiting_approval', 'cancelling')
    `).get(workspaceId) as { count: number };
    return row.count;
  }

  countActiveInSession(sessionId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM commands
      WHERE session_id = ? AND status IN ('queued', 'running', 'waiting_approval', 'cancelling')
    `).get(sessionId) as { count: number };
    return row.count;
  }

  countSharedSdkSession(sessionId: string, sdkSessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE id != ? AND sdk_session_id = ?')
      .get(sessionId, sdkSessionId) as { count: number };
    return row.count;
  }

  setCommandStatus(commandId: string, status: CommandStatus, result?: unknown, error?: string): void {
    this.inTransaction(() => {
      const row = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(commandId) as CommandRow | undefined;
      if (!row) throw new Error('command_not_found');
      const previous = JSON.parse(row.result_json) as unknown;
      const nextResult = result === undefined ? previous : result;
      this.db.prepare('UPDATE commands SET status = ?, result_json = ?, error = ?, updated_at = ? WHERE command_id = ?')
        .run(status, JSON.stringify(nextResult ?? null), error ?? null, now(), commandId);
      const options = {
        commandId,
        workspaceId: row.workspace_id ?? undefined,
        sessionId: row.session_id ?? undefined,
      };
      this.append('command.status', { commandId, status, ...(error ? { error } : {}) }, options);
      if (terminalStatuses.has(status)) {
        this.append('run.result', { commandId, status, result: nextResult, ...(error ? { error } : {}) }, options);
      }
    });
  }

  createApproval(options: {
    commandId: string;
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    ttlMs?: number;
  }): Approval {
    return this.inTransaction(() => {
      const command = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(options.commandId) as CommandRow;
      const timestamp = now();
      const approval: Approval = {
        approvalId: randomUUID(),
        commandId: options.commandId,
        toolUseId: options.toolUseId,
        toolName: options.toolName,
        input: options.input,
        status: 'pending',
        expiresAt: new Date(Date.now() + (options.ttlMs ?? LIMITS.approvalTtlMs)).toISOString(),
      };
      this.db.prepare(`
        INSERT INTO approvals(approval_id, command_id, tool_use_id, tool_name, input_json, status, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        approval.approvalId,
        options.commandId,
        options.toolUseId,
        options.toolName,
        JSON.stringify(options.input),
        approval.expiresAt,
        timestamp,
      );
      this.append('approval.state', { approval }, {
        commandId: options.commandId,
        workspaceId: command.workspace_id ?? undefined,
        sessionId: command.session_id ?? undefined,
      });
      return approval;
    });
  }

  getApproval(approvalId: string): Approval | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId) as ApprovalRow | undefined;
    return row ? this.approval(row) : undefined;
  }

  resolveApproval(approvalId: string, status: ApprovalStatus, reason: string): { approval?: Approval; changed: boolean } {
    return this.inTransaction(() => {
      const row = this.db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId) as ApprovalRow | undefined;
      if (!row) return { changed: false };
      if (row.status !== 'pending') return { approval: this.approval(row), changed: false };
      const resolvedAt = now();
      const update = this.db.prepare(`
        UPDATE approvals SET status = ?, resolved_at = ?, reason = ? WHERE approval_id = ? AND status = 'pending'
      `).run(status, resolvedAt, reason, approvalId);
      if (update.changes !== 1) return { approval: this.approval(row), changed: false };
      const approval = this.getApproval(approvalId)!;
      const command = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(row.command_id) as CommandRow;
      this.append('approval.state', { approval }, {
        commandId: row.command_id,
        workspaceId: command.workspace_id ?? undefined,
        sessionId: command.session_id ?? undefined,
      });
      return { approval, changed: true };
    });
  }

  recoverInterrupted(): void {
    this.inTransaction(() => {
      const commands = this.db.prepare(`
        SELECT command_id FROM commands WHERE status IN ('queued', 'running', 'waiting_approval', 'cancelling')
      `).all() as Array<{ command_id: string }>;
      for (const row of commands) {
        this.setCommandStatus(row.command_id, 'interrupted_unknown', undefined, 'Daemon restarted; side effects are unknown');
      }
      const approvals = this.db.prepare('SELECT approval_id FROM approvals WHERE status = ?').all('pending') as Array<{ approval_id: string }>;
      for (const row of approvals) {
        this.resolveApproval(row.approval_id, 'interrupted_unknown', 'Daemon restarted before a decision');
      }
    });
  }

  listSessions(): Session[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 1000').all() as SessionRow[];
    return rows.map((row) => this.publicSession(row));
  }

  pendingApprovals(): Approval[] {
    const rows = this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at LIMIT 1000').all('pending') as ApprovalRow[];
    return rows.map((row) => this.approval(row));
  }

  activeCommands(): CommandInfo[] {
    const rows = this.db.prepare(`
      SELECT * FROM commands WHERE status IN ('queued', 'running', 'waiting_approval', 'cancelling')
      AND workspace_id IS NOT NULL AND session_id IS NOT NULL ORDER BY created_at LIMIT 1000
    `).all() as CommandRow[];
    return rows.map((row) => this.commandInfo(row));
  }

  completeSessionDeletion(options: {
    commandId: string;
    sessionId: string;
    target: Target;
  }): CommandExecution {
    const previousStreamId = this.streamId;
    try {
      const result = this.inTransaction(() => {
        const session = this.getSession(options.sessionId);
        if (!session) throw new Error('session_not_found');
        if (this.countActiveInSession(options.sessionId) > 0) throw new Error('session_busy');
        const commandIds = this.relatedSessionCommandIds(options.sessionId, options.commandId);
        const directCommandIds = this.db.prepare('SELECT command_id FROM commands WHERE session_id = ?')
          .all(options.sessionId) as Array<{ command_id: string }>;
        const directIds = directCommandIds.map((row) => row.command_id);
        const allIds = [...commandIds];
        const placeholders = allIds.map(() => '?').join(',');

        if (directIds.length > 0) {
          this.db.prepare(`DELETE FROM approvals WHERE command_id IN (${directIds.map(() => '?').join(',')})`).run(...directIds);
        }
        this.db.prepare(`DELETE FROM audit WHERE session_id = ?${placeholders ? ` OR command_id IN (${placeholders})` : ''}`)
          .run(options.sessionId, ...allIds);
        this.db.prepare(`DELETE FROM events WHERE session_id = ?${placeholders ? ` OR command_id IN (${placeholders})` : ''}`)
          .run(options.sessionId, ...allIds);
        if (placeholders) this.db.prepare(`DELETE FROM commands WHERE command_id IN (${placeholders})`).run(...allIds);
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(options.sessionId);

        const nextStreamId = randomUUID();
        const survivors = this.db.prepare('SELECT seq FROM events ORDER BY seq').all() as Array<{ seq: number }>;
        this.db.prepare('UPDATE events SET seq = -seq').run();
        survivors.forEach((row, index) => {
          this.db.prepare('UPDATE events SET seq = ?, stream_id = ? WHERE seq = ?')
            .run(index + 1, nextStreamId, -row.seq);
        });
        this.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(nextStreamId, 'stream_id');
        this.db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(survivors.length, 'events');
        this.streamId = nextStreamId;

        const deletionResult = { sessionId: options.sessionId, status: 'deleted' };
        this.db.prepare('UPDATE commands SET status = ?, result_json = ?, error = NULL, updated_at = ? WHERE command_id = ?')
          .run('succeeded', JSON.stringify(deletionResult), now(), options.commandId);
        this.append('session.deleted', {
          sessionId: options.sessionId,
          workspaceId: session.workspaceId,
        }, {
          workspaceId: session.workspaceId,
          sessionId: options.sessionId,
          commandId: options.commandId,
        });
        this.append('command.ack', {
          commandId: options.commandId,
          status: 'accepted',
          result: deletionResult,
        }, {
          commandId: options.commandId,
          workspaceId: session.workspaceId,
          target: options.target,
        });
        return {
          kind: 'accepted' as const,
          commandId: options.commandId,
          status: 'succeeded' as const,
          result: deletionResult,
          workspaceId: session.workspaceId,
        };
      });
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch (error) {
        console.error('SQLite checkpoint after session deletion failed', error);
      }
      this.chmodDatabaseFiles();
      return result;
    } catch (error) {
      this.streamId = previousStreamId;
      throw error;
    }
  }

  failSessionDeletion(commandId: string, target: Target, error: unknown): CommandExecution {
    return this.inTransaction(() => {
      const row = this.db.prepare('SELECT * FROM commands WHERE command_id = ?').get(commandId) as CommandRow | undefined;
      if (!row) throw new Error('command_not_found');
      const message = error instanceof Error ? error.message : 'session_delete_failed';
      const result = { error: message };
      this.db.prepare('UPDATE commands SET status = ?, result_json = ?, error = ?, updated_at = ? WHERE command_id = ?')
        .run('failed', JSON.stringify(result), message, now(), commandId);
      this.append('command.ack', { commandId, status: 'rejected', result, error: message }, {
        commandId,
        workspaceId: row.workspace_id ?? undefined,
        target,
      });
      return {
        kind: 'accepted' as const,
        commandId,
        status: 'failed' as const,
        result,
        workspaceId: row.workspace_id ?? undefined,
      };
    });
  }

  private relatedSessionCommandIds(sessionId: string, reservedCommandId: string): Set<string> {
    const direct = this.db.prepare('SELECT command_id FROM commands WHERE session_id = ?')
      .all(sessionId) as Array<{ command_id: string }>;
    const directIds = new Set(direct.map((row) => row.command_id));
    const approvalIds = direct.length > 0
      ? new Set((this.db.prepare(`SELECT approval_id FROM approvals WHERE command_id IN (${direct.map(() => '?').join(',')})`)
        .all(...directIds) as Array<{ approval_id: string }>).map((row) => row.approval_id))
      : new Set<string>();
    const related = new Set(directIds);
    const commands = this.db.prepare('SELECT command_id, request_json FROM commands').all() as Array<{ command_id: string; request_json: string }>;
    for (const row of commands) {
      if (row.command_id === reservedCommandId || related.has(row.command_id)) continue;
      try {
        const request = JSON.parse(row.request_json) as Record<string, unknown>;
        if ((request.type === 'approval.respond' && approvalIds.has(String(request.approvalId)))
          || (request.type === 'command.cancel' && directIds.has(String(request.targetCommandId)))
          || (request.type === 'session.delete' && request.sessionId === sessionId)) {
          related.add(row.command_id);
        }
      } catch {
        // Invalid historical request JSON is not related to this deletion.
      }
    }
    return related;
  }

  latestSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number };
    return row.seq;
  }

  eventsAfter(afterSeq: number, limit: number = LIMITS.replayEvents): StreamEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(afterSeq, Math.min(Math.max(1, limit), LIMITS.replayEvents)) as Array<Record<string, unknown>>;
    return rows.map((row) => this.streamEvent(row));
  }

  snapshot(workspaces: Workspace[]): Snapshot {
    return {
      streamId: this.streamId,
      latestSeq: this.latestSeq(),
      workspaces,
      sessions: this.listSessions(),
      pendingApprovals: this.pendingApprovals(),
      activeCommands: this.activeCommands(),
    };
  }

  audit(options: {
    commandId?: string;
    sessionId?: string;
    toolUseId?: string;
    toolName?: string;
    action: string;
    details: unknown;
  }): void {
    this.db.prepare(`
      INSERT INTO audit(occurred_at, command_id, session_id, tool_use_id, tool_name, action, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      now(),
      options.commandId ?? null,
      options.sessionId ?? null,
      options.toolUseId ?? null,
      options.toolName ?? null,
      options.action,
      JSON.stringify(options.details ?? null),
    );
  }

  close(): void {
    this.db.pragma('wal_checkpoint(PASSIVE)');
    this.db.close();
    this.chmodDatabaseFiles();
  }

  private publicSession(row: SessionRow | InternalSession): Session {
    return {
      id: row.id,
      workspaceId: 'workspace_id' in row ? row.workspace_id : row.workspaceId,
      title: row.title,
      createdAt: 'created_at' in row ? row.created_at : row.createdAt,
      updatedAt: 'updated_at' in row ? row.updated_at : row.updatedAt,
    };
  }

  private commandInfo(row: CommandRow): CommandInfo {
    return {
      commandId: row.command_id,
      workspaceId: row.workspace_id!,
      sessionId: row.session_id!,
      status: commandStatusSchema.parse(row.status),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.error ? { error: row.error } : {}),
    };
  }

  private approval(row: ApprovalRow): Approval {
    return {
      approvalId: row.approval_id,
      commandId: row.command_id,
      toolUseId: row.tool_use_id,
      toolName: row.tool_name,
      input: JSON.parse(row.input_json) as Record<string, unknown>,
      status: approvalStatusSchema.parse(row.status),
      expiresAt: row.expires_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    };
  }

  private streamEvent(row: Record<string, unknown>): StreamEvent {
    return {
      streamId: row.stream_id as string,
      seq: row.seq as number,
      eventId: row.event_id as string,
      kind: row.kind as EventKind,
      occurredAt: row.occurred_at as string,
      ...(row.workspace_id ? { workspaceId: row.workspace_id as string } : {}),
      ...(row.session_id ? { sessionId: row.session_id as string } : {}),
      ...(row.command_id ? { commandId: row.command_id as string } : {}),
      payload: JSON.parse(row.payload_json as string),
    };
  }

  private chmodDatabaseFiles(): void {
    for (const suffix of ['daemon.sqlite3', 'daemon.sqlite3-wal', 'daemon.sqlite3-shm']) {
      const path = join(this.stateDir, suffix);
      if (existsSync(path)) chmodSync(path, 0o600);
    }
  }
}
