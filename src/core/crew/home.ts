import { repoOf } from '../../shared/repos';
import type { Store } from '../data/store';
import { inboxSections } from '../../shared/inboxView';
import { BUSY } from '../../shared/parallel';
import type { HomeSummary, Project, Ticket } from '../../shared/types';
import { addTurns, turnsBySession } from './cost';

/** "Agents at once, all projects" until the user sets it. */
export const MAX_AGENTS = 6;

/** Tickets with an agent's work in flight. Without GitHub, in_review waits for the user's merge, not for an agent. */
export const busyCount = (p: Project, tickets: Ticket[]): number =>
  tickets.filter((t) => BUSY.includes(t.status) && (repoOf(p, t).githubRepo || t.status !== 'in_review')).length;

/** The same count over every project: what the cap across projects is compared with. */
export const busyEverywhere = (store: Store): number =>
  store.listProjects().reduce((n, p) => n + busyCount(p, store.listTickets(p.id)), 0);

const IN_PROGRESS: Ticket['status'][] = ['in_design', 'in_progress', 'changes_needed'];
const IN_REVIEW: Ticket['status'][] = ['in_review', 'in_design_check', 'in_qa'];

/** Home: every project at a glance, with what waits on the user in each (most urgent first; updates left out). */
export function home(store: Store, maxAgents: number, now = Date.now()): HomeSummary {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const projects = store.listProjects().map((p) => {
    const tickets = store.listTickets(p.id);
    const turns = turnsBySession(store.turnRows({ projectId: p.id, since: today }));
    const usd = [...turns.values()].reduce((n, list) => n + addTurns(list, today).usd, 0);
    return {
      projectId: p.id, name: p.name,
      waiting: inboxSections(store.openInbox(p.id)).needsYou,
      inProgress: tickets.filter((t) => IN_PROGRESS.includes(t.status)).length,
      inReview: tickets.filter((t) => IN_REVIEW.includes(t.status) && (repoOf(p, t).githubRepo || t.status !== 'in_review')).length,
      working: store.listSessions(p.id).filter((s) => s.status === 'running' && s.role !== 'chat' && s.role !== 'meeting')
        .map((s) => ({ character: s.character, role: s.role, ticketId: s.ticketId })),
      costToday: Math.round(usd * 1e4) / 1e4,
    };
  });
  return { projects, waiting: projects.reduce((n, p) => n + p.waiting.length, 0), agents: { busy: busyEverywhere(store), max: maxAgents } };
}
