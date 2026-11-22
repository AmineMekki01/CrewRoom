import type { Character, CharacterError, ClaudeAccount, Project, Session } from '../../../shared/types';
import type { ThemeChoice } from '../theme';
import type { View } from '../App';
import { Avatar } from './Avatar';

interface Props {
  projects: Project[];
  projectId: number | null;
  onProject: (id: number) => void;
  onAddProject: () => void;
  onRemoveProject: () => void;
  account: ClaudeAccount | null;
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
        <button className="theme-switch" onClick={p.onCycleTheme} title="Switch theme: System, Light, Night">{THEME_LABEL[p.themeChoice]}</button>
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
        <h2>Characters <button onClick={p.onOpenCharacters}>Edit</button></h2>
        {p.characters.map((c) => (
          <div key={c.name} className="item" title={c.unsupported ? `${c.tool} arrives in a later stage` : c.personality}>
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
        <h2>Sessions <button onClick={p.onNewSession} disabled={p.projectId == null}>New</button></h2>
        {p.sessions.map((s) => (
          <div key={s.id} className={`item ${s.id === p.sessionId ? 'selected' : ''}`} onClick={() => p.onSession(s.id)}
            role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && p.onSession(s.id)}>
            <span className={`dot ${s.status}`} title={s.status} />
            <span className="title">{s.title}</span>
            <span className="note">{s.role === 'lead' ? `${s.character} · lead` : s.character}</span>
          </div>
        ))}
      </section>

      <section className="account">
        <h2>Claude Code account</h2>
        {!p.account ? <div className="note">Checking…</div>
          : 'error' in p.account ? <div className="char-error">Not connected: {p.account.error}. Run <code>claude</code> in the terminal below to log in.</div>
          : <div className="note">{p.account.email ?? 'Logged in'}{p.account.subscriptionType ? ` (${p.account.subscriptionType})` : ''}<br />Uses your terminal's <code>claude</code> login. Managing several accounts comes in a later stage.</div>}
      </section>
    </aside>
  );
}
