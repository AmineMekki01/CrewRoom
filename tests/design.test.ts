import fs from 'node:fs';
import path from 'node:path';
import { crew, fakeGitHub, git } from './harness';
import { handlers } from '../src/core/teamTools';

const ctxOf = (c: any, s: any) => ({ team: c.team, sessionId: s.id, character: s.character, role: s.role, projectId: c.projectId, ticketId: s.ticketId ?? null });
const sessionOf = (c: any, ticketId: number, role: string) => c.store.listSessions(c.projectId).filter((s: any) => s.ticketId === ticketId && s.role === role).at(-1);

test('the lead can mark tickets as needing design, and characters can be designers', async () => {
  const c = await crew({ designer: true });
  expect(c.team.characters().find((x: any) => x.name === 'Maya')!.roles).toEqual(['designer']);
  const lead = c.team.startPlan(c.projectId, 'Lea', 'Archive view');
  const out = await handlers.create_tickets(ctxOf(c, lead), { tickets: [
    { ...c.draft('ui'), needsDesign: true }, c.draft('data'),
  ] });
  expect(out).toMatch(/^Proposed 2 tickets/);
  expect(c.store.listTickets(c.projectId).map((t: any) => [t.title, t.needsDesign, t.designBrief])).toEqual([['Ticket ui', true, null], ['Ticket data', false, null]]);
  expect(c.opened.at(-1)!.opts.systemPromptAppend).toContain('needsDesign');
});
