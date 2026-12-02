import { z } from 'zod';
import { ymd } from '../memory/summaries';
import type { ChiefHit, Ticket } from '../../shared/types';
import type { Handler, ToolCtx } from './teamTools';

/** The chief's tools (spec 2026-12-02): search every project, read sessions, look at tickets, ask a character. */
export const chiefShapes = {
  search: {
    query: z.string().describe('What to look for: words, names, ticket numbers, or a description'),
    project: z.string().optional().describe('Only this project (its name)'),
    from: z.string().optional().describe('Only from this day on, YYYY-MM-DD'),
    to: z.string().optional().describe('Only up to this day, YYYY-MM-DD'),
  },
  read_session: {
    session_id: z.number().describe('The s<id> of a hit'),
    from_event: z.number().optional().describe('Start at this event (the e<id> of a hit, or the "more from" one)'),
  },
  tickets: { project: z.string().describe('The project name'), status: z.string().optional().describe('Only this status, e.g. merged or in_qa') },
  ticket: { id: z.number() },
  ask: {
    character: z.string(), project: z.string().describe('The project the question is about (their chat there gets it)'),
    question: z.string().describe('What you want to know, with enough context to answer'),
  },
};

export const chiefDescribe: Record<keyof typeof chiefShapes, string> = {
  search: 'Search everything in every project, all time: notes, summaries and conversations, by keyword and meaning. Each hit says where and when it is from.',
  read_session: 'Read a conversation as it happened, page by page, from an event on.',
  tickets: "A project's tickets with status and assignee.",
  ticket: 'One ticket in full: spec, reviews and QA, PR, summary, and its sessions.',
  ask: 'Ask a character something only they know. It goes to their chat in that project; their answer comes back to you here.',
};

/** A local day YYYY-MM-DD as ms: its start, or with end its last ms. */
const parseDay = (s: string | undefined, end = false): number | undefined => {
  const m = s && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  return m ? new Date(+m[1], +m[2] - 1, +m[3] + (end ? 1 : 0)).getTime() - (end ? 1 : 0) : undefined;
};
/** A project by name, any case; or an error listing the names. */
export const projectNamed = (ctx: ToolCtx, name: string) => {
  const all = ctx.team.store.listProjects();
  const p = all.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
  return p ?? `Error: no project called ${name}. Projects: ${all.map((x) => x.name).join(', ') || '(none)'}.`;
};
const hitLine = (h: ChiefHit) => {
  const where = [h.projectName ?? 'every project', ymd(h.at), ...(h.ticketId != null ? [`#${h.ticketId}`] : [])].join(' · ');
  const text = h.text.replace(/\s+/g, ' ').slice(0, 400);
  if (h.kind === 'note') return `[n${h.id}] note · ${where}: ${text}`;
  if (h.kind === 'summary') return `[summary${h.sessionId != null ? ` s${h.sessionId}` : ''}] ${where}: ${text}`;
  return `[s${h.sessionId} e${h.firstEvent}] ${where}: ${text}`; // history lines already name who spoke
};

/** One line per ticket, and a ticket in full (also used by list_tickets and get_ticket). */
export const ticketLine = (t: Ticket) => `#${t.id} [${t.status}] ${t.title} — ${t.assignee}${t.dependsOn.length ? ` (needs ${t.dependsOn.map((d) => `#${d}`).join(', ')})` : ''}`;
export const ticketText = (t: Ticket) =>
  `${ticketLine(t)}\n\n${t.spec}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- ${a}`).join('\n')}${t.designBrief ? `\n\nDesign brief (${t.designer}):\n${t.designBrief}` : ''}${t.notes ? `\n\nNotes: ${t.notes}` : ''}`;

export const chiefHandlers: Record<keyof typeof chiefShapes, Handler> = {
  async search(ctx, { query, project, from, to }: { query: string; project?: string; from?: string; to?: string }) {
    const p = project ? projectNamed(ctx, project) : undefined;
    if (typeof p === 'string') return p;
    const hits = await ctx.team.searchAll(query, { projectId: p?.id, from: parseDay(from), to: parseDay(to, true) });
    if (!hits.length) return 'Nothing found.';
    return [...hits.map(hitLine), 'Read a conversation with read_session(session_id, from_event); a ticket in full with ticket(id).'].join('\n');
  },
  async read_session(ctx, { session_id, from_event }: { session_id: number; from_event?: number }) {
    const s = ctx.team.store.getSession(session_id);
    if (!s) return `Error: no session s${session_id}.`;
    const p = ctx.team.store.getProject(s.projectId);
    const pg = ctx.team.page(session_id, from_event);
    const head = `Session s${s.id}: ${s.character} (${s.role})${s.ticketId != null ? ` on #${s.ticketId}` : ''} in ${p?.name ?? '?'}, started ${ymd(s.createdAt)}.`;
    return `${head}\n\n${pg.text || '(nothing from there)'}\n\n${pg.next != null ? `(more from e${pg.next}: read_session with from_event ${pg.next})` : '(end of session)'}`;
  },
  async tickets(ctx, { project, status }: { project: string; status?: string }) {
    const p = projectNamed(ctx, project);
    if (typeof p === 'string') return p;
    const list = ctx.team.store.listTickets(p.id).filter((t) => !status || t.status === status);
    return list.length ? list.map((t) => `${ticketLine(t)} · changed ${ymd(t.updatedAt)}`).join('\n') : 'No tickets.';
  },
  async ticket(ctx, { id }: { id: number }) {
    const t = ctx.team.store.getTicket(id);
    if (!t) return `Error: no ticket #${id}.`;
    const p = ctx.team.store.getProject(t.projectId);
    const verdicts = t.verdicts.map((v) => `- ${ymd(v.at)} ${v.step} by ${v.by}: ${v.ok ? 'passed' : 'changes needed'}${v.summary ? `: ${v.summary}` : ''}`).join('\n');
    const sessions = ctx.team.store.listSessions(t.projectId).filter((s) => s.ticketId === t.id).map((s) => `- s${s.id} ${s.character} (${s.role}), ${ymd(s.createdAt)}`).join('\n');
    return [`In ${p?.name ?? '?'}, created ${ymd(t.createdAt)}, last changed ${ymd(t.updatedAt)}${t.pr ? `, PR #${t.pr}` : ''}.`, ticketText(t),
      `Reviews and QA:\n${verdicts || '(none)'}`, `Sessions:\n${sessions || '(none)'}`].join('\n\n');
  },
  async ask(ctx, { character, project, question }: { character: string; project: string; question: string }) {
    if (ctx.role !== 'chief') return 'Error: only the chief asks characters this way; use send_message.';
    const p = projectNamed(ctx, project);
    if (typeof p === 'string') return p;
    try {
      return ctx.team.askFromChief(ctx, p.id, character, question);
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
};
