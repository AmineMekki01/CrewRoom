import type { Character, CharacterError, Meeting, Project, Session } from '../../../shared/types';
import type { AccountRow } from './SettingsView';
import type { ThemeChoice } from '../theme';
import type { View } from '../App';
import { Avatar } from './Avatar';

interface Props {
  projects: Project[];
  projectId: number | null;
  onProject: (id: number) => void;
  onAddProject: () => void;
  onRemoveProject: () => void;
  accounts: AccountRow[];
  onOpenAccounts: () => void;
  characters: Character[];
  characterErrors: CharacterError[];
  onOpenCharacters: () => void;
  sessions: Session[];
  sessionId: number | null;
  onSession: (id: number) => void;
  onNewSession: () => void;
  themeChoice: ThemeChoice;
  onCycleTheme: () => void;
  view: View;
  onBoard: () => void;
  onCharacter: (name: string) => void;
  meetings: Meeting[];
  meetingId: number | null;
  onMeeting: (id: number) => void;
  onNewMeeting: () => void;
  characterName: string | null;
  onMemory: () => void;
  openTickets: number;
}

const THEME_LABEL: Record<ThemeChoice, string> = { system: '◐ System', light: '☀ Light', night: '☾ Night' };

const fileName = (p: string) => p.split(/[\\/]/).pop();

export function Sidebar(p: Props) {
  return (
    <aside className="sidebar">
      <div className="brand">
        Crewroom
        <span className="brand-actions">
          <button className={`theme-switch ${p.view === 'settings' ? 'on' : ''}`} onClick={p.onOpenCharacters} title="Characters and accounts">Settings</button>
          <button className="theme-switch" onClick={p.onCycleTheme} title="Switch theme: System, Light, Night">{THEME_LABEL[p.themeChoice]}</button>
        </span>
      </div>
      <section>
        <h2>
          Project
          <span style={{ display: 'flex', gap: 4 }}>
            {p.projectId != null && <button onClick={p.onRemoveProject}>Remove</button>}
            <button onClick={p.onAddProject}>Add</button>
          </span>
        </h2>
        {p.projects.length ? (
          <select value={p.projectId ?? ''} onChange={(e) => p.onProject(Number(e.target.value))} aria-label="Project">
            {p.projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        ) : <div className="note">Add a project folder to start.</div>}
      </section>

      {p.projectId != null && (
        <section>
          <div className={`item ${p.view === 'board' || p.view === 'plan' || p.view === 'proposal' ? 'selected' : ''}`} onClick={p.onBoard}
            role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && p.onBoard()}>
            <span className="title">Board</span>
            <span className="note">{p.openTickets ? `${p.openTickets} open` : ''}</span>
          </div>
          <div className={`item ${p.view === 'memory' ? 'selected' : ''}`} onClick={p.onMemory}
            role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && p.onMemory()}>
            <span className="title">Memory</span>
          </div>
        </section>
      )}

      <section>
        <h2>Characters <button onClick={p.onOpenCharacters}>Manage</button></h2>
        {p.characters.map((c) => (
          <div key={c.name} className={`item ${p.characterName === c.name ? 'selected' : ''}`} title={c.unsupported ? `${c.tool} arrives in a later stage` : `${c.personality}\n\nClick to see their work and chat with them.`}
            role="button" tabIndex={0} onClick={() => p.projectId != null && !c.unsupported && p.onCharacter(c.name)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && p.projectId != null && !c.unsupported && p.onCharacter(c.name)}>
            <Avatar name={c.name} />
            <span className="title">{c.name}</span>
            <span className="note">{c.unsupported ? c.tool : c.roles.join(', ')}</span>
          </div>
        ))}
        {p.characterErrors.map((e) => (
          <div key={e.file} className="char-error">{fileName(e.file)}: {e.message}</div>
        ))}
      </section>

      <section>
        <h2>Meetings <button onClick={p.onNewMeeting} disabled={p.projectId == null}>New</button></h2>
        {p.meetings.slice(0, 8).map((m) => (
          <div key={m.id} className={`item ${m.id === p.meetingId ? 'selected' : ''}`} onClick={() => p.onMeeting(m.id)}
            role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && p.onMeeting(m.id)}>
            <span className={`dot ${m.status === 'ended' ? 'idle' : 'running'}`} title={m.status} />
            <span className="title">{m.title}</span>
            <span className="note">{m.participants.length} people</span>
          </div>
        ))}
      </section>

      <section>
        <h2>Sessions <button onClick={p.onNewSession} disabled={p.projectId == null}>New</button></h2>
        {p.sessions.filter((s) => s.role !== 'chat' && s.role !== 'meeting').map((s) => ( /* chats live on the character page */
          <div key={s.id} className={`item ${s.id === p.sessionId ? 'selected' : ''}`} onClick={() => p.onSession(s.id)}
            role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && p.onSession(s.id)}>
            <span className={`dot ${s.status}`} title={s.status} />
            <span className="title">{s.title}</span>
            <span className="note">{s.role === 'lead' ? `${s.character} · lead` : s.character}</span>
          </div>
        ))}
      </section>

      <section className="account">
        <h2>Accounts <button onClick={p.onOpenAccounts}>Manage</button></h2>
        {p.accounts.map((a) => {
          const used = Math.max(a.usage?.fiveHour ?? 0, a.usage?.weekly ?? 0);
          return (
            <div key={a.id} className={`account-mini ${a.enabled ? '' : 'off'}`} onClick={p.onOpenAccounts} role="button" tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && p.onOpenAccounts()} title={a.email ?? a.label}>
              <span className="title">{a.label}</span>
              <span className="usage-track mini"><span className={`usage-fill ${used >= a.cap ? 'bad' : used >= a.cap - 15 ? 'warn' : ''}`} style={{ width: `${used}%` }} /></span>
              <span className="note">{a.usage ? `${used}%` : a.enabled ? '' : 'off'}</span>
            </div>
          );
        })}
      </section>
    </aside>
  );
}
