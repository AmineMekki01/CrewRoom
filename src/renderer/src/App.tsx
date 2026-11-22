import { useCallback, useEffect, useState } from 'react';
import type { Character, CharacterError, ClaudeAccount, GitState, PermissionRequest, Project, Session, StoredEvent, Ticket } from '../../shared/types';
import { swarm } from './api';
import { Sidebar } from './components/Sidebar';
import { SessionView } from './components/SessionView';
import { NewSessionDialog } from './components/NewSessionDialog';
import { PlanDialog } from './components/PlanDialog';
import { Board } from './components/Board';
import { TicketPanel } from './components/TicketPanel';
import { TerminalPanel } from './components/TerminalPanel';
import { useTheme } from './theme';
import './styles.css';

export type View = 'board' | 'plan' | 'new-session' | 'session';

/** IPC errors arrive as "Error invoking remote method 'swarm:x': Error: <message>"; keep the message. */
const message = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [characterErrors, setCharacterErrors] = useState<CharacterError[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [ticketId, setTicketId] = useState<number | null>(null);
  const [git, setGit] = useState<GitState | null>(null);
  const [view, setView] = useState<View>('board');
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<ClaudeAccount | null>(null);
  const { choice: themeChoice, theme, cycle: cycleTheme } = useTheme();

  const attempt = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      const r = await fn();
      setError(null);
      return r;
    } catch (e) {
      setError(message(e));
      return undefined;
    }
  };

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
      swarm.onProject((p) => setProjects((list) => list.map((x) => (x.id === p.id ? p : x)))),
    ];
    return () => { offs.forEach((f) => f()); window.removeEventListener('focus', reloadCharacters); };
  }, [reloadCharacters]);

  useEffect(() => {
    setTickets([]);
    setGit(null);
    if (projectId == null) return;
    swarm.listSessions(projectId).then(setSessions);
    swarm.listTickets(projectId).then(setTickets);
    swarm.projectGit(projectId).then(setGit);
    const offs = [
      swarm.onSession((s) => {
        if (s.projectId !== projectId) return;
        setSessions((list) => [s, ...list.filter((x) => x.id !== s.id)].sort((a, b) => b.updatedAt - a.updatedAt));
      }),
      swarm.onTicket((t) => {
        if (t.projectId !== projectId) return;
        setTickets((list) => [...list.filter((x) => x.id !== t.id), t].sort((a, b) => a.id - b.id));
      }),
      swarm.onTicketDeleted((id) => setTickets((list) => list.filter((x) => x.id !== id))),
    ];
    return () => offs.forEach((f) => f());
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

  const project = projects.find((p) => p.id === projectId);
  const session = sessions.find((s) => s.id === sessionId);
  const ticket = tickets.find((t) => t.id === ticketId);

  const openSession = (id: number) => { setSessionId(id); setView('session'); };
  const openBoard = () => { setView('board'); setSessionId(null); };

  const selectProject = (id: number) => { setProjectId(id); setSessionId(null); setTicketId(null); setView('board'); };

  const addProject = async () => {
    const p = await swarm.pickAndAddProject();
    if (!p) return;
    setProjects(await swarm.listProjects());
    selectProject(p.id);
  };

  const removeProject = async () => {
    if (projectId == null || !(await swarm.removeProject(projectId))) return;
    const ps = await swarm.listProjects();
    setProjects(ps);
    setProjectId(ps[0]?.id ?? null);
    setSessions([]);
    setSessionId(null);
    setTicketId(null);
    setView('board');
  };

  const startSession = async (character: string, prompt: string) => {
    const s = await attempt(() => swarm.startSession({ projectId: projectId!, character, prompt }));
    if (s) openSession(s.id);
  };

  const startPlan = async (lead: string, spec: string) => {
    const s = await attempt(() => swarm.startPlan({ projectId: projectId!, lead, spec }));
    if (s) openSession(s.id);
  };

  const setupGit = async () => {
    const r = await attempt(() => swarm.setupProject(projectId!));
    if (r?.hookNote) setError(r.hookNote);
    swarm.projectGit(projectId!).then(setGit);
  };

  let body;
  if (!project) {
    body = (
      <div className="empty">
        <div>Add a project folder to start. Your crew plans and builds in it.</div>
        <button className="primary" onClick={addProject}>Add project</button>
      </div>
    );
  } else if (view === 'new-session') {
    body = <NewSessionDialog characters={characters} onStart={startSession} onCancel={openBoard} />;
  } else if (view === 'plan') {
    body = <PlanDialog characters={characters} onStart={startPlan} onCancel={openBoard} />;
  } else if (view === 'session' && session) {
    body = <SessionView session={session} events={events} permissions={permissions.filter((p) => p.sessionId === session.id)} />;
  } else {
    body = (
      <div className="board-wrap">
        <Board
          project={project} git={git} tickets={tickets} sessions={sessions} characters={characters} selected={ticketId}
          onSetupGit={setupGit}
          onNewPlan={() => setView('plan')}
          onApprove={() => attempt(() => swarm.approvePlan(project.id))}
          onDiscard={() => attempt(() => swarm.discardPlan(project.id))}
          onSelect={(id) => setTicketId(id === ticketId ? null : id)}
          onSetMax={(n) => attempt(() => swarm.setMaxConcurrent(project.id, n))}
        />
        {ticket && (
          <TicketPanel
            ticket={ticket} characters={characters}
            session={sessions.find((s) => s.ticketId === ticket.id)}
            onSave={(patch) => attempt(() => swarm.editTicket(ticket.id, patch))}
            onDelete={() => { setTicketId(null); attempt(() => swarm.deleteTicket(ticket.id)); }}
            onMerge={() => attempt(() => swarm.merge(ticket.id))}
            onOpenSession={openSession}
            onClose={() => setTicketId(null)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="app">
      <div className="main">
        <Sidebar
          themeChoice={themeChoice}
          onCycleTheme={cycleTheme}
          projects={projects} projectId={projectId} onProject={selectProject} onAddProject={addProject}
          onRemoveProject={removeProject} account={account}
          characters={characters} characterErrors={characterErrors} onOpenCharacters={() => swarm.openCharactersFolder()}
          view={view} onBoard={openBoard}
          openTickets={tickets.filter((t) => t.status !== 'merged').length}
          sessions={sessions} sessionId={view === 'session' ? sessionId : null} onSession={openSession} onNewSession={() => setView('new-session')}
        />
        <main style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {error && <div className="error-row" style={{ margin: 12 }} role="alert">{error} <button className="linkish" onClick={() => setError(null)}>Dismiss</button></div>}
          {body}
        </main>
      </div>
      <TerminalPanel theme={theme} cwd={project?.path ?? null} />
    </div>
  );
}
