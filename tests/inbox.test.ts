import fs from 'node:fs';
import path from 'node:path';
import { crew, git } from './harness';

test('ask_human creates an open question; answering delivers to the asker and resolves it', async () => {
  const { team, opened, projectId, twoDevs } = await crew();
  const { a, amine } = await twoDevs();
  const s = team.store.sessionForTicket(a.id)!;
  amine.opts.onEnd(); // idle: the answer must wake it
  const id = team.askHuman(projectId, s.id, 'Amine', 'Show the count on empty notes?', ['yes', 'no']);
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ id, kind: 'question', options: ['yes', 'no'], sessionIds: [s.id], ticketId: a.id })]);
  const before = opened.length;
  team.answer(id, 'no');
  expect(opened.length).toBe(before + 1);
  expect(opened.at(-1)!.send).toHaveBeenCalledWith(expect.stringMatching(/Show the count on empty notes\?.*no/s));
  expect(team.inbox(projectId)).toEqual([]);
});

test('a blocked ticket creates an alert', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { a } = await twoDevs();
  await team.setTicketStatus(a.id, 'blocked', 'Need the API shape', 'Amine');
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'alert', ticketId: a.id, text: expect.stringMatching(/blocked.*Need the API shape/s) })]);
});

test('a proposed plan is an inbox item until approved', async () => {
  const { team, projectId, draft } = await crew();
  const lead = team.startPlan(projectId, 'Lea', 'stuff');
  team.proposePlan(projectId, lead.id, [draft('a')]);
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'plan', text: expect.stringMatching(/Lea proposed 1 ticket/) })]);
  team.approvePlan(projectId);
  expect(team.inbox(projectId).filter((i) => i.kind === 'plan')).toEqual([]);
});

test('a ticket ready for review is an inbox item until merged', async () => {
  const { team, store, projectId, twoDevs } = await crew();
  const { a } = await twoDevs();
  const wt = store.getTicket(a.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'x.txt'), 'x');
  git(wt, ['add', 'x.txt']);
  git(wt, ['commit', '-qm', 'x']);
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine');
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'review', ticketId: a.id, text: expect.stringMatching(/ready to merge.*Amine/s) })]);
  await team.merge(a.id);
  expect(team.inbox(projectId)).toEqual([]);
});

test('a permission item resolves with the permission', async () => {
  const { team, mgr, projectId, twoDevs } = await crew();
  const { amine } = await twoDevs();
  const asked = amine.opts.onPermission('Edit', { file_path: '/etc/hosts' }, new AbortController().signal);
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'permission', text: expect.stringMatching(/Amine wants to use Edit/) })]);
  mgr.resolvePermission(mgr.pendingPermissions()[0].requestId, 'deny');
  await asked;
  expect(team.inbox(projectId)).toEqual([]);
});

test('a loop-guard alert can be resumed', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { a, amine, nora } = await twoDevs();
  for (let i = 0; i < 6; i++) team.sendMessage(projectId, i % 2 ? 'Nora' : 'Amine', i % 2 ? 'Amine' : 'Nora', `m${i}`, a.id);
  const [alert] = team.inbox(projectId);
  expect(alert.kind).toBe('alert');
  team.resume(alert.id);
  expect(amine.send).toHaveBeenLastCalledWith(expect.stringMatching(/^Continue/));
  expect(nora.send).toHaveBeenLastCalledWith(expect.stringMatching(/^Continue/));
  expect(team.inbox(projectId)).toEqual([]);
  expect(() => team.sendMessage(projectId, 'Amine', 'Nora', 'ok', a.id)).not.toThrow();
});

test('items are per project, and stale permission items are cleared on restart', async () => {
  const { team, store, projectId, twoDevs } = await crew();
  const { amine } = await twoDevs();
  void amine.opts.onPermission('Edit', {}, new AbortController().signal);
  const other = store.addProject('/tmp/other-project');
  expect(team.inbox(other.id)).toEqual([]);
  expect(team.inbox(projectId)).toHaveLength(1);
  team.recover();
  expect(team.inbox(projectId)).toEqual([]);
});
