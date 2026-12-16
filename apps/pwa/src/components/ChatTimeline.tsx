import { formatPlainText } from '../payload';
import type { TimelineItem } from '../reducer';

function ToolCard({ item }: { item: Extract<TimelineItem, { type: 'tool' }> }) {
  const input = item.input !== undefined
    ? formatPlainText(item.input)
    : item.rawInput || 'No arguments received';
  return (
    <article className="tool-card" aria-label={`${item.toolName} tool call`}>
      <div className="tool-heading">
        <span className="tool-icon" aria-hidden="true">⌘</span>
        <strong>{item.toolName}</strong>
        {item.isError && <span className="error-badge">Error</span>}
      </div>
      <details>
        <summary>Arguments</summary>
        <pre>{input}</pre>
      </details>
      {item.hasResult && (
        <details>
          <summary>Result</summary>
          <pre>{formatPlainText(item.result)}</pre>
        </details>
      )}
      {item.diff !== undefined && (
        <details>
          <summary>Diff</summary>
          <pre className="diff">{item.diff}</pre>
        </details>
      )}
    </article>
  );
}

function TaskCard({ item }: { item: Extract<TimelineItem, { type: 'task' }> }) {
  const { state } = item;
  const active = state.status === 'pending' || state.status === 'running' || state.status === 'paused';
  return (
    <article className={`tool-card task-card${active ? ' task-active' : ''}`} aria-label={`${state.description ?? 'Agent task'}: ${state.status}`}>
      <div className="tool-heading">
        <span className="tool-icon" aria-hidden="true">◌</span>
        <strong>{state.description ?? state.subagentType ?? state.taskType ?? 'Agent task'}</strong>
        <span className={`task-status task-${state.status}`}>{state.status}</span>
      </div>
      <div className="task-meta">{state.background ? 'Background' : 'Foreground'}{state.subagentType ? ` · ${state.subagentType}` : ''}</div>
      {state.summary && <p className="task-summary">{state.summary}</p>}
      {state.error && state.error !== state.summary && <p className="error compact">{state.error}</p>}
    </article>
  );
}

export function ChatTimeline({ items }: { items: TimelineItem[] }) {
  if (items.length === 0) {
    return (
      <div className="empty-chat">
        <h2>Start a conversation</h2>
        <p className="muted">Choose a workspace, then send a prompt. New sessions appear after the daemon accepts your command.</p>
      </div>
    );
  }

  return (
    <div className="timeline" aria-label="Conversation" aria-live="polite" aria-relevant="additions text">
      {items.map((item) => {
        if (item.type === 'user') {
          return <article key={item.key} className="message user-message"><div>{item.text}</div></article>;
        }
        if (item.type === 'assistant') {
          return (
            <article key={item.key} className={`message assistant-message${item.complete ? '' : ' streaming'}`}>
              <span className="message-label">Claude{item.complete ? '' : ' · responding'}</span>
              <div>{item.text || '…'}</div>
            </article>
          );
        }
        if (item.type === 'tool') return <ToolCard key={item.key} item={item} />;
        if (item.type === 'task') return <TaskCard key={item.key} item={item} />;
        if (item.type === 'ack') {
          return (
            <p key={item.key} className="inline-notice error" role="status">
              Command {item.acknowledgement.status}{item.acknowledgement.error ? `: ${item.acknowledgement.error}` : ''}
            </p>
          );
        }
        return (
          <p key={item.key} className={`inline-notice${item.type === 'notice' ? '' : ' muted'}`}>
            {item.text}
          </p>
        );
      })}
    </div>
  );
}
