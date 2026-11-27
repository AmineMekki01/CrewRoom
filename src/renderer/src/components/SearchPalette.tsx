import { useEffect, useMemo, useRef, useState } from 'react';
import type { Character, HistoryHit, Meeting, MemoryNote, Project, Session, Ticket } from '../../../shared/types';
import { searchLocal, type SearchResult } from '../../../shared/search';
import { Icon } from './Icon';
import { swarm } from '../api';

type Item =
  | (SearchResult & { group: string })
  | { kind: 'note'; id: number; title: string; detail: string; group: string; note: MemoryNote }
  | { kind: 'history'; id: number; title: string; detail: string; group: string; hit: HistoryHit };

const GROUP: Record<string, string> = { ticket: 'Tickets', character: 'Crew', session: 'Sessions', meeting: 'Meetings' };
const ICON: Record<Item['kind'], string> = { ticket: 'board', character: 'crew', session: 'activity', meeting: 'meetings', note: 'memory', history: 'chat' };

/**
 * ⌘K: one box to find anything in the project: tickets (by number or words), the crew, sessions, meetings, what the
 * crew remembers and past conversations. Arrows move, Enter opens, Escape closes.
 */
export function SearchPalette({ projectId, projects, tickets, characters, sessions, meetings, onClose, onOpen }: {
  projectId: number; projects: Project[]; tickets: Ticket[]; characters: Character[]; sessions: Session[]; meetings: Meeting[];
  onClose: () => void; onOpen: (item: Item) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  // Ticket numbers are unique across projects: tickets of the other projects are found too.
  const [elsewhere, setElsewhere] = useState<(Ticket & { project: string })[]>([]);
  useEffect(() => {
    const others = projects.filter((p) => p.id !== projectId);
    Promise.all(others.map((p) => swarm.listTickets(p.id).then((ts) => ts.map((t) => ({ ...t, project: p.name })))))
      .then((l) => setElsewhere(l.flat())).catch(() => undefined);
  }, [projects, projectId]);
  const [memory, setMemory] = useState<{ notes: MemoryNote[]; history: HistoryHit[] }>({ notes: [], history: [] });
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => back?.focus?.();
  }, []);
  // Memory and past conversations are searched by meaning in the main process, a moment after typing stops.
  useEffect(() => {
    if (q.trim().length < 2) { setMemory({ notes: [], history: [] }); return; }
    let live = true;
    const t = setTimeout(() => { swarm.memorySearch(projectId, q).then((r) => { if (live) setMemory(r); }).catch(() => undefined); }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, projectId]);
  const items = useMemo<Item[]>(() => {
    const local = searchLocal(q, {
      tickets: [...tickets, ...elsewhere], characters: characters.filter((c) => !c.unsupported),
      sessions: sessions.filter((s) => s.role !== 'chat' && s.role !== 'meeting'), meetings,
    }).map((r) => ({ ...r, group: GROUP[r.kind] }));
    const groups = ['Tickets', 'Crew', 'Sessions', 'Meetings'].flatMap((g) => local.filter((r) => r.group === g).slice(0, 5));
    return [
      ...groups,
      ...memory.notes.slice(0, 5).map((n) => ({ kind: 'note' as const, id: n.id, title: n.text, detail: n.scope === 'character' ? `${n.character} · ${n.kind}` : n.kind, group: 'Memory', note: n })),
      ...memory.history.slice(0, 5).map((h) => ({ kind: 'history' as const, id: h.chunkId, title: h.text.replace(/\s+/g, ' ').slice(0, 140), detail: h.character, group: 'Conversations', hit: h })),
    ];
  }, [q, tickets, elsewhere, characters, sessions, meetings, memory]);
  useEffect(() => setActive(0), [q]);
  const open = (i: Item) => { onOpen(i); onClose(); };
  return (
    <dialog ref={ref} className="search-palette" aria-label="Search" onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="search-box">
        <Icon name="search" size={18} />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tickets, crew, sessions, meetings, memory…" aria-label="Search"
          role="combobox" aria-expanded={items.length > 0} aria-controls="search-results" aria-activedescendant={items[active] ? `sr-${active}` : undefined}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, items.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            if (e.key === 'Enter' && items[active]) { e.preventDefault(); open(items[active]); }
          }} />
        <kbd>esc</kbd>
      </div>
      <ul id="search-results" className="search-results" role="listbox">
        {q.trim() && !items.length && <li className="search-empty">Nothing found for “{q.trim()}”.</li>}
        {!q.trim() && <li className="search-empty">Type a ticket number like #12, a name, or a few words.</li>}
        {items.map((it, i) => (
          <li key={`${it.kind}-${it.id}`}>
            {(i === 0 || items[i - 1].group !== it.group) && <div className="search-group">{it.group}</div>}
            <button id={`sr-${i}`} role="option" aria-selected={i === active} className={`search-item ${i === active ? 'on' : ''}`}
              onMouseEnter={() => setActive(i)} onClick={() => open(it)}>
              <Icon name={ICON[it.kind]} size={16} />
              <span className="search-title">{it.title}</span>
              <span className="note">{it.detail}</span>
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}

export type SearchItem = Item;
