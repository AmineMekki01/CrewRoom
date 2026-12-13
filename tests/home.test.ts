import fs from 'node:fs';
import path from 'node:path';
import { crew, git, tmp } from './harness';

/** A second project in the same Crewroom, set up like the first. */
async function second(c: Awaited<ReturnType<typeof crew>>) {
  const dir = tmp('proj2-');
  fs.writeFileSync(path.join(dir, 'App.js'), 'app');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  const p = c.store.addProject(dir);
  await c.team.setupProject(p.id);
  return p.id;
}

test('Home lists every project with what waits on you, most urgent first, and leaves updates out', async () => {
  const c = await crew();
  const other = await second(c);
  c.team.addItem({ projectId: c.projectId, kind: 'alert', text: 'Something broke', sessionIds: [] });
  c.team.addItem({ projectId: c.projectId, kind: 'question', text: 'Which colour?', sessionIds: [] });
  c.team.addItem({ projectId: c.projectId, kind: 'memory', text: 'Learned a thing', sessionIds: [] });
  c.team.addItem({ projectId: other, kind: 'review', text: 'Ready', sessionIds: [] });
  const h = c.team.home();
  expect(h.projects.map((p) => p.projectId)).toEqual([c.projectId, other]);
  expect(h.projects[0].waiting.map((i) => i.kind)).toEqual(['question', 'alert']);
  expect(h.projects[1].waiting.map((i) => i.text)).toEqual(['Ready']);
  expect(h.waiting).toBe(3);
});

test('Home counts tickets, shows who is working, and adds up today\'s cost per project', async () => {
  const c = await crew();
  const other = await second(c);
  const { amine } = await c.twoDevs();
  amine.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 1.25, inputTokens: 10, outputTokens: 5 });
  const h = c.team.home();
  const [mine, idle] = h.projects;
  expect(mine).toMatchObject({ inProgress: 2, inReview: 0, costToday: 1.25 });
  expect(mine.working.map((w) => w.character)).toEqual(['Nora']); // Amine's turn ended: he is not working now
  expect(idle).toMatchObject({ projectId: other, inProgress: 0, working: [], costToday: 0 });
  expect(h.agents).toEqual({ busy: 2, max: 6 });
});

test('the cap on agents across projects holds a ticket in another project until one is free', async () => {
  const c = await crew();
  const other = await second(c);
  expect(c.team.setMaxAgents(1)).toBe(1);
  const [a] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Amine')]);
  c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const [b] = c.team.proposePlan(other, 0, [c.draft('b', 'Nora')]);
  c.team.approvePlan(other);
  await c.team.tick(other);
  expect(c.store.getTicket(a.id)!.status).toBe('in_progress');
  expect(c.store.getTicket(b.id)!.status).toBe('approved');
  expect(c.team.home().agents).toEqual({ busy: 1, max: 1 });
  // The first ticket leaves: the one waiting in the other project starts by itself.
  await c.team.abandonTicket(a.id);
  await vi.waitFor(() => expect(c.store.getTicket(b.id)!.status).toBe('in_progress'));
});

test('the cap is kept between 1 and 24 and survives a restart of the team', async () => {
  const c = await crew();
  expect(c.team.setMaxAgents(0)).toBe(1);
  expect(c.team.setMaxAgents(99)).toBe(24);
  expect(c.store.getSetting('max_agents')).toBe('24');
});

test("permission cards left from before Crewroom restarted are cleared: their agent can't be answered any more", async () => {
  const c = await crew();
  c.team.addItem({ projectId: c.projectId, kind: 'permission', requestId: 'gone', text: 'Lea wants to reach github.com', sessionIds: [] });
  c.team.addItem({ projectId: c.projectId, kind: 'alert', text: 'Something broke', sessionIds: [] });
  c.team.clearStalePermissions();
  expect(c.team.inbox(c.projectId).map((i) => i.kind)).toEqual(['alert']);
});
