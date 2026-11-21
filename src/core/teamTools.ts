import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Store } from './store';
import type { Character, Role, Ticket, TicketDraft } from '../shared/types';

/** What the crew tools need from the team orchestrator (Team implements it; tests fake it). */
export interface TeamPort {
  store: Store;
  characters(): Character[];
  proposePlan(projectId: number, leadSessionId: number, drafts: TicketDraft[]): Ticket[];
  setTicketStatus(ticketId: number, status: 'in_review' | 'blocked', notes: string, by: string): Promise<Ticket>;
  rosterText(projectId: number): string;
}

/** Who is calling: fixed per session, so an agent can't act as someone else. */
export interface ToolCtx { team: TeamPort; sessionId: number; character: string; role: Role; projectId: number; ticketId: number | null }

const draftShape = z.object({
  key: z.string().describe('Short id for this ticket inside the plan, used by dependsOn'),
  title: z.string(),
  spec: z.string().describe('What to build and why, in enough detail for a dev who has not seen the spec'),
  acceptance: z.array(z.string()).describe('Checkable acceptance criteria'),
  dependsOn: z.array(z.string()).describe('Keys of tickets that must be merged first'),
  assignee: z.string().describe('Name of the dev to build it'),
});

const shapes = {
  create_tickets: { tickets: z.array(draftShape) },
  list_tickets: {},
  get_ticket: { id: z.number() },
  update_ticket: { id: z.number(), status: z.enum(['in_review', 'blocked']), notes: z.string() },
  team_status: {},
};

const describe: Record<keyof typeof shapes, string> = {
  create_tickets: 'Lead only: propose the whole ticket plan at once. The user reviews and approves it before work starts.',
  list_tickets: 'List the project tickets with status and assignee.',
  get_ticket: 'Read one ticket in full.',
  update_ticket: 'Set your own ticket to in_review (work committed and tested) or blocked (say why in notes).',
  team_status: 'Who is working on what right now.',
};

export const TOOL_NAMES = Object.keys(shapes) as (keyof typeof shapes)[];

const ticketLine = (t: Ticket) => `#${t.id} [${t.status}] ${t.title} — ${t.assignee}${t.dependsOn.length ? ` (needs ${t.dependsOn.map((d) => `#${d}`).join(', ')})` : ''}`;
const ticketText = (t: Ticket) =>
  `${ticketLine(t)}\n\n${t.spec}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- ${a}`).join('\n')}${t.notes ? `\n\nNotes: ${t.notes}` : ''}`;

type Handler = (ctx: ToolCtx, args: any) => Promise<string>;

/** The crew tools as plain functions. Errors come back as text starting with "Error:" so the agent can fix them. */
export const handlers: Record<keyof typeof shapes, Handler> = {
  async create_tickets(ctx, { tickets }: { tickets: TicketDraft[] }) {
    if (ctx.role !== 'lead') return 'Error: only the lead can create tickets.';
    const devs = ctx.team.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    const wrong = tickets.filter((t) => !devs.includes(t.assignee));
    if (wrong.length) return `Error: ${wrong.map((t) => t.assignee).join(', ')} can't take dev tickets. Assign to one of: ${devs.join(', ')}.`;
    const made = ctx.team.proposePlan(ctx.projectId, ctx.sessionId, tickets);
    return `Proposed ${made.length} ticket${made.length === 1 ? '' : 's'}. The user will review and approve the plan.\n${made.map(ticketLine).join('\n')}`;
  },
  async list_tickets(ctx) {
    const all = ctx.team.store.listTickets(ctx.projectId);
    return all.length ? all.map(ticketLine).join('\n') : 'No tickets yet.';
  },
  async get_ticket(ctx, { id }: { id: number }) {
    const t = ctx.team.store.getTicket(id);
    return t && t.projectId === ctx.projectId ? ticketText(t) : `Error: no ticket #${id} in this project.`;
  },
  async update_ticket(ctx, { id, status, notes }: { id: number; status: 'in_review' | 'blocked'; notes: string }) {
    if (ctx.ticketId !== id) return `Error: you can only update your own ticket${ctx.ticketId ? ` (#${ctx.ticketId})` : ''}.`;
    try {
      const t = await ctx.team.setTicketStatus(id, status, notes, ctx.character);
      return `Ticket #${t.id} is now ${t.status}.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async team_status(ctx) {
    return ctx.team.rosterText(ctx.projectId) || 'Nobody is working right now.';
  },
};

async function run(name: keyof typeof shapes, ctx: ToolCtx, args: unknown) {
  let text: string;
  try {
    text = await handlers[name](ctx, args);
  } catch (e) {
    text = `Error: ${(e as Error).message}`;
  }
  return { content: [{ type: 'text' as const, text }], isError: text.startsWith('Error:') };
}

/** One in-process MCP server per session, named "crew"; its tools appear to the agent as mcp__crew__<name>. */
export function crewServer(ctx: ToolCtx) {
  return createSdkMcpServer({
    name: 'crew',
    tools: TOOL_NAMES.map((name) => tool(name, describe[name], shapes[name], (args) => run(name, ctx, args))),
  });
}
