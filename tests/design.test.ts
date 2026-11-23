import fs from 'node:fs';
import path from 'node:path';
import { crew, fakeGitHub, git } from './harness';
import { handlers } from '../src/core/teamTools';

const ctxOf = (c: any, s: any) => ({ team: c.team, sessionId: s.id, character: s.character, role: s.role, projectId: c.projectId, ticketId: s.ticketId ?? null });
const sessionOf = (c: any, ticketId: number, role: string) => c.store.listSessions(c.projectId).filter((s: any) => s.ticketId === ticketId && s.role === role).sort((a: any, b: any) => b.id - a.id)[0];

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

describe('design check after review', () => {
  /** A needs-design ticket with its brief, built, committed and reviewed (approved). */
  const reviewed = async (c: any) => {
    const [t0] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('ui'), needsDesign: true }]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    await handlers.submit_design_brief(ctxOf(c, sessionOf(c, t0.id, 'designer')), { brief: 'Archived notes greyed out.' });
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t0.id).worktree;
    fs.writeFileSync(path.join(wt, 'ui.txt'), 'ui');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', 'ui']);
    const shots = path.join(c.home, 'evidence', String(c.projectId), String(t0.id), 'r1-dev');
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, 'archive-list.png'), 'png');
    await c.team.setTicketStatus(t0.id, 'in_review', '', 'Amine', { what: 'Built it.', howTested: 'By hand.' });
    const r = sessionOf(c, t0.id, 'reviewer');
    c.team.reviewerRan.add(`${t0.id}:1`);
    await c.team.pipeline.verdict(t0.id, { sessionId: r.id, character: r.character, role: 'reviewer' }, { summary: 'Clean.', findings: [] });
    return c.store.getTicket(t0.id);
  };

  test('after review the designer checks the build with its screenshots, then QA starts', async () => {
    const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }), designer: true });
    let t = await reviewed(c);
    expect(t.status).toBe('in_design_check');
    const d = sessionOf(c, t.id, 'designer');
    expect(d).toMatchObject({ character: 'Maya', cwd: t.worktree });
    const opts = c.opened.at(-1)!.opts;
    expect(opts.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(opts.systemPromptAppend).toContain('## Design brief (by Maya)\nArchived notes greyed out.');
    expect(opts.systemPromptAppend).toMatch(/## Screenshots of this round\n- .*r1-dev\/archive-list\.png/);
    expect(opts.additionalDirectories).toEqual(expect.arrayContaining([expect.stringMatching(/r1-dev$/)]));
    expect(await handlers.submit_design_check(ctxOf(c, d), { summary: 'Matches the brief.', findings: [{ severity: 'nit', text: 'Icon a bit small.' }] })).toMatch(/posted on the PR/);
    t = c.store.getTicket(t.id);
    expect(c.github.called('comment').at(-1)!.args[2]).toBe('🎨 Design check by Maya: ✅ approved\nMatches the brief.\n\n**Nit** — Icon a bit small.');
    expect(t.status).toBe('in_qa');
    expect(t.verdicts.map((v: any) => [v.step, v.ok])).toEqual([['review', true], ['design', true]]);
  });

  test('a blocking design finding sends the ticket back to the dev', async () => {
    const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }), designer: true });
    let t = await reviewed(c);
    const dev = c.opened.find((o: any) => o.opts.cwd === t.worktree && o.opts.systemPromptAppend.startsWith('Amine'))!;
    await handlers.submit_design_check(ctxOf(c, sessionOf(c, t.id, 'designer')), { summary: 'Empty state missing.', findings: [{ severity: 'blocking', text: 'No "Nothing archived yet." message.' }] });
    t = c.store.getTicket(t.id);
    expect(t).toMatchObject({ status: 'changes_needed', failures: 1, round: 2 });
    expect(c.store.listEvents(sessionOf(c, t.id, 'dev').id).map((e: any) => e.event.text ?? '').join('\n')).toContain('Design check by Maya asked for changes');
    expect(dev).toBeTruthy();
  });

  test('only the designer, during the check, can submit it', async () => {
    const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }), designer: true });
    const t = await reviewed(c);
    expect(await handlers.submit_design_check(ctxOf(c, sessionOf(c, t.id, 'dev')), { summary: 'x', findings: [] })).toMatch(/^Error/);
  });
});

test("a designer's timeline shows the tickets they designed, with the check's result", async () => {
  const { timeline } = await import('../src/core/timeline');
  const c = await crew({ designer: true });
  const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('ui'), needsDesign: true }]);
  c.store.updateTicket(t.id, { status: 'in_qa', designer: 'Maya', verdicts: [{ by: 'Maya', step: 'design', ok: true, notes: 'Matches.', summary: 'Matches.', at: 1 }] });
  expect(timeline(c.store, c.projectId, 'Maya')).toEqual([expect.objectContaining({ ticketId: t.id, role: 'designer', result: 'design approved: Matches.' })]);
});
