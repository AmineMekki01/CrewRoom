import { useState } from 'react';
import type { InboxItem } from '../../../shared/types';
import { ago, inboxSections } from '../../../shared/inboxView';
import { Icon } from './Icon';

/** Each kind's name, icon and main action, in the user's words. */
const KIND: Record<InboxItem['kind'], { label: string; icon: string; action: string }> = {
  question: { label: 'Question', icon: 'question', action: 'Open ticket' },
  permission: { label: 'Permission', icon: 'shield', action: 'Open session' },
  review: { label: 'Ready to merge', icon: 'check', action: 'Open ticket' },
  plan: { label: 'Plan to approve', icon: 'list', action: 'Review plan' },
  proposal: { label: 'New ideas', icon: 'bulb', action: 'Review ideas' },
  alert: { label: 'Needs a look', icon: 'alert', action: 'Open' },
  memory: { label: 'Learned', icon: 'memory', action: 'See what they learned' },
  playbook: { label: 'Playbook changed', icon: 'list', action: 'See the playbook' },
  meeting: { label: 'Meeting wrapped up', icon: 'meetings', action: 'See the outcome' },
  stuck: { label: 'Looks stuck', icon: 'alert', action: 'Open session' },
  resumed: { label: 'Picked back up', icon: 'activity', action: 'Pause all' },
};

export function Answer({ item, onAnswer }: { item: InboxItem; onAnswer: (a: string) => void }) {
  const [text, setText] = useState('');
  return (
    <div className="ibx-answer">
      {item.options && <div className="ibx-options">{item.options.map((o) => <button key={o} onClick={() => onAnswer(o)}>{o}</button>)}</div>}
      <form className="ibx-reply" onSubmit={(e) => { e.preventDefault(); if (text.trim()) onAnswer(text.trim()); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={item.kind === 'stuck' ? 'Or tell them what to try instead' : item.options ? 'Or write your own answer' : 'Your answer'} aria-label="Answer" />
        <button type="submit" className="primary" disabled={!text.trim()}>Send</button>
      </form>
    </div>
  );
}

/** What needs you, most urgent first; then updates (what the crew learned), which you can clear. */
export function Inbox(p: {
  items: InboxItem[];
  onAnswer: (id: number, answer: string) => void;
  onDismiss: (id: number) => void;
  onResume: (id: number) => void;
  onAlways: (requestId: string) => void;
  onPauseResumed: (itemId: number) => void;
  onPermission: (requestId: string, d: 'allow' | 'deny') => void;
  onOpen: (item: InboxItem) => void;
  /** Home: merge a ready ticket without opening its project. */
  onMerge?: (item: InboxItem) => void;
  /** Home: one list per project under its own heading, so no "Needs you" title and no empty state. */
  bare?: boolean;
}) {
  const { needsYou, updates } = inboxSections(p.items);
  if (!p.items.length && !p.bare) {
    return (
      <div className="ibx-empty">
        <Icon name="check" size={28} />
        <b>You're all caught up</b>
        <span className="note">Questions, plans to approve and work ready to merge show up here.</span>
      </div>
    );
  }
  const canOpen = (i: InboxItem) => !!i.ticketId || i.sessionIds.length > 0 || i.kind === 'plan' || i.kind === 'proposal';
  return (
    <div className={p.bare ? 'ibx bare' : 'ibx'}>
      {needsYou.length > 0 && !p.bare && <div className="ibx-section"><span>Needs you</span><span className="ibx-count">{needsYou.length}</span></div>}
      {needsYou.map((i) => {
        const k = KIND[i.kind];
        return (
          <article key={i.id} className={`ibx-card ibx-${i.kind}`}>
            <span className="ibx-icon" aria-hidden><Icon name={k.icon} size={16} /></span>
            <div className="ibx-body">
              <div className="ibx-head">
                <b>{k.label}</b>{i.ticketId ? <span className="ibx-ticket">#{i.ticketId}</span> : null}
                <span className="ibx-time">{ago(i.createdAt)}</span>
              </div>
              <p className="ibx-text">{i.text}</p>
              {(i.kind === 'question' || i.kind === 'stuck') && <Answer item={i} onAnswer={(a) => p.onAnswer(i.id, a)} />}
              <div className="ibx-actions">
                {i.kind === 'permission' && i.requestId && <>
                  <button className="primary" onClick={() => p.onPermission(i.requestId!, 'allow')}>Allow</button>
                  {i.options?.[0] && <button title="Allowed on its own next time, for this project (Settings › Projects › Safety lists your rules)" onClick={() => p.onAlways(i.requestId!)}>{i.options[0]}</button>}
                  <button onClick={() => p.onPermission(i.requestId!, 'deny')}>Deny</button>
                </>}
                {i.kind === 'alert' && i.sessionIds.length > 1 && <button className="primary" onClick={() => p.onResume(i.id)}>Resume both</button>}
                {i.kind === 'review' && i.ticketId != null && p.onMerge && <button className="primary" onClick={() => p.onMerge!(i)}>Merge</button>}
                {canOpen(i) && <button className={(i.kind === 'review' && !p.onMerge) || i.kind === 'plan' || i.kind === 'proposal' ? 'primary' : ''} onClick={() => p.onOpen(i)}>{k.action}</button>}
                {(i.kind === 'alert' || i.kind === 'question') && <button className="ibx-link" onClick={() => p.onDismiss(i.id)}>Dismiss</button>}
              </div>
            </div>
          </article>
        );
      })}
      {updates.length > 0 && (
        <div className="ibx-section">
          <span>Updates</span><span className="ibx-count">{updates.length}</span>
          <button className="ibx-link" onClick={() => updates.forEach((u) => p.onDismiss(u.id))}>Clear all</button>
        </div>
      )}
      {updates.map((i) => (
        <article key={i.id} className="ibx-update">
          <span className="ibx-icon small" aria-hidden><Icon name={KIND[i.kind].icon} size={14} /></span>
          <div className="ibx-body">
            <p className="ibx-text">{i.text}</p>
            <div className="ibx-meta">
              <span className="ibx-time">{ago(i.createdAt)}</span>
              <button className="ibx-link" onClick={() => (i.kind === 'resumed' ? p.onPauseResumed(i.id) : p.onOpen(i))}>{KIND[i.kind].action}</button>
            </div>
          </div>
          <button className="icon-button small" onClick={() => p.onDismiss(i.id)} aria-label="Clear this update" title="Clear"><Icon name="close" size={14} /></button>
        </article>
      ))}
    </div>
  );
}
