import { useCallback, useEffect, useState } from 'react';
import type { Character, CharacterError, ClaudeAccount, PermissionRequest, Project, Session, StoredEvent } from '../../shared/types';
import { swarm } from './api';
import { Sidebar } from './components/Sidebar';
import { SessionView } from './components/SessionView';
import { NewSessionDialog } from './components/NewSessionDialog';
import { TerminalPanel } from './components/TerminalPanel';
import { useTheme } from './theme';
import './styles.css';

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [characterErrors, setCharacterErrors] = useState<CharacterError[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<ClaudeAccount | null>(null);
  const { choice: themeChoice, theme, cycle: cycleTheme } = useTheme();

  const reloadCharacters = useCallback(() => {
    swarm.listCharacters().then((r) => { setCharacters(r.characters); setCharacterErrors(r.errors); });
  }, []);

  useEffect(() => {
    swarm.listProjects().then((ps) => { setProjects(ps); if (ps[0]) setProjectId(ps[0].id); });
    reloadCharacters();
    swarm.claudeAccount().then(setAccount);
    swarm.pendingPermissions().then(setPermissions);
    window.addEventListener('focus', reloadCharacters); // pick up edits made in the characters folder
    const offs = [
      swarm.onPermission((r) => setPermissions((p) => [...p, r])),
      swarm.onPermissionResolved((id) => setPermissions((p) => p.filter((x) => x.requestId !== id))),
    ];
    return () => { offs.forEach((f) => f()); window.removeEventListener('focus', reloadCharacters); };
  }, [reloadCharacters]);

  useEffect(() => {
    if (projectId == null) return;
    swarm.listSessions(projectId).then(setSessions);
    return swarm.onSession((s) => {
      if (s.projectId !== projectId) return;
      setSessions((list) => [s, ...list.filter((x) => x.id !== s.id)].sort((a, b) => b.updatedAt - a.updatedAt));
    });
  }, [projectId]);

  useEffect(() => {
    setEvents([]);
    if (sessionId == null) return;
    let buffered: StoredEvent[] = [];
    let loaded = false;
    const off = swarm.onEvent((e) => {
      if (e.sessionId !== sessionId) return;
      if (loaded) setEvents((list) => [...list, e]);
      else buffered.push(e);
    });
    swarm.listEvents(sessionId).then((list) => {
      const last = list.at(-1)?.id ?? 0;
      setEvents([...list, ...buffered.filter((e) => e.id > last)]);
      loaded = true;
      buffered = [];
    });
    return off;
  }, [sessionId]);

  const session = sessions.find((s) => s.id === sessionId);

  const addProject = async () => {
    const p = await swarm.pickAndAddProject();
    if (!p) return;
    setProjects(await swarm.listProjects());
    setProjectId(p.id);
    setSessionId(null);
  };

  const removeProject = async () => {
    if (projectId == null || !(await swarm.removeProject(projectId))) return;
    const ps = await swarm.listProjects();
    setProjects(ps);
    setProjectId(ps[0]?.id ?? null);
    setSessions([]);
    setSessionId(null);
    setCreating(false);
  };

  const start = async (character: string, prompt: string) => {
    try {
      const s = await swarm.startSession({ projectId: projectId!, character, prompt });
      setCreating(false);
      setSessionId(s.id);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  let body;
  if (creating) body = <NewSessionDialog characters={characters} onStart={start} onCancel={() => setCreating(false)} />;
  else if (session) body = <SessionView session={session} events={events} permissions={permissions.filter((p) => p.sessionId === session.id)} />;
  else body = (
    <div className="empty">
      {projectId == null
        ? <><div>Add a project folder, then start a session with one of your characters.</div><button className="primary" onClick={addProject}>Add project</button></>
        : <><div>Pick a session on the left, or start a new one.</div><button className="primary" onClick={() => setCreating(true)}>New session</button></>}
    </div>
  );

  return (
    <div className="app">
      <div className="main">
        <Sidebar
          themeChoice={themeChoice}
          onCycleTheme={cycleTheme}
          projects={projects} projectId={projectId} onProject={(id) => { setProjectId(id); setSessionId(null); }} onAddProject={addProject}
          onRemoveProject={removeProject} account={account}
          characters={characters} characterErrors={characterErrors} onOpenCharacters={() => swarm.openCharactersFolder()}
          sessions={sessions} sessionId={sessionId} onSession={(id) => { setSessionId(id); setCreating(false); }} onNewSession={() => setCreating(true)}
        />
        <main style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {error && <div className="error-row" style={{ margin: 12 }}>{error}</div>}
          {body}
        </main>
      </div>
      <TerminalPanel theme={theme} cwd={projects.find((p) => p.id === projectId)?.path ?? null} />
    </div>
  );
}
