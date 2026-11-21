import type { Character, CharacterError, Project, Session } from '../../../shared/types';
import { Avatar } from './Avatar';

interface Props {
  projects: Project[];
  projectId: number | null;
  onProject: (id: number) => void;
  onAddProject: () => void;
  characters: Character[];
  characterErrors: CharacterError[];
  onOpenCharacters: () => void;
  sessions: Session[];
  sessionId: number | null;
  onSession: (id: number) => void;
  onNewSession: () => void;
}

const fileName = (p: string) => p.split(/[\\/]/).pop();

export function Sidebar(p: Props) {
  return (
    <aside className="sidebar">
      <section>
        <h2>Project <button onClick={p.onAddProject}>Add</button></h2>
        {p.projects.length ? (
          <select value={p.projectId ?? ''} onChange={(e) => p.onProject(Number(e.target.value))} aria-label="Project">
            {p.projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        ) : <div className="note">Add a project folder to start.</div>}
      </section>

      <section>
        <h2>Characters <button onClick={p.onOpenCharacters}>Edit</button></h2>
        {p.characters.map((c) => (
          <div key={c.name} className="item" title={c.unsupported ? `${c.tool} arrives in a later stage` : c.personality}>
            <Avatar name={c.name} />
            <span className="title">{c.name}</span>
            <span className="note">{c.unsupported ? c.tool : c.model ?? ''}</span>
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
            <span className="note">{s.character}</span>
          </div>
        ))}
      </section>
    </aside>
  );
}
