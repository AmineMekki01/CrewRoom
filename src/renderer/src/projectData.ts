import { useEffect, useState } from 'react';
import type { GitState, InboxItem, Meeting, Message, Proposal, Session, StoredEvent, Ticket, TicketSpend } from '../../shared/types';
import { swarm } from './api';

/** Everything the window shows about one project, loaded when it's picked and kept live from Crewroom's events. */
export function useProjectData(projectId: number | null) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [git, setGit] = useState<GitState | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [costs, setCosts] = useState<Record<number, TicketSpend>>({});
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [overlaps, setOverlaps] = useState<{ ticketId: number; with: number; files: string[] }[]>([]);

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
    if (!projectId) { setMeetings([]); return; }
    swarm.listMeetings(projectId).then(setMeetings);
    return swarm.onMeeting((m) => { if (m.projectId === projectId) setMeetings((l) => [m, ...l.filter((x) => x.id !== m.id)].sort((a, b) => b.id - a.id)); });
  }, [projectId]);
  // What each ticket cost so far: read again whenever a ticket changes (a hand-in, a verdict, a merge).
  useEffect(() => {
    if (projectId == null) return;
    let live = true;
    swarm.ticketCosts(projectId).then((c) => { if (live) setCosts(c); }).catch((e) => console.error('ticket costs:', e));
    return () => { live = false; };
  }, [projectId, tickets]);

  // Files two open tickets both change: read again (debounced) as tickets move.
  useEffect(() => {
    if (!projectId) return;
    const t = setTimeout(() => swarm.overlaps(projectId).then(setOverlaps).catch(() => setOverlaps([])), 500);
    return () => clearTimeout(t);
  }, [projectId, tickets]);

  const refreshGit = () => { if (projectId != null) swarm.projectGit(projectId).then(setGit); };
  return { sessions, setSessions, tickets, git, refreshGit, messages, inbox, proposals, costs, meetings, overlaps };
}

/** A session's events: its history, then each new one as it happens (none lost between the two). */
export function useSessionEvents(sessionId: number | null): StoredEvent[] {
  const [events, setEvents] = useState<StoredEvent[]>([]);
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

  return events;
}
