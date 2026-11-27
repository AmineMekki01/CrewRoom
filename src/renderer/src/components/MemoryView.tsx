import { useEffect, useMemo, useState } from 'react';
import type { HistoryHit, MemoryNote, NoteScope } from '../../../shared/types';
import { swarm } from '../api';

type Filter = 'all' | NoteScope;
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'project', label: 'This project' }, { key: 'character', label: 'Characters' }, { key: 'user', label: 'Your preferences' },
];
const KIND: Record<MemoryNote['kind'], string> = { work: 'Work', fix: 'Fix', decision: 'Decision', convention: 'Convention', preference: 'Preference', lesson: 'Lesson' };

const owner = (n: MemoryNote) => (n.scope === 'user' ? 'You' : n.scope === 'character' ? n.character : 'Project');
const day = (ms: number) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });

/** Where a note reached agents, in words: "Used in #11, #12 · 3 sessions" or "Not used yet". */
function usedText(u: NonNullable<MemoryNote['uses']>): string {
  if (!u.sessions) return 'Not used yet';
  const where = u.tickets.length ? `in ${u.tickets.slice(-4).map((t) => `#${t}`).join(', ')}${u.tickets.length > 4 ? '…' : ''} · ` : '';
  return `Used ${where}${u.sessions} session${u.sessions === 1 ? '' : 's'}`;
}

/** Where a note came from, in words: how it was made, on which ticket, and whether you edited it. */
export function noteOrigin(n: MemoryNote): string {
  const on = n.ticketId ? ` on #${n.ticketId}` : '';
  const how = n.origin === 'you' ? 'Added by you'
    : n.origin === 'meeting' ? 'Decided in a meeting'
      : n.origin === 'agent' ? `Saved by ${n.author ?? 'an agent'}${on}`
        : `Learned by Crewroom from the work${on}`;
  return n.editedAt ? `${how} · edited by you ${day(n.editedAt)}` : how;
}

export function NoteRow({ n, byId, onOpen, onChanged, hideOwner }: { n: MemoryNote; byId: Map<number, MemoryNote>; onOpen: (eventId: number) => void; onChanged: () => void; hideOwner?: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const replaced = n.supersededBy != null;
  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); setEditing(null); setError(null); } catch (e) { setError(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
    onChanged();
  };
  return (
    <li className={`memory-note${replaced ? ' replaced' : ''}`}>
      <span className={`kind kind-${n.kind}`}>{KIND[n.kind]}</span>
      <div className="memory-body">
        {editing != null ? (
          <div className="memory-edit">
            <textarea value={editing} onChange={(e) => setEditing(e.target.value)} rows={2} autoFocus aria-label="Note text" />
            <div className="row">
              <button className="primary" disabled={!editing.trim()} onClick={() => act(() => swarm.memoryUpdate(n.id, editing))}>Save</button>
              <button onClick={() => setEditing(null)}>Cancel</button>
            </div>
          </div>
        ) : <p>{n.text}</p>}
        {error && <div className="error-row" role="alert">{error}</div>}
        <div className="memory-meta">
          {!hideOwner && <span>{owner(n)}</span>}
          <span>{noteOrigin(n)}</span>
          {n.uses && <span className={n.uses.sessions ? '' : 'unused'} title={n.uses.lastAt ? `Last used ${day(n.uses.lastAt)}` : 'No agent has been given this note yet'}>{usedText(n.uses)}</span>}
          <span>{day(n.createdAt)}</span>
          {n.sources.length > 0 && <button className="linkish" onClick={() => onOpen(n.sources[0])}>See where it came from</button>}
          {replaced && <span>replaced by n{n.supersededBy}{byId.get(n.supersededBy!) ? '' : ' (deleted)'}</span>}
        </div>
      </div>
      {!replaced && editing == null && (
        <div className="memory-actions">
          <button onClick={() => setEditing(n.text)}>Edit</button>
          <button onClick={() => act(() => swarm.memoryDelete(n.id))}>Delete</button>
        </div>
      )}
    </li>
  );
}

/** Memory (spec §22): what the crew remembers, where each note came from, and the user's edits. */
export function MemoryView({ projectId, onOpenEvent }: { projectId: number; onOpenEvent: (eventId: number) => void }) {
  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [showReplaced, setShowReplaced] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ notes: MemoryNote[]; history: HistoryHit[] } | null>(null);

  const reload = () => { swarm.memoryList(projectId, true).then(setNotes); if (query.trim()) swarm.memorySearch(projectId, query).then(setFound); };
  useEffect(() => { swarm.memoryList(projectId, true).then(setNotes); }, [projectId]);
  useEffect(() => {
    if (!query.trim()) { setFound(null); return; }
    const t = setTimeout(() => swarm.memorySearch(projectId, query).then(setFound), 300);
    return () => clearTimeout(t);
  }, [projectId, query]);

  const byId = useMemo(() => new Map(notes.map((n) => [n.id, n])), [notes]);
  const shown = (found ? found.notes : notes)
    .filter((n) => filter === 'all' || n.scope === filter)
    .filter((n) => showReplaced || n.supersededBy == null);

  return (
    <div className="memory">
      <div className="board-head">
        <h1>Memory</h1>
        <input className="memory-search" type="search" placeholder="Search notes and history" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search memory" />
      </div>
      <div className="memory-filters" role="tablist">
        {FILTERS.map((f) => (
          <button key={f.key} role="tab" aria-selected={filter === f.key} className={filter === f.key ? 'on' : ''} onClick={() => setFilter(f.key)}>{f.label}</button>
        ))}
        <label className="note"><input type="checkbox" checked={showReplaced} onChange={(e) => setShowReplaced(e.target.checked)} /> Show replaced</label>
      </div>
      {!notes.length && !found ? (
        <div className="empty">Nothing remembered yet. Notes appear here after a ticket is merged.</div>
      ) : (
        <>
          {shown.length ? (
            <ul className="memory-list">{shown.map((n) => <NoteRow key={n.id} n={n} byId={byId} onOpen={onOpenEvent} onChanged={reload} />)}</ul>
          ) : <p className="note">No notes match.</p>}
          {found && found.history.length > 0 && (
            <>
              <h2 className="memory-h2">From history</h2>
              <ul className="memory-list">
                {found.history.map((h) => (
                  <li key={h.chunkId} className="memory-note history">
                    <span className="kind">{h.character}</span>
                    <div className="memory-body"><p>{h.text.replace(/\s+/g, ' ').slice(0, 280)}</p>
                      <div className="memory-meta"><button className="linkish" onClick={() => onOpenEvent(h.firstEvent)}>Open the conversation</button></div>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
