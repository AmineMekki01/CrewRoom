import { useState } from 'react';
import type { InboxItem } from '../../../shared/types';

const LABEL: Record<InboxItem['kind'], string> = { question: 'Question', alert: 'Alert', plan: 'Plan', proposal: 'Ideas', review: 'Ready to merge', permission: 'Permission', memory: 'Learned' };

function Answer({ item, onAnswer }: { item: InboxItem; onAnswer: (a: string) => void }) {
  const [text, setText] = useState('');
  return (
    <div className="inbox-answer">
      {item.options?.map((o) => <button key={o} onClick={() => onAnswer(o)}>{o}</button>)}
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder={item.options ? 'Or write an answer' : 'Your answer'}
        onKeyDown={(e) => e.key === 'Enter' && text.trim() && onAnswer(text.trim())} aria-label="Answer" />
      <button className="primary" disabled={!text.trim()} onClick={() => onAnswer(text.trim())}>Answer</button>
    </div>
  );
}

/** What needs you, newest first. */
export function Inbox(p: {
  items: InboxItem[];
  onAnswer: (id: number, answer: string) => void;
  onDismiss: (id: number) => void;
  onResume: (id: number) => void;
  onPermission: (requestId: string, d: 'allow' | 'deny') => void;
  onOpen: (item: InboxItem) => void;
}) {
  if (!p.items.length) return <div className="note pad">Nothing needs you right now.</div>;
  return (
    <div className="inbox">
      {p.items.map((i) => (
        <div key={i.id} className={`inbox-item ${i.kind}`}>
          <div className="chat-meta"><span className={`tag ${i.kind}`}>{LABEL[i.kind]}</span>{i.ticketId ? <span className="tid">#{i.ticketId}</span> : null}</div>
          <div className="inbox-text">{i.text}</div>
          {i.kind === 'question' && <Answer item={i} onAnswer={(a) => p.onAnswer(i.id, a)} />}
          <div className="row-actions">
            {i.kind === 'permission' && i.requestId && <>
              <button className="primary" onClick={() => p.onPermission(i.requestId!, 'allow')}>Allow</button>
              <button onClick={() => p.onPermission(i.requestId!, 'deny')}>Deny</button>
            </>}
            {i.kind === 'alert' && i.sessionIds.length > 1 && <button className="primary" onClick={() => p.onResume(i.id)}>Resume both</button>}
            {(i.ticketId || i.sessionIds.length > 0 || i.kind === 'plan') && <button onClick={() => p.onOpen(i)}>Open</button>}
            {(i.kind === 'alert' || i.kind === 'question') && <button className="linkish" onClick={() => p.onDismiss(i.id)}>Dismiss</button>}
          </div>
        </div>
      ))}
    </div>
  );
}
