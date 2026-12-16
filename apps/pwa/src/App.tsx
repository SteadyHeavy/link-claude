import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { PermissionMode } from '@link-claude/protocol';
import { ApiError, getIdentity, type PairingIdentity } from './api';
import { ChatTimeline } from './components/ChatTimeline';
import { PairingForm } from './components/PairingForm';
import { Settings } from './components/Settings';
import { formatPlainText } from './payload';
import {
  emptyPreferences,
  loadPreferences,
  savePreferences,
  type Preferences,
} from './preferences';
import {
  deriveActiveCommands,
  derivePendingApprovals,
  deriveTimeline,
} from './reducer';
import { useDaemonConnection } from './useDaemonConnection';

const permissionModes: PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];

interface WorkspaceAppProps {
  identity: PairingIdentity;
  preferences: Preferences;
  onPreferences: (patch: Partial<Preferences>) => void;
  onAuthFailure: () => void;
}

function WorkspaceApp({ identity, preferences, onPreferences, onAuthFailure }: WorkspaceAppProps) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const approvalPanelRef = useRef<HTMLElement>(null);
  const [text, setText] = useState('');
  const onSessionAccepted = useCallback((sessionId: string) => {
    onPreferences({ sessionId });
  }, [onPreferences]);
  const onSessionDeleted = useCallback((sessionId: string) => {
    if (preferences.sessionId === sessionId) onPreferences({ sessionId: null });
  }, [onPreferences, preferences.sessionId]);
  const {
    state,
    connection,
    pendingCommands,
    submitCommand,
    deleteSession,
    cancelCommand,
    respondApproval,
    retryCommand,
  } = useDaemonConnection({
    daemonId: identity.daemonId,
    onAuthFailure,
    onSessionAccepted,
    onSessionDeleted,
  });

  const workspaceId = state.workspaces.some((workspace) => workspace.id === preferences.workspaceId)
    ? preferences.workspaceId
    : state.workspaces[0]?.id ?? null;

  useEffect(() => {
    if (workspaceId && preferences.workspaceId !== workspaceId) onPreferences({ workspaceId });
  }, [onPreferences, preferences.workspaceId, workspaceId]);

  const sessions = useMemo(() => state.sessions
    .filter((session) => session.workspaceId === workspaceId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), [state.sessions, workspaceId]);
  const knownSelectedSession = sessions.find((session) => session.id === preferences.sessionId);
  const selectedSessionId = knownSelectedSession || !preferences.sessionId
    ? knownSelectedSession?.id ?? null
    : preferences.sessionId;

  useEffect(() => {
    if (!state.streamId || !preferences.sessionId || knownSelectedSession) return;
    const pendingSubmission = pendingCommands.some(({ command }) => command.type === 'command.submit'
      && command.sessionId === preferences.sessionId);
    if (!pendingSubmission) onPreferences({ sessionId: null });
  }, [knownSelectedSession, onPreferences, pendingCommands, preferences.sessionId, state.streamId]);
  const timeline = useMemo(
    () => deriveTimeline(state, selectedSessionId),
    [state, selectedSessionId],
  );
  const activeCommands = useMemo(
    () => deriveActiveCommands(state, selectedSessionId),
    [state, selectedSessionId],
  );
  const approvals = useMemo(() => derivePendingApprovals(state), [state]);
  const latestApprovalId = approvals[approvals.length - 1]?.approvalId ?? null;
  useEffect(() => {
    if (!latestApprovalId) return;
    approvalPanelRef.current?.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }, [latestApprovalId]);
  const isOnline = connection.phase === 'connected' && connection.daemonOnline;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const prompt = text.trim();
    if (!workspaceId || !prompt) return;
    submitCommand(workspaceId, prompt, selectedSessionId ?? undefined, preferences.permissionMode);
    setText('');
  };

  const newSession = () => {
    onPreferences({ sessionId: null });
    composerRef.current?.focus();
  };

  const deletionPending = pendingCommands.some(({ command }) => command.type === 'session.delete'
    && command.sessionId === selectedSessionId);
  const deleteCurrentSession = () => {
    if (!knownSelectedSession || activeCommands.length > 0 || deletionPending) return;
    if (!window.confirm('永久删除服务器上的会话历史、命令记录和 Claude resume 数据？项目目录中的文件不会删除。')) return;
    deleteSession(knownSelectedSession.id);
  };

  const connectionText = connection.replaying
    ? `Catching up from seq ${state.replay?.afterSeq ?? 0}…`
    : connection.phase === 'connecting' || connection.phase === 'reconnecting'
      ? connection.message ?? 'Connecting…'
      : !connection.daemonOnline
        ? connection.message ?? 'Daemon offline'
        : connection.catchingUp
          ? 'Waiting to catch up…'
          : 'Connected';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-row">
          <div>
            <p className="eyebrow">Link Claude</p>
            <h1>{knownSelectedSession?.title ?? 'New session'}</h1>
          </div>
          <span className={`status-dot${isOnline ? ' online' : ''}`} aria-label={isOnline ? 'Online' : 'Offline'} />
        </div>
        <div className="selectors">
          <div className="field">
            <label htmlFor="permission-mode">Claude mode</label>
            <select
              id="permission-mode"
              value={preferences.permissionMode}
              onChange={(event) => {
                const permissionMode = event.target.value as PermissionMode;
                if (permissionMode === 'bypassPermissions' && !window.confirm(
                  'bypassPermissions 会跳过 Claude 权限检查。daemon 的路径与 deny 策略仍保留，但工具操作风险显著增加。确定启用吗？',
                )) return;
                onPreferences({ permissionMode });
              }}
            >
              {permissionModes.map((mode) => <option key={mode} value={mode}>{mode}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="workspace">Workspace</label>
            <select
              id="workspace"
              value={workspaceId ?? ''}
              onChange={(event) => onPreferences({ workspaceId: event.target.value, sessionId: null })}
              disabled={state.workspaces.length === 0}
            >
              {state.workspaces.length === 0 && <option value="">Waiting for daemon…</option>}
              {state.workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.root}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="session">Session</label>
            <div className="session-control">
              <select
                id="session"
                value={selectedSessionId ?? ''}
                onChange={(event) => onPreferences({ sessionId: event.target.value || null })}
              >
                <option value="">New session</option>
                {selectedSessionId && !knownSelectedSession && (
                  <option value={selectedSessionId}>Current new session</option>
                )}
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>{session.title}</option>
                ))}
              </select>
              <button type="button" className="icon-button" onClick={newSession} aria-label="Create a new session">+</button>
              <button
                type="button"
                className="secondary-button"
                onClick={deleteCurrentSession}
                disabled={!knownSelectedSession || activeCommands.length > 0 || deletionPending}
                aria-label="Delete current session"
              >
                {deletionPending ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
        <div className="connection-line" role="status" aria-live="polite">
          <span>{connectionText}</span>
          <span className="seq-label">seq {state.contiguousSeq}</span>
        </div>
        {connection.message && connection.phase === 'connected' && connection.daemonOnline && (
          <p className="error compact" role="alert">{connection.message}</p>
        )}
      </header>

      <main className="chat-main">
        {pendingCommands.length > 0 && (
          <section className="pending-panel" aria-labelledby="pending-title">
            <h2 id="pending-title">Unconfirmed commands</h2>
            <p className="muted">Retries reuse the original command ID. Reloading never resends these commands.</p>
            <ul>
              {pendingCommands.map(({ command, attempts }) => (
                <li key={command.commandId}>
                  <span>
                    {command.type === 'command.submit' ? 'Prompt'
                      : command.type === 'command.cancel' ? 'Cancellation'
                        : command.type === 'session.delete' ? 'Session deletion' : 'Approval response'}
                    <small>{attempts === 0 ? 'Not sent' : `${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} · awaiting acknowledgement`}</small>
                  </span>
                  <button type="button" className="secondary-button" disabled={!isOnline} onClick={() => retryCommand(command.commandId)}>
                    Retry same ID
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {activeCommands.length > 0 && (
          <section className="run-panel" aria-label="Active runs">
            {activeCommands.map((command) => {
              const cancelling = pendingCommands.some(({ command: pending }) => pending.type === 'command.cancel'
                && pending.targetCommandId === command.commandId);
              return (
                <div key={command.commandId}>
                  <span>Run {command.status.replaceAll('_', ' ')}</span>
                  <button
                    type="button"
                    className="danger-button"
                    disabled={cancelling || command.status === 'cancelling'}
                    onClick={() => cancelCommand(command.commandId)}
                  >
                    {cancelling ? 'Cancelling…' : 'Cancel run'}
                  </button>
                </div>
              );
            })}
          </section>
        )}

        <ChatTimeline items={timeline} />

        {approvals.length > 0 && (
          <section ref={approvalPanelRef} className="approval-panel" aria-labelledby="approval-title">
            <h2 id="approval-title">Approval needed</h2>
            {approvals.map((approval) => {
              const responding = pendingCommands.some(({ command }) => command.type === 'approval.respond'
                && command.approvalId === approval.approvalId);
              return (
                <article key={approval.approvalId} className="approval-card">
                  <strong>{approval.toolName}</strong>
                  <p className="muted">Expires <time dateTime={approval.expiresAt}>{new Date(approval.expiresAt).toLocaleTimeString()}</time></p>
                  <details>
                    <summary>Tool arguments</summary>
                    <pre>{formatPlainText(approval.input)}</pre>
                  </details>
                  <div className="approval-actions">
                    <button type="button" disabled={responding} onClick={() => respondApproval(approval.approvalId, 'approve')}>Approve</button>
                    <button type="button" className="danger-button" disabled={responding} onClick={() => respondApproval(approval.approvalId, 'deny')}>Deny</button>
                  </div>
                </article>
              );
            })}
          </section>
        )}
      </main>

      <form className="composer" onSubmit={submit}>
        <label htmlFor="prompt" className="sr-only">Message Claude</label>
        <textarea
          ref={composerRef}
          id="prompt"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={workspaceId ? 'Message Claude…' : 'Waiting for a workspace…'}
          rows={2}
          maxLength={32768}
          disabled={!workspaceId}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" disabled={!workspaceId || !text.trim()} aria-label="Send message">
          Send
        </button>
        <span className="composer-hint">Ctrl/⌘ + Enter</span>
      </form>

      <footer className="app-footer">
        <Settings
          currentDeviceId={identity.device.id}
          onCurrentDeviceRevoked={onAuthFailure}
          onLogout={onAuthFailure}
        />
      </footer>
    </div>
  );
}

export function App() {
  const [preferences, setPreferences] = useState<Preferences>(loadPreferences);
  const [identity, setIdentity] = useState<PairingIdentity | null>(null);
  const [authState, setAuthState] = useState<'loading' | 'pairing' | 'ready'>('loading');
  const [bootError, setBootError] = useState<string | null>(null);

  const changePreferences = useCallback((patch: Partial<Preferences>) => {
    setPreferences((previous) => {
      const next = { ...previous, ...patch };
      savePreferences(next);
      return next;
    });
  }, []);

  useEffect(() => {
    let active = true;
    void getIdentity().then((currentIdentity) => {
      if (!active) return;
      setIdentity(currentIdentity);
      changePreferences({ daemonId: currentIdentity.daemonId });
      setAuthState('ready');
    }).catch((cause: unknown) => {
      if (!active) return;
      if (!(cause instanceof ApiError && cause.status === 401)) {
        setBootError(cause instanceof Error ? cause.message : 'Could not check pairing status');
      }
      setAuthState('pairing');
    });
    return () => { active = false; };
  }, [changePreferences]);

  const onPaired = useCallback((paired: PairingIdentity) => {
    setIdentity(paired);
    changePreferences({ daemonId: paired.daemonId, workspaceId: null, sessionId: null });
    setBootError(null);
    setAuthState('ready');
  }, [changePreferences]);

  const onAuthFailure = useCallback(() => {
    setIdentity(null);
    setPreferences(emptyPreferences);
    savePreferences(emptyPreferences);
    setAuthState('pairing');
  }, []);

  if (authState === 'loading') {
    return <main className="loading-page" role="status"><div className="brand-mark" aria-hidden="true">LC</div><p>Checking this device…</p></main>;
  }
  if (authState === 'pairing' || !identity) {
    return <PairingForm onPaired={onPaired} initialError={bootError} />;
  }
  return (
    <WorkspaceApp
      key={identity.daemonId}
      identity={identity}
      preferences={preferences}
      onPreferences={changePreferences}
      onAuthFailure={onAuthFailure}
    />
  );
}
