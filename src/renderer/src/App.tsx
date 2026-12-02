import { useCallback, useEffect, useRef, useState } from 'react';
import type { TicketSpend } from '../../shared/types';
import type { Character, CharacterError, GitState, InboxItem, Message, PermissionRequest, Project, Proposal, Session, StoredEvent, Ticket, Meeting } from '../../shared/types';
import { swarm } from './api';
import { Sidebar, type Place } from './components/Sidebar';
import { ChiefView } from './components/ChiefView';
import { TopBar } from './components/TopBar';
import { SearchPalette } from './components/SearchPalette';
import { SettingsView, type AccountRow, type SettingsSection } from './components/SettingsView';
import { CharacterView, type CharacterTab } from './components/CharacterView';
import { CrewView } from './components/CrewView';
import { ActivityView, MeetingsView } from './components/ActivityView';
import { crewStatus } from '../../shared/crew';
import { Icon } from './components/Icon';
import { openTargetFor } from './openTarget';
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

export type View = 'chief' | 'board' | 'plan' | 'new-session' | 'session' | 'proposal' | 'memory' | 'settings' | 'character' | 'meeting' | 'new-meeting' | 'crew' | 'activity' | 'meetings';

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
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general');
  const [characterTab, setCharacterTab] = useState<CharacterTab>('work');
  const [panel, setPanel] = useState<'inbox' | 'chat' | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(() => localStorage.getItem('crewroom.terminalOpen') === '1');
  // Escape closes the Inbox / Team chat panel wherever focus is; focus goes back to where it was.
  useEffect(() => {
    if (!panel) return;
    const back = document.activeElement as HTMLElement | null;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPanel(null); };
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('keydown', esc); back?.focus?.(); };
  }, [panel != null]);
  // The slide-over nav (narrow windows): Escape closes it, focus moves into it and back; widening the window closes it.
  useEffect(() => {
    if (!navOpen) return;
    const back = document.activeElement as HTMLElement | null;
    (document.querySelector('#main-nav button:not(:disabled)') as HTMLElement | null)?.focus();
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    const wide = window.matchMedia('(min-width: 641px)');
    const onWide = () => { if (wide.matches) setNavOpen(false); };
    window.addEventListener('keydown', esc);
    wide.addEventListener('change', onWide);
    return () => { window.removeEventListener('keydown', esc); wide.removeEventListener('change', onWide); back?.focus?.(); };
  }, [navOpen]);
  // ⌘K (Ctrl+K) opens search from anywhere.
  useEffect(() => {
    const mac = navigator.platform.startsWith('Mac');
    const key = (e: KeyboardEvent) => { if ((mac ? e.metaKey : e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearchOpen((o) => !o); } };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const toggleTerminal = () => setTerminalOpen((o) => { localStorage.setItem('crewroom.terminalOpen', o ? '0' : '1'); return !o; });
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
  // What each ticket cost so far: read again whenever a ticket changes (a hand-in, a verdict, a merge).
  const [costs, setCosts] = useState<Record<number, TicketSpend>>({});
  useEffect(() => {
    if (projectId == null) return;
    let live = true;
    swarm.ticketCosts(projectId).then((c) => { if (live) setCosts(c); }).catch((e) => console.error('ticket costs:', e));
    return () => { live = false; };
  }, [projectId, tickets]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [takeOvers, setTakeOvers] = useState<TakeOver[]>([]);
  const [openTarget, setOpenTarget] = useState<{ projectId: number; ticketId: number | null; sessionId: number | null } | null>(null);
  const { choice: themeChoice, theme, set: setTheme } = useTheme();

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
    else { setSessionId(null); setTicketId(openTarget.ticketId); setView('board'); }
    setOpenTarget(null);
  }, [openTarget, projectId]);

  const project = projects.find((p) => p.id === projectId);
  const session = sessions.find((s) => s.id === sessionId);
  const ticket = tickets.find((t) => t.id === ticketId);

  /** A character's page (spec §25): their work and today's chat with them. */
  const currentCharacter = useRef<string | null>(null);
  const openCharacter = async (name: string, tab?: CharacterTab) => {
    if (!project) return;
    const same = view === 'character' && characterName === name;
    const c = characters.find((x) => x.name === name);
    currentCharacter.current = name;
    setCharacterName(name);
    // A character whose tool isn't available yet can still be edited; clicking the open one keeps its tab.
    setCharacterTab(tab ?? (c?.unsupported ? 'settings' : same ? characterTab : 'work'));
    setView('character');
    setPanel(null);
    if (same) return;
    setSessionId(null);
    // Today's chat if there is one; viewing the page alone doesn't start one (spec §25).
    const chat = await attempt(() => swarm.characterChat(project.id, name, false));
    if (chat && currentCharacter.current === name) { setSessions((list) => (list.some((s) => s.id === chat.id) ? list : [chat, ...list])); setSessionId(chat.id); }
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

  /** The chief (spec 2026-12-02): today's chat, outside any project. */
  const [chiefSession, setChiefSession] = useState<Session | null>(null);
  const openChief = async () => {
    setView('chief'); setPanel(null);
    const s = await attempt(() => swarm.chiefChat(false));
    setChiefSession(s ?? null); setSessionId(s?.id ?? null);
  };
  const startChief = async (text: string) => {
    const s = await attempt(() => swarm.chiefSend(text));
    if (s) { setChiefSession(s); setSessionId(s.id); }
  };
  useEffect(() => swarm.onSession((s) => { if (s.role === 'chief') setChiefSession((cur) => (cur?.id === s.id ? s : cur)); }), []);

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
  const openPlace = (p: Place) => { setSessionId(null); setPanel(null); setView(p); };
  const openSettings = (section: SettingsSection) => { setSettingsSection(section); setView('settings'); setPanel(null); };
  // "Waiting for you" only for a session with a question, a permission or a stuck pause open for the user.
  const asking = new Set([...inbox.filter((i) => i.kind === 'question' || i.kind === 'permission' || i.kind === 'stuck').flatMap((i) => i.sessionIds), ...permissions.map((p) => p.sessionId)]);
  const status = crewStatus(characters.map((c) => c.name), sessions, asking);

  const selectProject = (id: number) => { setProjectId(id); setSessionId(null); setTicketId(null); setView('board'); };

  const addProject = async () => {
    const p = await swarm.pickAndAddProject();
    if (!p) return;
    setProjects(await swarm.listProjects());
    selectProject(p.id);
  };

  const removeProject = async (id: number) => {
    if (!(await swarm.removeProject(id))) return;
    const ps = await swarm.listProjects();
    setProjects(ps);
    if (id !== projectId) return;
    setProjectId(ps[0]?.id ?? null);
    setSessions([]);
    setSessionId(null);
    setTicketId(null);
    if (view !== 'settings') setView('board');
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
  if (view === 'settings') {
    body = <SettingsView section={settingsSection} onSection={setSettingsSection} onLogin={(t) => { setTakeOvers((list) => [...list, t]); setTerminalOpen(true); }}
      themeChoice={themeChoice} onTheme={setTheme} projects={projects} onAddProject={addProject} onRemoveProject={removeProject}
      onSetMax={(id, n) => attempt(() => swarm.setMaxConcurrent(id, n))} />;
  } else if (view === 'chief') {
    body = <ChiefView chief={characters.find((c) => c.roles.includes('chief'))} session={chiefSession} events={chiefSession ? events : []}
      permissions={permissions.filter((p) => p.sessionId === chiefSession?.id)} onStart={startChief} onCrew={() => (project ? setView('crew') : openSettings('projects'))} />;
  } else if (!project) {
    body = (
      <div className="empty">
        <div>Add a project folder to start. Your crew plans and builds in it.</div>
        <button className="primary" onClick={addProject}>Add project</button>
      </div>
    );
  } else if (view === 'new-meeting') {
    body = <MeetingDialog characters={characters} onCancel={() => setView('meetings')} onStart={async (o) => {
      const m = await attempt(() => swarm.startMeeting(project.id, o));
      if (m) { setMeetingId(m.id); setView('meeting'); }
    }} />;
  } else if (view === 'meeting' && meetingId != null) {
    body = <MeetingView key={meetingId} meetingId={meetingId} characters={characters} />;
  } else if (view === 'new-session') {
    body = <NewSessionDialog characters={characters} onStart={startSession} onCancel={() => setView('activity')} />;
  } else if (view === 'plan') {
    body = <PlanDialog characters={characters} onStart={startPlan} onImprove={startImprove} onCancel={openBoard} />;
  } else if (view === 'proposal' && proposals[0]) {
    const p = proposals[0];
    body = <ProposalView key={p.id} proposal={p} onAccept={(picked, note) => acceptProposal(p, picked, note)}
      onDismiss={() => { attempt(() => swarm.dismissProposal(p.id)); openBoard(); }} onClose={openBoard} />;
  } else if (view === 'crew') {
    body = <CrewView characters={characters} status={status} onOpen={(n) => openCharacter(n)} onCreated={async (n) => { await reloadCharacters(); openCharacter(n, 'settings'); }} />;
  } else if (view === 'activity') {
    body = <ActivityView sessions={sessions} tickets={tickets} onOpen={openSession} onNew={() => setView('new-session')} />;
  } else if (view === 'meetings') {
    body = <MeetingsView meetings={meetings} onOpen={(id) => { setMeetingId(id); setView('meeting'); }} onNew={() => setView('new-meeting')} />;
  } else if (view === 'character' && characterName && characters.some((c) => c.name === characterName)) {
    const chat = sessions.find((s) => s.id === sessionId && s.role === 'chat');
    body = <CharacterView key={characterName} project={project} character={characters.find((c) => c.name === characterName)!} characters={characters} status={status[characterName]}
      accounts={accounts} tab={characterTab} onTab={setCharacterTab} chat={chat}
      events={chat ? events : []} permissions={permissions.filter((p) => p.sessionId === chat?.id)}
      onOpenSession={openSession} onOpenTicket={(id) => { setTicketId(id); setView('board'); }} onStartChat={(t) => startChat(characterName, t)}
      onOpenEvent={openEvent} onOpenMemory={() => setView('memory')} onBack={() => setView('crew')}
      onSaved={async (n) => { await reloadCharacters(); if (n !== characterName) openCharacter(n, 'settings'); }}
      onDeleted={async () => { await reloadCharacters(); setView('crew'); }} />;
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
          inbox={inbox} costs={costs} onAnswer={(id, a) => attempt(() => swarm.answer(id, a))} onOpenSession={openSession}
          onSetupGit={setupGit}
          onNewPlan={() => setView('plan')}
          onApprove={() => attempt(() => swarm.approvePlan(project.id))}
          onDiscard={() => attempt(() => swarm.discardPlan(project.id))}
          onSelect={(id) => setTicketId(id === ticketId ? null : id)}
          crew={characters.filter((c) => !c.unsupported).map((c) => ({ name: c.name, status: status[c.name] }))}
          onCharacter={(n) => openCharacter(n)}
        />
        {ticket && (
          <TicketPanel
            ticket={ticket} characters={characters} spend={costs[ticket.id]}
            session={sessions.find((s) => s.ticketId === ticket.id)}
            onSave={(patch) => attempt(() => swarm.editTicket(ticket.id, patch))}
            onDelete={() => { setTicketId(null); attempt(() => swarm.deleteTicket(ticket.id)); }}
            onMerge={() => attempt(() => swarm.merge(ticket.id))}
            onRetry={(note) => attempt(() => swarm.retryTicket(ticket.id, note))}
            onAbandon={async () => { if (await attempt(() => swarm.abandonTicket(ticket.id))) setTicketId(null); }}
            onOpenSession={openSession}
            githubRepo={project.githubRepo} testing={project.testing}
            onCheckGitHub={() => attempt(() => swarm.pollGitHub(project.id))}
            onClose={() => setTicketId(null)}
          />
        )}
      </div>
    );
  }

  const inboxPanel = project && (
    <Inbox
      items={inbox}
      onAnswer={(id, a) => attempt(() => swarm.answer(id, a))}
      onDismiss={(id) => attempt(() => swarm.dismiss(id))}
      onResume={(id) => attempt(() => swarm.resume(id))}
      onPermission={(rid, d) => attempt(() => swarm.resolvePermission(rid, d))}
      onAlways={(rid) => attempt(() => swarm.allowAlways(rid))}
      onPauseResumed={(id) => attempt(() => swarm.pauseResumed(id))}
      onOpen={(i) => {
        setPanel(null);
        const o = openTargetFor(i);
        if (o.view === 'meeting' && o.meetingId != null) { setProjectId(o.projectId); setMeetingId(o.meetingId); setView('meeting'); return; }
        if (o.view === 'playbook') { setProjectId(o.projectId); openSettings('projects'); return; }
        if (o.view === 'proposal' || o.view === 'memory') { setProjectId(o.projectId); setView(o.view); return; }
        setOpenTarget({ projectId: o.projectId, ticketId: o.ticketId, sessionId: o.sessionId });
      }}
    />
  );
  const chatPanel = project && (
    <TeamChat messages={messages} characters={characters} onOpenTicket={(id) => { setPanel(null); setTicketId(id); setView('board'); }}
      work={sessions.filter((s) => s.ticketId != null && s.role !== 'chat' && ['approved', 'in_design', 'in_progress', 'changes_needed', 'blocked', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge']
        .includes(tickets.find((t) => t.id === s.ticketId)?.status ?? '')).map((s) => ({ sessionId: s.id, character: s.character, ticketId: s.ticketId! }))}
      onSend={(to, text, mode, target) => attempt(() => swarm.userMessage({ projectId: project.id, to, text, mode, target }))} />
  );

  return (
    <div className="app">
      <TopBar projects={projects} projectId={projectId} onProject={selectProject} onAddProject={addProject} onProjectSettings={() => openSettings('projects')}
        onMenu={() => { setPanel(null); setNavOpen((o) => !o); }} onSearch={() => setSearchOpen(true)} menuOpen={navOpen} onProjectMenu={() => setNavOpen(false)}
        inboxCount={inbox.length} panel={panel} hasProject={!!project} onPanel={(x) => { setNavOpen(false); setPanel((cur) => (cur === x ? null : x)); }}
        onSettings={() => (view === 'settings' ? openBoard() : openSettings('general'))} settingsOn={view === 'settings'} />
      <div className="main">
        <Sidebar view={view} onPlace={openPlace} hasProject={!!project}
          openTickets={tickets.filter((t) => t.status !== 'merged').length} running={sessions.filter((s) => s.status === 'running' && s.role !== 'chat' && s.role !== 'meeting').length}
          characters={characters} characterErrors={characterErrors} status={status} characterName={characterName} onCharacter={(n) => openCharacter(n)}
          accounts={accounts} onAccounts={() => openSettings('accounts')} chiefOn={view === 'chief'} onChief={openChief}
          terminalOpen={terminalOpen || takeOvers.length > 0} terminalLocked={takeOvers.length > 0} onTerminal={toggleTerminal}
          open={navOpen} onNavigate={() => setNavOpen(false)} />
        {navOpen && <div className="nav-backdrop" onMouseDown={() => setNavOpen(false)} />}
        <main className="content">
          {error && <div className="error-row" style={{ margin: 12 }} role="alert">{error} <button className="linkish" onClick={() => setError(null)}>Dismiss</button></div>}
          {body}
          <TerminalPanel theme={theme} cwd={project?.path ?? null} takeOvers={takeOvers} open={terminalOpen || takeOvers.length > 0}
            onHandBack={async (t) => {
              await attempt(() => (t.sessionId != null ? swarm.handBack(t.sessionId, t.ptyId) : swarm.loginDone(t.accountId!, t.ptyId)));
              setTakeOvers((list) => list.filter((x) => x.ptyId !== t.ptyId));
            }} />
        </main>
      </div>
      {searchOpen && project && (
        <SearchPalette projectId={project.id} projects={projects} tickets={tickets} characters={characters} sessions={sessions} meetings={meetings}
          onClose={() => setSearchOpen(false)}
          onOpen={(it) => {
            setPanel(null);
            if (it.kind === 'ticket' && it.projectId != null && it.projectId !== project.id) setOpenTarget({ projectId: it.projectId, ticketId: Number(it.id), sessionId: null });
            else if (it.kind === 'ticket') { setSessionId(null); setTicketId(Number(it.id)); setView('board'); }
            else if (it.kind === 'character') openCharacter(String(it.id));
            else if (it.kind === 'session') openSession(Number(it.id));
            else if (it.kind === 'meeting') { setMeetingId(Number(it.id)); setView('meeting'); }
            else if (it.kind === 'history') void openEvent(it.hit.firstEvent);
            else if (it.kind === 'note' && it.note.scope === 'character' && it.note.character) openCharacter(it.note.character, 'memory');
            else setView('memory');
          }} />
      )}
      {panel && project && (
        <>
          <div className="panel-backdrop" onMouseDown={() => setPanel(null)} />
          <aside className="panel" aria-label={panel === 'inbox' ? 'Inbox' : 'Team chat'}>
            <div className="tabs">
              <div role="tablist" style={{ display: 'flex', gap: 4 }}>
                <button role="tab" aria-selected={panel === 'inbox'} className={panel === 'inbox' ? 'on' : ''} onClick={() => setPanel('inbox')} autoFocus={panel === 'inbox'}>
                  Inbox{inbox.length ? <span className="count-pill">{inbox.length}</span> : null}
                </button>
                <button role="tab" aria-selected={panel === 'chat'} className={panel === 'chat' ? 'on' : ''} onClick={() => setPanel('chat')} autoFocus={panel === 'chat'}>Team chat</button>
              </div>
              <span className="grow" />
              <button className="icon-button" onClick={() => setPanel(null)} aria-label="Close"><Icon name="close" /></button>
            </div>
            {panel === 'inbox' ? inboxPanel : chatPanel}
          </aside>
        </>
      )}
    </div>
  );
}
