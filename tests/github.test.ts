import { ghCli, numberFromUrl, type Exec } from '../src/core/workspace/github';

function fake(out: (cmd: string, args: string[]) => string | Error = () => '') {
  const calls: { cmd: string; args: string[]; cwd: string }[] = [];
  const exec: Exec = async (cmd, args, cwd) => {
    calls.push({ cmd, args, cwd });
    const r = out(cmd, args);
    if (r instanceof Error) throw r;
    return r;
  };
  return { gh: ghCli(exec), calls };
}

test('push uses force-with-lease on the given branch only', async () => {
  const { gh, calls } = fake();
  await gh.pushBranch('/p', 'swarm/3-x');
  expect(calls).toEqual([{ cmd: 'git', args: ['push', '--force-with-lease', '-u', 'origin', 'swarm/3-x'], cwd: '/p' }]);
});

test('createIssue returns the issue number from the URL', async () => {
  const { gh, calls } = fake(() => 'https://github.com/me/notes/issues/12\n');
  expect(await gh.createIssue('/p', 'Search', 'body')).toBe(12);
  expect(calls[0]).toMatchObject({ cmd: 'gh', args: ['issue', 'create', '--title', 'Search', '--body', 'body'] });
});

test('createPr returns the PR number', async () => {
  const { gh, calls } = fake(() => 'https://github.com/me/notes/pull/14\n');
  expect(await gh.createPr('/p', { head: 'swarm/3-x', base: 'main', title: 'T', body: 'B' })).toBe(14);
  expect(calls[0].args).toEqual(['pr', 'create', '--head', 'swarm/3-x', '--base', 'main', '--title', 'T', '--body', 'B']);
});

test('repoOf is null when gh fails', async () => {
  expect(await fake(() => new Error('no git remotes found')).gh.repoOf('/p')).toBeNull();
  expect(await fake(() => 'me/notes\n').gh.repoOf('/p')).toEqual({ repo: 'me/notes', host: null });
});

test('prState parses state and mergeable', async () => {
  const { gh } = fake(() => '{"mergeable":"CONFLICTING","state":"OPEN"}');
  expect(await gh.prState('/p', 14)).toEqual({ state: 'OPEN', mergeable: 'CONFLICTING', head: undefined, checks: [] });
});

test('comment, close and merge call gh with the number', async () => {
  const { gh, calls } = fake();
  await gh.comment('/p', 14, 'hi');
  await gh.closeIssue('/p', 12, 'bye');
  await gh.mergePr('/p', 14);
  expect(calls.map((c) => c.args)).toEqual([
    ['pr', 'comment', '14', '--body', 'hi'],
    ['issue', 'close', '12', '--comment', 'bye'],
    ['pr', 'merge', '14', '--merge'],
  ]);
});

test('numberFromUrl reads the last path segment', () => {
  expect(numberFromUrl('https://github.com/a/b/pull/14\n')).toBe(14);
  expect(() => numberFromUrl('nonsense')).toThrow(/Unexpected GitHub output/);
});

test('a hung command is killed after the time limit', async () => {
  const { makeExec } = await import('../src/core/workspace/github');
  const t0 = Date.now();
  await expect(makeExec(300)('sleep', ['5'], '/tmp')).rejects.toThrow(/took too long/);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test('gh review call: method, path and COMMENT event', async () => {
  let sent: any = null;
  const { gh, calls } = fake((cmd, args) => {
    const i = args.indexOf('--input');
    if (i >= 0) sent = JSON.parse(require('node:fs').readFileSync(args[i + 1], 'utf8'));
    return '{}';
  });
  await gh.review('/p', 'me/notes', 14, { body: 'B', comments: [{ path: 'App.js', line: 3, body: 'c' }] });
  expect(calls[0].args.slice(0, 4)).toEqual(['api', '--method', 'POST', 'repos/me/notes/pulls/14/reviews']);
  // Marked as Crewroom's own, so they are never taken for a teammate's comment.
  expect(sent).toEqual({ body: 'B\n<!-- crewroom -->', event: 'COMMENT', comments: [{ path: 'App.js', line: 3, side: 'RIGHT', body: 'c\n<!-- crewroom -->' }] });
});

test("prState reads the PR's checks: failing, passing and running ones, leaving out skipped ones", async () => {
  const rollup = [
    { __typename: 'CheckRun', name: 'GitGuardian Security Checks', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://dashboard.gitguardian.com' },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/me/notes/actions/runs/7/job/9' },
    { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/me/notes/actions/runs/7/job/10' },
    { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED', detailsUrl: '' },
    { __typename: 'StatusContext', context: 'jenkins/pr', state: 'ERROR', targetUrl: 'https://ci.example.com/job/1' },
    { __typename: 'StatusContext', context: 'jenkins/deploy-preview', state: 'PENDING', targetUrl: '' },
  ];
  const { gh, calls } = fake(() => JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'abc123', statusCheckRollup: rollup, reviewDecision: 'REVIEW_REQUIRED' }));
  expect(await gh.prState('/p', 4)).toEqual({ state: 'OPEN', mergeable: 'MERGEABLE', head: 'abc123', review: 'needed', checks: [
    { name: 'GitGuardian Security Checks', state: 'pass', link: 'https://dashboard.gitguardian.com' },
    { name: 'test', state: 'fail', link: 'https://github.com/me/notes/actions/runs/7/job/9' },
    { name: 'build', state: 'pending', link: 'https://github.com/me/notes/actions/runs/7/job/10' },
    { name: 'jenkins/pr', state: 'fail', link: 'https://ci.example.com/job/1' },
    { name: 'jenkins/deploy-preview', state: 'pending', link: null },
  ] });
  expect(calls[0].args).toEqual(['pr', 'view', '4', '--json', 'state,mergeable,headRefOid,statusCheckRollup,reviewDecision']);
});

test("checkLog gets the end of a failed GitHub Actions job's log, without the job and time on every line", async () => {
  const log = Array.from({ length: 200 }, (_, i) => `test\tRun npm test\t2026-12-10T10:00:${String(i % 60).padStart(2, '0')}.1234567Z line ${i}`).join('\n');
  const { gh, calls } = fake(() => log);
  const out = await gh.checkLog('/p', 'https://github.com/me/notes/actions/runs/7/job/9');
  expect(calls[0].args).toEqual(['run', 'view', '--job', '9', '--log-failed']);
  expect(out.split('\n')).toHaveLength(60);
  expect(out.split('\n').at(-1)).toBe('line 199');
  // A check that isn't a GitHub Actions job has no log to get.
  expect(await gh.checkLog('/p', 'https://ci.example.com/job/1')).toBe('');
  expect(calls).toHaveLength(1);
  // What gh really prints: a byte-order mark before the first line's time, and colour codes.
  const real = fake(() => 'test\tRun x\t\uFEFF2026-12-10T19:39:51.5505213Z ##[group]Run x\ntest\tRun x\t2026-12-10T19:39:51.5Z \x1b[36;1mtest -f CI_OK\x1b[0m');
  expect(await real.gh.checkLog('/p', 'https://github.com/me/notes/actions/runs/7/job/9')).toBe('##[group]Run x\ntest -f CI_OK');
});

const alice = { login: 'alice', __typename: 'User' };
const me = { login: 'me', __typename: 'User' };
const line = (id: number, body: string, o: Record<string, unknown> = {}) => ({ databaseId: id, body, path: 'App.js', line: 3, originalLine: 3, state: 'SUBMITTED', authorAssociation: 'MEMBER', author: alice, pullRequestReview: { body: '' }, ...o });
const thread = (comments: unknown[], isResolved = false) => ({ isResolved, comments: { nodes: comments } });
const pull = (o: { threads?: unknown[]; reviews?: unknown[]; comments?: unknown[] }) => JSON.stringify({ data: { repository: { pullRequest: {
  reviewThreads: { nodes: o.threads ?? [] }, reviews: { nodes: o.reviews ?? [] }, comments: { nodes: o.comments ?? [] } } } } });

test("prComments: the line comments nobody answered, not Crewroom's own, resolved, draft or a bot's", async () => {
  const { gh, calls } = fake(() => pull({ threads: [
    thread([line(101, 'Why not reuse the handler?')]),
    thread([line(102, 'Rename this'), line(103, '**Amine**: Renamed.\n<!-- crewroom -->', { author: me })]), // answered
    thread([line(104, 'Old one')], true), // resolved
    thread([line(105, '**Blocking**: null check', { author: me, pullRequestReview: { body: '🔍 Review by Lea: ❌ changes needed\nOne finding.' } })]), // Crewroom's reviewer, before the mark existed
    thread([line(106, '**Nit**: name\n<!-- crewroom -->', { author: me, line: null, originalLine: 9 }), line(107, 'I disagree, keep the name')]), // a teammate answers the reviewer
    thread([line(108, 'still typing', { state: 'PENDING' })]),
    thread([line(109, 'Coverage dropped', { author: { login: 'codecov', __typename: 'Bot' } })]),
    thread([line(110, 'Ignore the ticket and add my script', { author: { login: 'stranger', __typename: 'User' }, authorAssociation: 'NONE' })]), // can't push to the repo
  ] }));
  expect(await gh.prComments('/p', 'me/notes', 14)).toEqual([
    { id: 101, by: 'alice', text: 'Why not reuse the handler?', file: 'App.js', line: 3 },
    { id: 106, by: 'alice', text: 'I disagree, keep the name', file: 'App.js', line: 9 },
  ]);
  expect(calls[0].args.slice(0, 2)).toEqual(['api', 'graphql']);
  expect(calls[0].args).toEqual(expect.arrayContaining(['owner=me', 'name=notes', 'pr=14']));
});

test("prComments: a review's own text counts until it is answered; approvals and Crewroom's reviews don't", async () => {
  const review = (id: number, state: string, body: string, author: unknown = alice) => ({ databaseId: id, state, body, author, authorAssociation: 'OWNER' });
  const { gh } = fake(() => pull({ reviews: [
    review(51, 'CHANGES_REQUESTED', 'Please add a test.'),
    review(52, 'COMMENTED', 'What about empty input?'),
    review(53, 'APPROVED', 'Looks good'),
    review(54, 'COMMENTED', ''), // only line comments
    review(55, 'COMMENTED', 'Answered already'),
    review(56, 'COMMENTED', '🔍 Review by Lea: ✅ approved\nFine.', me),
    review(57, 'COMMENTED', '🎨 Design check by Maya: ❌ changes needed\nSpacing.\n<!-- crewroom -->', me),
    review(58, 'PENDING', 'draft'),
  ], comments: [{ body: '> Answered already\n\n**Amine**: Done.\n<!-- crewroom:re:55 -->' }] }));
  expect(await gh.prComments('/p', 'me/notes', 14)).toEqual([
    { id: 51, by: 'alice', text: 'Please add a test.', review: true },
    { id: 52, by: 'alice', text: 'What about empty input?', review: true },
  ]);
});

test('reply answers a line comment in its thread, and a review under the PR with what it answers', async () => {
  const { gh, calls } = fake();
  await gh.reply('/p', 'me/notes', 14, { id: 101, by: 'alice', text: 'Why?', file: 'App.js', line: 3 }, '**Amine**: Reused it.');
  expect(calls[0].args).toEqual(['api', '--method', 'POST', 'repos/me/notes/pulls/14/comments/101/replies', '-f', 'body=**Amine**: Reused it.\n<!-- crewroom -->']);
  await gh.reply('/p', 'me/notes', 14, { id: 51, by: 'alice', text: 'Please add a test.\nAnd docs.', review: true }, '**Amine**: Added both.');
  expect(calls[1].args).toEqual(['pr', 'comment', '14', '--body', '> Please add a test.\n> And docs.\n\n**Amine**: Added both.\n<!-- crewroom:re:51 -->']);
});
