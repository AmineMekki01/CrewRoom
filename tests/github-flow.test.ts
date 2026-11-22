import fs from 'node:fs';
import path from 'node:path';
import { crew, fakeGitHub, git } from './harness';

const ghCrew = () => crew({ github: fakeGitHub({ repo: 'me/notes' }) });

test('setup records the GitHub repo and the detected app command', async () => {
  const { store, projectId } = await ghCrew();
  expect(store.getProject(projectId)!.githubRepo).toBe('me/notes');
  const local = await crew();
  expect(local.store.getProject(local.projectId)!.githubRepo).toBeNull();
});

test('approval creates one issue per ticket with the checklist and footer', async () => {
  const { team, store, github, projectId, draft } = await ghCrew();
  const [a, b] = team.proposePlan(projectId, 0, [draft('a'), draft('b', 'Nora')]);
  await team.approvePlan(projectId);
  expect(github.called('createIssue').map((c) => c.args[1])).toEqual(['Ticket a', 'Ticket b']);
  const body = github.called('createIssue')[0].args[2] as string;
  expect(body).toContain('spec');
  expect(body).toContain('- [ ] works');
  expect(body).toContain(`Tracked by Crewroom (ticket #${a.id}).`);
  expect(store.getTicket(a.id)!.issue).toEqual(expect.any(Number));
  expect(store.getTicket(b.id)!.issue).not.toBe(store.getTicket(a.id)!.issue);
});

test('approval assigns a reviewer and QA who did not build the ticket', async () => {
  const { team, store, projectId, draft } = await ghCrew();
  const [a, b] = team.proposePlan(projectId, 0, [draft('a', 'Amine'), draft('b', 'Nora')]);
  await team.approvePlan(projectId);
  expect(store.getTicket(a.id)).toMatchObject({ reviewer: 'Lea', qa: expect.stringMatching(/^(Kai|Nora)$/) });
  expect(store.getTicket(b.id)).toMatchObject({ reviewer: 'Lea', qa: 'Kai' });
});

test('issue creation failure still approves and raises an alert', async () => {
  const { team, store, github, projectId, draft } = await ghCrew();
  const [a] = team.proposePlan(projectId, 0, [draft('a')]);
  github.failNext('createIssue');
  await team.approvePlan(projectId);
  expect(store.getTicket(a.id)!.status).not.toBe('planned');
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'alert', text: expect.stringMatching(/Couldn't create GitHub issues: .*502.*run anyway/s) })]);
});

test('projects without a GitHub remote get no issues', async () => {
  const { team, github, projectId, draft } = await crew();
  team.proposePlan(projectId, 0, [draft('a')]);
  await team.approvePlan(projectId);
  expect(github.called('createIssue')).toEqual([]);
});

test('abandon closes the issue', async () => {
  const { team, store, github, projectId, draft } = await ghCrew();
  const [a] = team.proposePlan(projectId, 0, [draft('a')]);
  await team.approvePlan(projectId);
  await team.tick(projectId);
  const issue = store.getTicket(a.id)!.issue;
  await team.abandonTicket(a.id);
  expect(github.called('closeIssue')).toEqual([{ method: 'closeIssue', args: [expect.any(String), issue, 'Abandoned in Crewroom.'] }]);
});

test('setDevCommand stores a trimmed command, empty clears it', async () => {
  const { team, projectId } = await ghCrew();
  expect(team.setDevCommand(projectId, '  npm run dev -- --port $PORT ').devCommand).toBe('npm run dev -- --port $PORT');
  expect(team.setDevCommand(projectId, '  ').devCommand).toBeNull();
});

test('projects set up before Stage 3 get their GitHub repo and app command at startup', async () => {
  const { team, store, projectId } = await crew({ github: fakeGitHub({ repo: 'me/notes' }) });
  store.updateProject(projectId, { githubRepo: null, devCommand: null }); // as left by Stage 2
  fs.writeFileSync(path.join(store.getProject(projectId)!.path, 'package.json'), JSON.stringify({ dependencies: { expo: '51' } }));
  await team.refreshProjects();
  expect(store.getProject(projectId)).toMatchObject({ githubRepo: 'me/notes', devCommand: 'npx expo start --web --port $PORT' });
});

test('refreshing keeps a command the user set', async () => {
  const { team, store, projectId } = await crew({ github: fakeGitHub({ repo: 'me/notes' }) });
  team.setDevCommand(projectId, 'npm run web -- --port $PORT');
  await team.refreshProjects();
  expect(store.getProject(projectId)!.devCommand).toBe('npm run web -- --port $PORT');
});

test('a Stage 2 ticket waiting for a local merge goes through the PR flow once the project is on GitHub', async () => {
  const { team, store, github, projectId, draft, opened } = await crew(); // starts local (no GitHub)
  const [t] = team.proposePlan(projectId, 0, [draft('a')]);
  await team.approvePlan(projectId);
  await team.tick(projectId);
  const wt = store.getTicket(t.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'x.txt'), 'x');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-qm', 'x']);
  await team.setTicketStatus(t.id, 'in_review', 'Done locally.', 'Amine');
  store.updateTicket(t.id, { reviewer: null, qa: null }); // approved before reviewers existed
  expect(store.getTicket(t.id)!.pr).toBeNull();
  (github.gh as any).repoOf = async () => 'me/notes'; // the user logs in to gh / the remote is detected
  store.updateProject(projectId, { githubRepo: null });
  await team.refreshProjects();
  const after = store.getTicket(t.id)!;
  expect(after).toMatchObject({ status: 'in_review', pr: expect.any(Number), reviewer: 'Lea' });
  expect(store.listSessions(projectId).some((s) => s.role === 'reviewer' && s.ticketId === t.id)).toBe(true);
});
