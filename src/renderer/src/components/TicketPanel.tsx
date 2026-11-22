import { useEffect, useState } from 'react';
import type { Character, Session, Ticket } from '../../../shared/types';
import { swarm } from '../api';
import { Markdown } from './Markdown';

type Patch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee'>>;

/** One ticket: read it, edit it while planned, merge it when ready, jump to its session. */
export function TicketPanel(p: {
  ticket: Ticket;
  session?: Session;
  characters: Character[];
  onSave: (patch: Patch) => void;
  onDelete: () => void;
  onMerge: () => void;
  onRetry: (note: string) => void;
  onAbandon: () => void;
  onOpenSession: (id: number) => void;
  githubRepo: string | null;
  onCheckGitHub: () => void;
  onClose: () => void;
}) {
  const t = p.ticket;
  const [draft, setDraft] = useState({ title: t.title, spec: t.spec, acceptance: t.acceptance.join('\n'), assignee: t.assignee });
  useEffect(() => setDraft({ title: t.title, spec: t.spec, acceptance: t.acceptance.join('\n'), assignee: t.assignee }), [t]);
  const devs = p.characters.filter((c) => c.roles.includes('dev') && !c.unsupported);
  const [retryNote, setRetryNote] = useState('');
  const changed = draft.title !== t.title || draft.spec !== t.spec || draft.acceptance !== t.acceptance.join('\n') || draft.assignee !== t.assignee;

  return (
    <aside className="ticket-panel">
      <div className="panel-head">
        <span className="tid">#{t.id}</span>
        <span className="note">{t.status.replaceAll('_', ' ')}</span>
        <button className="linkish" onClick={p.onClose} aria-label="Close">Close</button>
      </div>

      {t.status === 'planned' ? (
        <div className="ticket-form">
          <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} aria-label="Title" />
          <label className="field">Assignee
            <select value={draft.assignee} onChange={(e) => setDraft({ ...draft, assignee: e.target.value })}>
              {devs.map((c) => <option key={c.name}>{c.name}</option>)}
            </select>
          </label>
          <label className="field">What to build
            <textarea rows={8} value={draft.spec} onChange={(e) => setDraft({ ...draft, spec: e.target.value })} />
          </label>
          <label className="field">Acceptance criteria (one per line)
            <textarea rows={5} value={draft.acceptance} onChange={(e) => setDraft({ ...draft, acceptance: e.target.value })} />
          </label>
          <div className="row-actions">
            <button className="primary" disabled={!changed || !draft.title.trim()} onClick={() => p.onSave({
              title: draft.title.trim(), spec: draft.spec, assignee: draft.assignee,
              acceptance: draft.acceptance.split('\n').map((x) => x.trim()).filter(Boolean),
            })}>Save</button>
            <button onClick={p.onDelete}>Delete ticket</button>
          </div>
        </div>
      ) : (
        <div className="ticket-read">
          <h2>{t.title}</h2>
          <div className="note">{t.assignee}{t.branch ? ` · ${t.branch}` : ''}{t.port ? ` · port ${t.port}` : ''}</div>
          {(t.reviewer || t.qa) && <div className="note">Review: {t.reviewer ?? 'nobody'} · QA: {t.qa ?? 'nobody'}</div>}
          {p.githubRepo && (t.issue || t.pr) && (
            <div className="row-actions">
              {t.issue ? <button className="linkish" onClick={() => swarm.openExternal(`https://github.com/${p.githubRepo}/issues/${t.issue}`)}>Issue #{t.issue}</button> : null}
              {t.pr ? <button className="linkish" onClick={() => swarm.openExternal(`https://github.com/${p.githubRepo}/pull/${t.pr}`)}>PR #{t.pr}</button> : null}
              {t.pr ? <button className="linkish" onClick={p.onCheckGitHub}>Check GitHub</button> : null}
            </div>
          )}
          {t.verdicts.length > 0 && (
            <div className="verdicts">
              {t.verdicts.map((v) => (
                <div key={v.at} className={`verdict ${v.ok ? 'ok' : 'bad'}`}>
                  <div className="verdict-head">{v.step === 'review' ? '🔍 Review' : '🧪 QA'} by {v.by}: {v.ok ? '✅ approved' : '❌ changes needed'}{v.scenarios ? ` (${v.scenarios.passed}/${v.scenarios.total} scenarios)` : ''}</div>
                  {v.notes && <Markdown text={v.notes} />}
                </div>
              ))}
            </div>
          )}
          {t.notes && <div className={`callout small ${t.status === 'blocked' ? 'bad' : ''}`}><Markdown text={t.notes} /></div>}
          <Markdown text={t.spec} />
          <h3>Acceptance criteria</h3>
          <ul className="checklist">{t.acceptance.map((a) => <li key={a}>{a}</li>)}</ul>
          {t.dependsOn.length > 0 && <div className="note">Depends on {t.dependsOn.map((d) => `#${d}`).join(', ')}</div>}
          {t.status === 'blocked' && (
            <label className="field">A note for {t.assignee} (optional)
              <textarea rows={2} value={retryNote} onChange={(e) => setRetryNote(e.target.value)} placeholder="e.g. the answer to what blocked them" />
            </label>
          )}
          <div className="row-actions">
            {((p.githubRepo && t.status === 'ready_to_merge') || (!p.githubRepo && t.status === 'in_review')) && <button className="primary" onClick={p.onMerge}>Merge</button>}
            {t.status === 'blocked' && <button className="primary" onClick={() => { p.onRetry(retryNote); setRetryNote(''); }}>Retry</button>}
            {p.session && <button onClick={() => p.onOpenSession(p.session!.id)}>Open session</button>}
            {t.status !== 'merged' && <button className="linkish" onClick={p.onAbandon}>Abandon</button>}
          </div>
        </div>
      )}
    </aside>
  );
}
