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

describe('design brief before the build', () => {
  const planUi = async (c: any, n = 1) => {
    const made = c.team.proposePlan(c.projectId, 0, Array.from({ length: n }, (_, i) => ({ ...c.draft(`ui${i}`), needsDesign: true })));
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    return made.map((t: any) => c.store.getTicket(t.id));
  };

  test('a ticket that needs design gets a brief before the dev starts, and the dev builds from it', async () => {
    const c = await crew({ designer: true });
    let [t] = await planUi(c);
    expect(t).toMatchObject({ status: 'in_design', designer: 'Maya', worktree: null });
    const d = sessionOf(c, t.id, 'designer');
    expect(d).toMatchObject({ character: 'Maya', cwd: c.proj });
    const fake = c.opened.at(-1)!;
    expect(fake.opts.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(fake.send).toHaveBeenCalledWith(expect.stringContaining(`Write the design brief for ticket #${t.id}`));
    expect(await handlers.submit_design_brief(ctxOf(c, sessionOf(c, t.id, 'dev') ?? { ...d, role: 'dev' }), { brief: 'x' })).toMatch(/^Error/);
    expect(await handlers.submit_design_brief(ctxOf(c, d), { brief: 'One list, archived notes greyed out. Empty: "Nothing archived yet."' })).toMatch(/dev builds from it/);
    await c.team.tick(c.projectId);
    t = c.store.getTicket(t.id);
    expect(t).toMatchObject({ status: 'in_progress', designBrief: 'One list, archived notes greyed out. Empty: "Nothing archived yet."' });
    expect(fake.close).toHaveBeenCalled();
    const dev = c.opened.find((o: any) => o.opts.cwd === t.worktree)!;
    expect(dev.opts.systemPromptAppend).toContain('## Design brief (by Maya)\nOne list, archived notes greyed out.');
  });

  test('without a designer, a ticket that needs design goes straight to the dev', async () => {
    const c = await crew();
    const [t] = await planUi(c);
    expect(t.status).toBe('in_progress');
  });

  test('a ticket in design counts toward the running limit', async () => {
    const c = await crew({ designer: true });
    c.team.setMaxConcurrent(c.projectId, 1);
    const [a, b] = await planUi(c, 2);
    expect([a.status, b.status]).toEqual(['in_design', 'approved']);
  });

  test('a designer who stops without a brief is flagged', async () => {
    const c = await crew({ designer: true });
    const [t] = await planUi(c);
    c.opened.at(-1)!.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
    expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({ kind: 'alert', ticketId: t.id, text: expect.stringContaining('Maya stopped without a design brief') })]);
  });
});
