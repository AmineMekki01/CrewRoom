import fs from 'node:fs';
import path from 'node:path';
import { crew, fakeGitHub, git } from './harness';

async function ghCrew() {
  const c = await crew({ github: fakeGitHub({ repo: 'me/notes' }) });
  /** One ticket for Amine (reviewer Lea, QA Kai or Nora), started, with a commit, then marked done. */
  const done = async (draftKey = 'a', assignee = 'Amine') => {
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft(draftKey, assignee)]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, `${draftKey}.txt`), draftKey);
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', `work ${draftKey}`]);
    await c.team.setTicketStatus(t.id, 'in_review', 'Built it. Tested by hand.', assignee);
    return c.store.getTicket(t.id)!;
  };
  const sessionOf = (ticketId: number, role: string) =>
    c.store.listSessions(c.projectId).find((s) => s.ticketId === ticketId && s.role === role);
  const fakeOf = (sessionId: number) => c.opened.find((o) => (o as any).sessionId === sessionId || o.opts.cwd === c.store.getSession(sessionId)!.cwd)!;
  return { ...c, done, sessionOf, fakeOf };
}

const reviewer = (c: any, t: any) => {
  const s = c.sessionOf(t.id, 'reviewer');
  return { sessionId: s.id, character: s.character, role: 'reviewer' as const };
};
const qa = (c: any, t: any) => {
  const s = c.sessionOf(t.id, 'qa');
  return { sessionId: s.id, character: s.character, role: 'qa' as const };
};

test('dev done pushes, opens a PR that closes the issue, and starts the reviewer', async () => {
  const c = await ghCrew();
  const t = await c.done();
  expect(c.github.called('pushBranch')).toEqual([{ method: 'pushBranch', args: [c.proj, t.branch] }]);
  const [pr] = c.github.called('createPr');
  expect(pr.args[1]).toMatchObject({ head: t.branch, base: 'main', title: 'Ticket a' });
  expect((pr.args[1] as any).body).toMatch(/Built it[\s\S]*## Acceptance criteria[\s\S]*- \[ \] works[\s\S]*Closes #\d+/);
  expect(t).toMatchObject({ status: 'in_review', pr: expect.any(Number) });
  const r = c.sessionOf(t.id, 'reviewer')!;
  expect(r).toMatchObject({ character: 'Lea', cwd: t.worktree });
  const ro = c.opened.at(-1)!.opts;
  expect(ro.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit']));
  expect(ro.sandbox!.filesystem!.denyWrite).toContain(t.worktree);
  expect(c.team.inbox(c.projectId)).toEqual([]);
});

test('review approval posts the verdict and starts QA in a detached worktree with Playwright', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'Clean and tested.' });
  expect(c.github.called('comment').at(-1)!.args).toEqual([c.proj, t.pr, '🔍 Review by Lea: ✅ approved\n\nClean and tested.']);
  expect(t.status).toBe('in_qa');
  expect(t.verdicts).toEqual([expect.objectContaining({ by: 'Lea', step: 'review', ok: true })]);
  const q = c.sessionOf(t.id, 'qa')!;
  expect(q.cwd).toMatch(/-qa$/);
  const qo = c.opened.at(-1)!.opts;
  expect(qo.cwd).toBe(q.cwd);
  expect(qo.mcpServers!.playwright).toMatchObject({ command: 'npx', args: expect.arrayContaining(['@playwright/mcp@0.0.86', '--isolated']) });
  expect(qo.allowedTools).toContain('mcp__playwright');
  expect(qo.env!.PORT).toBe(String(t.port! + 5));
  expect(git(q.cwd!, ['rev-parse', 'HEAD'])).toBe(git(t.worktree!, ['rev-parse', 'HEAD']));
});

test('QA approval makes the ticket ready and tells the user', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  t = await c.team.pipeline.verdict(t.id, qa(c, t), { ok: true, notes: 'All good.', scenarios: { passed: 5, total: 5 } });
  expect(c.github.called('comment').at(-1)!.args[2]).toMatch(/^🧪 QA by (Kai|Nora): ✅ approved \(5\/5 scenarios\)\n\nAll good\.$/);
  expect(t.status).toBe('ready_to_merge');
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({
    kind: 'review', text: expect.stringMatching(/^PR #\d+ "Ticket a" ready: built by Amine · reviewed by Lea ✅ · QA by (Kai|Nora) ✅ \(5\/5 scenarios\)$/),
  })]);
});

test('changes needed goes back to the same dev with the notes', async () => {
  const c = await ghCrew();
  let t = await c.done();
  const dev = c.opened.find((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits')!;
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: 'Missing the empty-note case.' });
  expect(t).toMatchObject({ status: 'changes_needed', failures: 1 });
  expect(c.github.called('comment').at(-1)!.args[2]).toBe('🔍 Review by Lea: ❌ changes needed\n\nMissing the empty-note case.');
  const last = c.opened.filter((o) => o.opts.cwd === t.worktree && o.opts.permissionMode === 'acceptEdits').at(-1)!;
  expect([...dev.send.mock.calls, ...last.send.mock.calls].flat().join('\n')).toMatch(/Review by Lea asked for changes: Missing the empty-note case\./);
});

test('second round force-pushes and reuses the PR', async () => {
  const c = await ghCrew();
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: 'fix it' });
  fs.writeFileSync(path.join(t.worktree!, 'fix.txt'), 'fix');
  git(t.worktree!, ['add', '-A']);
  git(t.worktree!, ['commit', '-qm', 'fix']);
  await c.team.setTicketStatus(t.id, 'in_review', 'Fixed.', 'Amine');
  expect(c.github.called('createPr')).toHaveLength(1);
  expect(c.github.called('pushBranch')).toHaveLength(2);
  expect(c.store.getTicket(t.id)!.status).toBe('in_review');
});

test('three failures block the ticket and alert', async () => {
  const c = await ghCrew();
  let t = await c.done();
  for (let i = 1; i <= 3; i++) {
    t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: false, notes: `round ${i}` });
    if (i < 3) {
      fs.writeFileSync(path.join(t.worktree!, `r${i}.txt`), 'x');
      git(t.worktree!, ['add', '-A']);
      git(t.worktree!, ['commit', '-qm', `r${i}`]);
      await c.team.setTicketStatus(t.id, 'in_review', 'again', 'Amine');
      t = c.store.getTicket(t.id)!;
    }
  }
  expect(t).toMatchObject({ status: 'blocked', failures: 3 });
  expect(c.team.inbox(c.projectId)).toEqual([expect.objectContaining({ kind: 'alert', text: expect.stringMatching(/failed review or QA 3 times\. Last notes: round 3/) })]);
});

test('push or PR failure blocks the ticket with the error', async () => {
  const c = await ghCrew();
  c.github.failNext('createPr');
  const t = await c.done();
  expect(t).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/Couldn't push or open the PR: createPr failed/) });
});

test('review and QA start even when the dev limit is full', async () => {
  const c = await ghCrew();
  c.team.setMaxConcurrent(c.projectId, 1);
  const t = await c.done();
  expect(c.sessionOf(t.id, 'reviewer')).toBeDefined();
});

test('dev sessions on GitHub projects get the Playwright server', async () => {
  const c = await ghCrew();
  const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const dev = c.opened.find((o) => o.opts.cwd === c.store.getTicket(t.id)!.worktree)!;
  expect(dev.opts.mcpServers!.playwright).toBeDefined();
});

test('only the assigned reviewer, at the review step, can give a review verdict', async () => {
  const c = await ghCrew();
  const t = await c.done();
  await expect(c.team.pipeline.verdict(t.id, { sessionId: 999, character: 'Kai', role: 'qa' }, { ok: true, notes: '' }))
    .rejects.toThrow(/isn't waiting for QA/);
});

test('dev and QA run the real app on their own ports from their own folders', async () => {
  const c = await ghCrew();
  c.team.setDevCommand(c.projectId, `node -e "require('http').createServer((q,s)=>s.end(process.cwd())).listen(process.env.PORT)"`);
  let t = await c.done();
  t = await c.team.pipeline.verdict(t.id, reviewer(c, t), { ok: true, notes: 'ok' });
  const q = c.sessionOf(t.id, 'qa')!;
  const base = { team: c.team, projectId: c.projectId, ticketId: t.id };
  const devUrl = await c.team.startApp({ ...base, sessionId: 1, character: 'Amine', role: 'dev' });
  const qaUrl = await c.team.startApp({ ...base, sessionId: q.id, character: q.character, role: 'qa' });
  try {
    expect(devUrl).toBe(`http://localhost:${t.port}`);
    expect(qaUrl).toBe(`http://localhost:${t.port! + 5}`);
    expect(fs.realpathSync(await (await fetch(devUrl)).text())).toBe(fs.realpathSync(t.worktree!));
    expect(fs.realpathSync(await (await fetch(qaUrl)).text())).toBe(fs.realpathSync(q.cwd!));
  } finally {
    c.apps.stopAll();
  }
});
