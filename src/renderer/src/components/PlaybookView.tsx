import { useEffect, useState } from 'react';
import { SECTIONS, type PlaybookRevision } from '../../../shared/playbook';
import { ago } from '../../../shared/inboxView';
import { swarm } from '../api';

const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * A project's playbook: how the crew sets it up, runs it and checks a change, written and kept up to date by the crew.
 * You can read it, edit any section, and see or restore earlier versions.
 */
export function PlaybookView({ projectId }: { projectId: number }) {
  const [current, setCurrent] = useState<PlaybookRevision[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const load = () => { swarm.playbookGet(projectId).then(setCurrent).catch(() => undefined); };
    load();
    return swarm.onPlaybook((id) => { if (id === projectId) load(); });
  }, [projectId]);
  const last = [...current].sort((a, b) => b.at - a.at)[0];
  return (
    <div className="playbook">
      <button className="setting-row playbook-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <div className="grow">
          <b>Playbook</b>
          <div className="note">
            {current.length
              ? `How the crew sets up, runs and checks this project. Last changed by ${last.author === 'you' ? 'you' : last.author} ${ago(last.at)}.`
              : 'Empty for now: the first agent to work here writes how to set up, run and check this project.'}
          </div>
        </div>
        <span className="note">{open ? 'Hide' : current.length ? `${current.length} of ${SECTIONS.length} sections` : 'Open'}</span>
      </button>
      {open && SECTIONS.map((s) => (
        <Section key={s.id} projectId={projectId} id={s.id} title={s.title} hint={s.hint} now={current.find((c) => c.section === s.id)} />
      ))}
    </div>
  );
}

function Section({ projectId, id, title, hint, now }: { projectId: number; id: string; title: string; hint: string; now?: PlaybookRevision }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [history, setHistory] = useState<PlaybookRevision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setError(null); return true; } catch (e) { setError(message(e)); return false; } };
  const showHistory = async () => {
    if (history) return setHistory(null);
    await act(async () => setHistory(await swarm.playbookHistory(projectId, id)));
  };
  return (
    <section className="playbook-section">
      <div className="playbook-section-head">
        <b>{title}</b>
        {now && <span className="note">{now.author === 'you' ? 'You' : now.author} · {ago(now.at)}{now.reason ? ` · ${now.reason}` : ''}</span>}
        <span className="grow" />
        {editing == null && <button className="ibx-link" onClick={() => setEditing(now?.text ?? '')}>{now ? 'Edit' : 'Write it'}</button>}
        {now && editing == null && <button className="ibx-link" aria-expanded={!!history} onClick={() => void showHistory()}>{history ? 'Hide history' : 'History'}</button>}
      </div>
      {editing != null ? (
        <form className="playbook-edit" onSubmit={async (e) => { e.preventDefault(); if (await act(() => swarm.playbookUpdate(projectId, id, editing))) { setEditing(null); setHistory(null); } }}>
          <textarea value={editing} onChange={(e) => setEditing(e.target.value)} rows={Math.max(4, Math.min(16, editing.split('\n').length + 1))} autoFocus aria-label={title} placeholder={hint} />
          <div className="row-actions"><button type="submit" className="primary">Save</button><button type="button" onClick={() => setEditing(null)}>Cancel</button></div>
        </form>
      ) : now ? <pre className="playbook-text">{now.text}</pre> : <p className="note playbook-empty">{hint}</p>}
      {error && <div className="error-row" role="alert">{error}</div>}
      {history && (
        <ol className="playbook-history">
          {history.map((h, i) => (
            <li key={h.id}>
              <div className="playbook-section-head">
                <span>{h.author === 'you' ? 'You' : h.author} · {ago(h.at)}{h.reason ? ` · ${h.reason}` : ''}</span>
                <span className="grow" />
                {i === 0 ? <span className="note">in use</span>
                  : <button className="ibx-link" onClick={() => void act(async () => { await swarm.playbookRestore(projectId, h.id); setHistory(null); })}>Restore</button>}
              </div>
              <pre className="playbook-text old">{h.text}</pre>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
