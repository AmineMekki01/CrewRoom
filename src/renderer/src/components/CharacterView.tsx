import { useEffect, useRef, useState } from 'react';
import type { Character, MemoryNote, PermissionRequest, Project, Role, Session, StoredEvent, TimelineItem } from '../../../shared/types';
import { NoteRow } from './MemoryView';
import { Avatar } from './Avatar';
import { SessionView } from './SessionView';
import { Composer } from './Composer';
import { CharacterForm, draftOf, modelName, useModels, type AccountRow } from './SettingsView';
import { NewCharacterDialog } from './CrewView';
import { Icon } from './Icon';
import type { CrewStatus } from '../../../shared/crew';
import { swarm } from '../api';

const ROLE: Record<TimelineItem['role'], string> = { dev: 'built', reviewer: 'reviewed', qa: 'tested', designer: 'designed' };
const STATUS: Record<string, string> = {
  approved: 'queued', in_design: 'in design', in_progress: 'in progress', in_review: 'in review', in_design_check: 'in design check', in_qa: 'in QA', ready_to_merge: 'ready to merge',
  changes_needed: 'changes needed', blocked: 'blocked', merged: 'merged',
};
const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });

/** A character (spec §25): their work, a chat with them, what they remember, and their settings, as tabs. */
export type CharacterTab = 'work' | 'chat' | 'memory' | 'settings';
export function CharacterView({ project, character, characters, status, accounts, tab, onTab, chat, events, permissions, onOpenSession, onOpenTicket, onStartChat, onOpenEvent, onOpenMemory, onBack, onSaved, onDeleted }: {
  project: Project; character: Character; characters: Character[]; status: CrewStatus | undefined; accounts: AccountRow[];
  tab: CharacterTab; onTab: (t: CharacterTab) => void;
  chat: Session | undefined; events: StoredEvent[]; permissions: PermissionRequest[];
  onOpenSession: (id: number) => void; onOpenTicket: (id: number) => void; onStartChat: (text: string) => void;
  onOpenEvent: (eventId: number) => void; onOpenMemory: () => void; onBack: () => void;
  onSaved: (name: string) => void; onDeleted: () => void;
}) {
  const models = useModels();
  const [data, setData] = useState<{ items: TimelineItem[]; running: { sessionId: number; title: string; role: Role }[] }>({ items: [], running: [] });
  const [duplicating, setDuplicating] = useState(false);
  useEffect(() => {
    const load = () => swarm.characterTimeline(project.id, character.name).then(setData);
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [project.id, character.name]);
  const TABS: { id: CharacterTab; label: string }[] = [{ id: 'work', label: 'Work' }, { id: 'chat', label: 'Chat' }, { id: 'memory', label: 'Memory' }, { id: 'settings', label: 'Settings' }];

  return (
    <div className="character">
      <div className="character-top">
        <button className="back" onClick={onBack}><Icon name="back" size={16} /> Crew</button>
        <div className="character-head">
          <span className="avatar-lg"><Avatar name={character.name} /></span>
          <div className="grow">
            <h1>{character.name}</h1>
            <div className="note">{character.roles.join(', ')} · {{ 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }[character.tool]}{character.model ? ` ${modelName(models[character.tool], character.model)}` : ''}</div>
          </div>
          <span className="status-pill"><span className={`dot ${status?.state ?? 'idle'}`} aria-hidden />{status?.doing ?? 'Free'}</span>
          {tab !== 'chat' && <button onClick={() => onTab('chat')}>Message {character.name}</button>}
        </div>
        <div className="tabs-line" role="tablist">
          {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => onTab(t.id)}>{t.label}</button>)}
        </div>
      </div>
      <div className="character-body">
        {tab === 'work' && (
          <div className="page-narrow">
            {data.running.length > 0 && (
              <section>
                <h2 className="section-h">Working now</h2>
                {data.running.map((r) => (
                  <button key={r.sessionId} className="timeline-row live" onClick={() => onOpenSession(r.sessionId)}>
                    <span className="dot running" /> <span className="t">{r.title}</span>
                  </button>
                ))}
              </section>
            )}
            <section>
              <h2 className="section-h">Tickets</h2>
              {data.items.length === 0 && <p className="note">No tickets yet in {project.name}.</p>}
              {data.items.map((i) => (
                <button key={`${i.ticketId}-${i.role}`} className="timeline-row" onClick={() => onOpenTicket(i.ticketId)}>
                  <span className="t">#{i.ticketId} {i.title}</span>
                  <span className="note">{ROLE[i.role]} · {STATUS[i.status] ?? i.status}{i.pr ? ` · PR ${i.pr}` : ''} · {day(i.updatedAt)}</span>
                  {i.result && <span className={`note result ${/approved|QA (\d+)\/\1/.test(i.result) ? 'ok' : ''}`}>{i.result}</span>}
                </button>
              ))}
            </section>
          </div>
        )}
        {tab === 'chat' && (
          <div className="character-chat">
            {chat ? <SessionView session={chat} events={events} permissions={permissions} takenOver={false} onTakeOver={() => undefined} hideTakeOver />
              : (
                <div className="chat-empty">
                  <div className="empty">Ask what {character.name} worked on, or talk through an idea. They only read here; agreed work becomes a ticket for you to approve.</div>
                  <div className="chat-start"><Composer running={false} placeholder={`Message ${character.name} (Enter to send)`} onSend={onStartChat} /></div>
                </div>
              )}
          </div>
        )}
        {tab === 'memory' && <div className="page-narrow"><CharacterMemory key={character.name} name={character.name} project={project} onOpenEvent={onOpenEvent} onOpenMemory={onOpenMemory} /></div>}
        {tab === 'settings' && (
          <div className="page-narrow">
            <div className="settings-detail">
              <CharacterForm key={character.name} original={character} initial={draftOf(character, accounts)} accounts={accounts}
                onSaved={onSaved} onDeleted={onDeleted} onDuplicate={() => setDuplicating(true)} />
            </div>
          </div>
        )}
      </div>
      {duplicating && <NewCharacterDialog characters={characters} copyOf={character} copyAccount={draftOf(character, accounts).account} onClose={() => setDuplicating(false)} onCreated={(n) => { setDuplicating(false); onSaved(n); }} />}
    </div>
  );
}

/** What a character remembers (spec §22): their own notes, where each came from, editable; and what else they read. */
function CharacterMemory({ name, project, onOpenEvent, onOpenMemory }: { name: string; project: Project; onOpenEvent: (eventId: number) => void; onOpenMemory: () => void }) {
  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<'lesson' | 'convention'>('lesson');
  const [error, setError] = useState<string | null>(null);
  // Kept fresh while the page is open (the crew learns after each merge); a late answer never lands on the wrong page.
  const alive = useRef(true);
  const load = () => { swarm.memoryCharacter(name).then((n) => { if (alive.current) setNotes(n); }).catch(() => undefined); };
  useEffect(() => {
    alive.current = true;
    load();
    const t = setInterval(load, 15_000);
    return () => { alive.current = false; clearInterval(t); };
  }, [name]);
  const add = async () => {
    try { await swarm.memoryAdd({ character: name, kind, text }); setText(''); setAdding(false); setError(null); load(); }
    catch (e) { setError(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  };
  return (
    <section>
      <h2 className="section-h">What {name} remembers</h2>
      {notes.length === 0 && <p className="note">Nothing yet. Lessons from their work appear here after a ticket is merged.</p>}
      <ul className="memory-list">
        {notes.map((n) => <NoteRow key={n.id} n={n} byId={new Map()} onOpen={onOpenEvent} onChanged={load} hideOwner />)}
      </ul>
      {adding ? (
        <form className="memory-edit" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} autoFocus aria-label="Note for this character"
            placeholder={`One fact for ${name}, e.g. Run the app before saying a ticket is done.`} />
          <div className="row">
            <select value={kind} onChange={(e) => setKind(e.target.value as 'lesson' | 'convention')} aria-label="Kind of note">
              <option value="lesson">Lesson</option>
              <option value="convention">Convention</option>
            </select>
            <button type="submit" className="primary" disabled={!text.trim()}>Add</button>
            <button type="button" onClick={() => { setAdding(false); setError(null); }}>Cancel</button>
          </div>
          {error && <div className="error-row" role="alert">{error}</div>}
        </form>
      ) : <button className="linkish" onClick={() => setAdding(true)}>+ Add a note for {name}</button>}
      <p className="note">These notes follow {name} in every project. Notes you add or edit are yours: Crewroom and the agents never change them. {name} also reads {project.name}'s notes and your preferences: <button className="linkish" onClick={onOpenMemory}>see Memory</button>.</p>
    </section>
  );
}
