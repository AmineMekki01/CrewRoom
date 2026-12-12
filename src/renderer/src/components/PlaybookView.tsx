import { useEffect, useState } from 'react';
import { SECTIONS, type PlaybookRevision } from '../../../shared/playbook';
import type { Repo } from '../../../shared/types';
import { ago } from '../../../shared/inboxView';
import { swarm } from '../api';
import { Markdown } from './Markdown';

const message = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * A project's playbook: how the crew sets it up, runs it and checks a change, written and kept up to date by the crew.
 * You can read it, edit any section, and see or restore earlier versions.
 */
export function PlaybookView({ projectId, repos }: { projectId: number; repos: Repo[] }) {
  const [current, setCurrent] = useState<PlaybookRevision[]>([]);
  const [open, setOpen] = useState(false);
  const several = repos.length > 1;
  // The page shown. One repo: its page is the whole playbook. Several: the project page (null) or one repo's.
  const [pick, setPick] = useState<number | null>(null);
  const page = !several ? repos[0].id : pick != null && repos.some((r) => r.id === pick) ? pick : null;
  useEffect(() => {
    const load = () => { swarm.playbookGet(projectId, page).then(setCurrent).catch(() => undefined); };
    load();
    return swarm.onPlaybook((id) => { if (id === projectId) load(); });
  }, [projectId, page]);
  const written = current.filter((c) => c.text);
  const last = [...current].sort((a, b) => b.at - a.at)[0];
  return (
    <div className="playbook">
      <button className="setting-row playbook-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <div className="grow">
          <b>Playbook</b>
          <div className="note">
            {written.length
              ? `How the crew sets up, runs and checks this project. Last changed by ${last.author} ${ago(last.at)}.`
              : 'Empty for now: the first agent to work here writes how to set up, run and check this project.'}
          </div>
        </div>
        <span className="note">{open ? 'Hide' : written.length ? `${written.length} of ${SECTIONS.length} sections` : 'Open'}</span>
      </button>
      {open && several && (
        <div className="playbook-pages">
          <div className="segmented" role="group" aria-label="Playbook page">
            <button className={page == null ? 'on' : ''} aria-pressed={page == null} onClick={() => setPick(null)}>Project</button>
            {repos.map((r) => <button key={r.id} className={page === r.id ? 'on' : ''} aria-pressed={page === r.id} onClick={() => setPick(r.id)}>{r.name}</button>)}
          </div>
          <span className="note">{page == null ? 'What spans repos: what each one is and how they fit together.' : `How to set up, run and check the ${repos.find((r) => r.id === page)!.name} repo.`}</span>
        </div>
      )}
      {/* A Start command belongs to a repo, so the project page has none. */}
      {open && SECTIONS.filter((s) => page != null || s.id !== 'start').map((s) => (
        <Section key={`${page}:${s.id}`} projectId={projectId} repoId={page} id={s.id} title={s.title} hint={s.hint} latest={current.find((c) => c.section === s.id)} />
      ))}
    </div>
  );
}

function Section({ projectId, repoId, id, title, hint, latest }: { projectId: number; repoId: number | null; id: string; title: string; hint: string; latest?: PlaybookRevision }) {
  // The latest version may be a cleared one: the section reads as empty, but its history stays reachable.
  const now = latest?.text ? latest : undefined;
  const [editing, setEditing] = useState<string | null>(null);
  const [base, setBase] = useState<number | null>(null);
  const [history, setHistory] = useState<PlaybookRevision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); setError(null); return true; } catch (e) { setError(message(e)); return false; } };
  const showHistory = async () => {
    if (history) return setHistory(null);
    await act(async () => setHistory(await swarm.playbookHistory(projectId, id, repoId)));
  };
  // A change made elsewhere (an agent, a restore) while the history is open: show the new list.
  useEffect(() => { if (history) void swarm.playbookHistory(projectId, id, repoId).then(setHistory).catch(() => undefined); }, [latest?.id]);
  const edit = () => { setBase(latest?.id ?? null); setEditing(now?.text ?? ''); };
  return (
    <section className={`playbook-section ${now || editing != null ? '' : 'unwritten'}`}>
      <div className="playbook-section-head">
        <b>{title}</b>
        {!now && editing == null && <span className="note">{hint}</span>}
        {latest && now && <span className="note">{latest.author === 'you' ? 'You' : latest.author} · {ago(latest.at)}{latest.reason ? ` · ${latest.reason}` : ''}</span>}
        <span className="grow" />
        {editing == null && <button className="ibx-link" onClick={edit}>{now ? 'Edit' : 'Write it'}</button>}
        {latest && editing == null && <button className="ibx-link" aria-expanded={!!history} onClick={() => void showHistory()}>{history ? 'Hide history' : 'History'}</button>}
      </div>
      {editing != null ? (
        <form className="playbook-edit" onSubmit={async (e) => { e.preventDefault(); if (await act(() => swarm.playbookUpdate(projectId, id, editing, base, repoId))) { setEditing(null); setHistory(null); } }}>
          <textarea value={editing} onChange={(e) => setEditing(e.target.value)} rows={Math.max(4, Math.min(16, editing.split('\n').length + 1))} autoFocus aria-label={title} placeholder={hint} />
          <div className="row-actions"><button type="submit" className="primary">Save</button><button type="button" onClick={() => setEditing(null)}>Cancel</button></div>
        </form>
      ) : now ? <div className="playbook-text"><Markdown text={now.text} /></div> : null}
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
