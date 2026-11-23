import { useCallback, useEffect, useState } from 'react';
import type { Character, CharacterError, GitState, InboxItem, Message, PermissionRequest, Project, Proposal, Session, StoredEvent, Ticket, Meeting } from '../../shared/types';
import { swarm } from './api';
import { Sidebar } from './components/Sidebar';
import { SettingsView, type AccountRow, type SettingsTab } from './components/SettingsView';
import { CharacterView } from './components/CharacterView';
import { MeetingDialog, MeetingView } from './components/MeetingView';
import { MemoryView } from './components/MemoryView';
import { SessionView } from './components/SessionView';
import { NewSessionDialog } from './components/NewSessionDialog';
import { PlanDialog } from './components/PlanDialog';
import { Board } from './components/Board';
import { TicketPanel } from './components/TicketPanel';
import { TerminalPanel, type TakeOver } from './components/TerminalPanel';
import { TeamChat } from './components/TeamChat';
import { Inbox } from './components/Inbox';
import { ProposalView } from './components/ProposalView';
import { useTheme } from './theme';
import './styles.css';

export type View = 'board' | 'plan' | 'new-session' | 'session' | 'proposal' | 'memory' | 'settings' | 'character' | 'meeting' | 'new-meeting';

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
  const [focusEventId, setFocusEventId] = useState<number | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('characters');
  const [characterName, setCharacterName] = useState<string | null>(null);
  const [meetingId, setMeetingId] = useState<number | null>(null);
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  useEffect(() => {
    if (!projectId) { setMeetings([]); return; }
    swarm.listMeetings(projectId).then(setMeetings);
    return swarm.onMeeting((m) => { if (m.projectId === projectId) setMeetings((l) => [m, ...l.filter((x) => x.id !== m.id)].sort((a, b) => b.id - a.id)); });
  }, [projectId]);
  const [overlaps, setOverlaps] = useState<{ ticketId: number; with: number; files: string[] }[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [takeOvers, setTakeOvers] = useState<TakeOver[]>([]);
  const [sideTab, setSideTab] = useState<'chat' | 'inbox'>('inbox');
  const [openTarget, setOpenTarget] = useState<{ projectId: number; ticketId: number | null; sessionId: number | null } | null>(null);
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

  const reloadCharacters = useCallback(() =>
    swarm.listCharacters().then((r) => { setCharacters(r.characters); setCharacterErrors(r.errors); }), []);

  useEffect(() => {
    swarm.listProjects().then((ps) => { setProjects(ps); if (ps[0]) setProjectId(ps[0].id); });
    reloadCharacters();
    const loadAccounts = () => swarm.listAccounts().then(setAccounts);
    loadAccounts();
    swarm.pendingPermissions().then(setPermissions);
    window.addEventListener('focus', reloadCharacters); // pick up edits made in the characters folder
    const offs = [
      swarm.onPermission((r) => setPermissions((p) => [...p, r])),
      swarm.onPermissionResolved((id) => setPermissions((p) => p.filter((x) => x.requestId !== id))),
      swarm.onProject((p) => setProjects((list) => list.map((x) => (x.id === p.id ? p : x)))),
      swarm.onOpen(setOpenTarget),
      swarm.onAccounts(loadAccounts),
    ];
    return () => { offs.forEach((f) => f()); window.removeEventListener('focus', reloadCharacters); };
  }, [reloadCharacters]);

  useEffect(() => {
    setTickets([]);
    setGit(null);
    setMessages([]);
    setInbox([]);
    setProposals([]);
    if (projectId == null) return;
    swarm.listProposals(projectId).then(setProposals);
    swarm.listSessions(projectId).then(setSessions);
    swarm.listMessages(projectId).then(setMessages);
    swarm.inbox(projectId).then(setInbox);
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
      swarm.onMessage((m) => {
        if (m.projectId === projectId) setMessages((list) => [...list.filter((x) => x.id !== m.id), m]);
      }),
      swarm.onProposal((p) => {
        if (p.projectId !== projectId) return;
        setProposals((list) => (p.status === 'open' ? [...list.filter((x) => x.id !== p.id), p] : list.filter((x) => x.id !== p.id)));
      }),
      swarm.onInbox((i) => {
        if (i.projectId !== projectId) return;
        setInbox((list) => (i.resolvedAt ? list.filter((x) => x.id !== i.id) : [i, ...list.filter((x) => x.id !== i.id)]));
        if (!i.resolvedAt) setSideTab('inbox');
      }),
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

  // A clicked notification or inbox item: go to its project, then its session or ticket.
  useEffect(() => {
    if (!openTarget) return;
    if (openTarget.projectId !== projectId) {
      setProjectId(openTarget.projectId);
      return; // continue once the project is selected
    }
    if (openTarget.sessionId) { setSessionId(openTarget.sessionId); setView('session'); }
    else if (openTarget.ticketId) { setSessionId(null); setTicketId(openTarget.ticketId); setView('board'); }
    setOpenTarget(null);
  }, [openTarget, projectId]);

  const project = projects.find((p) => p.id === projectId);
  const session = sessions.find((s) => s.id === sessionId);
  const ticket = tickets.find((t) => t.id === ticketId);

  /** A character's page (spec §25): their work and today's chat with them. */
  const openCharacter = async (name: string) => {
    if (!project) return;
    setCharacterName(name);
    setView('character');
    setSessionId(null);
    // Today's chat if there is one; viewing the page alone doesn't start one (spec §25).
    const chat = await attempt(() => swarm.characterChat(project.id, name, false));
    if (chat) { setSessions((list) => (list.some((s) => s.id === chat.id) ? list : [chat, ...list])); setSessionId(chat.id); }
  };
  /** The first message on a character's page starts today's chat. */
  const startChat = async (name: string, text: string) => {
    if (!project) return;
    await attempt(() => swarm.userMessage({ projectId: project.id, to: name, text, mode: 'nudge' }));
    const chat = await attempt(() => swarm.characterChat(project.id, name, false));
    if (chat) { setSessions((list) => (list.some((s) => s.id === chat.id) ? list : [chat, ...list])); setSessionId(chat.id); }
  };
  useEffect(() => {
    if (!projectId) return;
    const t = setTimeout(() => swarm.overlaps(projectId).then(setOverlaps).catch(() => setOverlaps([])), 500);
    return () => clearTimeout(t);
  }, [projectId, tickets]);

  const openSession = (id: number) => { setSessionId(id); setFocusEventId(null); setView('session'); };
  /** Opens the session an event belongs to, scrolled to that event (a memory note's source). */
  const openEvent = async (eventId: number) => {
    const at = await swarm.eventSession(eventId);
    if (!at) return setError("That conversation isn't here any more.");
    setProjectId(at.projectId);
    setSessionId(at.sessionId);
    setFocusEventId(eventId);
    setView('session');
  };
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

  const startImprove = async (lead: string, helpers: string[], question: string) => {
    const s = await attempt(() => swarm.startImprove({ projectId: projectId!, lead, helpers, question }));
    if (s) openSession(s.id);
  };

  const acceptProposal = async (p: Proposal, picked: number[], note: string) => {
    const s = await attempt(() => swarm.acceptProposal(p.id, picked, note));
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
  } else if (view === 'new-meeting') {
    body = <MeetingDialog characters={characters} onCancel={openBoard} onStart={async (o) => {
      const m = await attempt(() => swarm.startMeeting(project.id, o));
      if (m) { setMeetingId(m.id); setView('meeting'); }
    }} />;
  } else if (view === 'meeting' && meetingId != null) {
    body = <MeetingView key={meetingId} meetingId={meetingId} characters={characters} />;
  } else if (view === 'new-session') {
    body = <NewSessionDialog characters={characters} onStart={startSession} onCancel={openBoard} />;
  } else if (view === 'plan') {
    body = <PlanDialog characters={characters} onStart={startPlan} onImprove={startImprove} onCancel={openBoard} />;
  } else if (view === 'proposal' && proposals[0]) {
    const p = proposals[0];
    body = <ProposalView key={p.id} proposal={p} onAccept={(picked, note) => acceptProposal(p, picked, note)}
      onDismiss={() => { attempt(() => swarm.dismissProposal(p.id)); openBoard(); }} onClose={openBoard} />;
  } else if (view === 'character' && characterName && characters.some((c) => c.name === characterName)) {
    const chat = sessions.find((s) => s.id === sessionId && s.role === 'chat');
    body = <CharacterView project={project} character={characters.find((c) => c.name === characterName)!} chat={chat}
      events={chat ? events : []} permissions={permissions.filter((p) => p.sessionId === chat?.id)}
      onOpenSession={openSession} onOpenTicket={(id) => { setTicketId(id); setView('board'); }} onStartChat={(t) => startChat(characterName, t)} />;
  } else if (view === 'settings') {
    body = <SettingsView tab={settingsTab} onTab={setSettingsTab} characters={characters} characterErrors={characterErrors}
      onCharactersChanged={reloadCharacters} onLogin={(t) => setTakeOvers((list) => [...list, t])} />;
  } else if (view === 'memory') {
    body = <MemoryView key={project.id} projectId={project.id} onOpenEvent={openEvent} />;
  } else if (view === 'session' && session) {
    body = <SessionView session={session} events={events} permissions={permissions.filter((p) => p.sessionId === session.id)} focusEventId={focusEventId}
      takenOver={takeOvers.some((t) => t.sessionId === session.id)}
      onTakeOver={async () => {
        const r = await attempt(() => swarm.takeOver(session.id));
        if (r) setTakeOvers((list) => [...list, { sessionId: session.id, ...r }]);
      }} />;
  } else {
    body = (
      <div className="board-wrap">
        <Board
          project={project} git={git} tickets={tickets} sessions={sessions} characters={characters} selected={ticketId} overlaps={overlaps}
          proposals={proposals} onOpenProposal={() => setView('proposal')}
          onSetupGit={setupGit}
          onNewPlan={() => setView('plan')}
          onApprove={() => attempt(() => swarm.approvePlan(project.id))}
          onDiscard={() => attempt(() => swarm.discardPlan(project.id))}
          onSelect={(id) => setTicketId(id === ticketId ? null : id)}
          onSetMax={(n) => attempt(() => swarm.setMaxConcurrent(project.id, n))}
          onSetDevCommand={(cmd) => attempt(() => swarm.setDevCommand(project.id, cmd))}
        />
        {ticket && (
          <TicketPanel
            ticket={ticket} characters={characters}
            session={sessions.find((s) => s.ticketId === ticket.id)}
            onSave={(patch) => attempt(() => swarm.editTicket(ticket.id, patch))}
            onDelete={() => { setTicketId(null); attempt(() => swarm.deleteTicket(ticket.id)); }}
            onMerge={() => attempt(() => swarm.merge(ticket.id))}
            onRetry={(note) => attempt(() => swarm.retryTicket(ticket.id, note))}
            onAbandon={async () => { if (await attempt(() => swarm.abandonTicket(ticket.id))) setTicketId(null); }}
            onOpenSession={openSession}
            githubRepo={project.githubRepo}
            onCheckGitHub={() => attempt(() => swarm.pollGitHub(project.id))}
            onClose={() => setTicketId(null)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="app">
      <div className={`main ${project ? 'with-side' : ''}`}>
        <Sidebar
          themeChoice={themeChoice}
          onCycleTheme={cycleTheme}
          projects={projects} projectId={projectId} onProject={selectProject} onAddProject={addProject}
          onRemoveProject={removeProject}
          characters={characters} characterErrors={characterErrors} accounts={accounts}
          onOpenCharacters={() => { setSettingsTab('characters'); setView('settings'); }}
          onOpenAccounts={() => { setSettingsTab('accounts'); setView('settings'); }}
          view={view} onBoard={openBoard} onCharacter={openCharacter}
          meetings={meetings} meetingId={view === 'meeting' ? meetingId : null}
          onMeeting={(id) => { setMeetingId(id); setView('meeting'); }} onNewMeeting={() => setView('new-meeting')} characterName={view === 'character' ? characterName : null} onMemory={() => setView('memory')}
          openTickets={tickets.filter((t) => t.status !== 'merged').length}
          sessions={sessions} sessionId={view === 'session' ? sessionId : null} onSession={openSession} onNewSession={() => setView('new-session')}
        />
        <main style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {error && <div className="error-row" style={{ margin: 12 }} role="alert">{error} <button className="linkish" onClick={() => setError(null)}>Dismiss</button></div>}
          {body}
        </main>
        {project && (
          <aside className="side">
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={sideTab === 'inbox'} className={sideTab === 'inbox' ? 'on' : ''} onClick={() => setSideTab('inbox')}>
                Inbox{inbox.length ? <span className="count-pill">{inbox.length}</span> : null}
              </button>
              <button role="tab" aria-selected={sideTab === 'chat'} className={sideTab === 'chat' ? 'on' : ''} onClick={() => setSideTab('chat')}>Team chat</button>
            </div>
            {sideTab === 'inbox' ? (
              <Inbox
                items={inbox}
                onAnswer={(id, a) => attempt(() => swarm.answer(id, a))}
                onDismiss={(id) => attempt(() => swarm.dismiss(id))}
                onResume={(id) => attempt(() => swarm.resume(id))}
                onPermission={(rid, d) => attempt(() => swarm.resolvePermission(rid, d))}
                onOpen={(i) => {
                  if (i.kind === 'proposal') { setProjectId(i.projectId); setView('proposal'); return; }
                  if (i.kind === 'memory') { setProjectId(i.projectId); setView('memory'); return; }
                  setOpenTarget({ projectId: i.projectId, ticketId: i.ticketId, sessionId: i.kind === 'plan' || i.kind === 'review' ? null : i.sessionIds[0] ?? null });
                }}
              />
            ) : (
              <TeamChat messages={messages} characters={characters}
                work={sessions.filter((s) => s.ticketId != null && s.role !== 'chat' && ['approved', 'in_design', 'in_progress', 'changes_needed', 'blocked', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge']
                  .includes(tickets.find((t) => t.id === s.ticketId)?.status ?? '')).map((s) => ({ sessionId: s.id, character: s.character, ticketId: s.ticketId! }))}
                onSend={(to, text, mode, target) => attempt(() => swarm.userMessage({ projectId: project.id, to, text, mode, target }))} />
            )}
          </aside>
        )}
      </div>
      <TerminalPanel theme={theme} cwd={project?.path ?? null} takeOvers={takeOvers}
        onHandBack={async (t) => {
          await attempt(() => (t.sessionId != null ? swarm.handBack(t.sessionId, t.ptyId) : swarm.loginDone(t.accountId!, t.ptyId)));
          setTakeOvers((list) => list.filter((x) => x.ptyId !== t.ptyId));
        }} />
    </div>
  );
}
