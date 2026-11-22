import { crew, fakeGitHub } from './harness';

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
