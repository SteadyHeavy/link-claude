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
