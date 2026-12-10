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
  expect(await fake(() => 'me/notes\n').gh.repoOf('/p')).toBe('me/notes');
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
  expect(sent).toEqual({ body: 'B', event: 'COMMENT', comments: [{ path: 'App.js', line: 3, side: 'RIGHT', body: 'c' }] });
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
  const { gh, calls } = fake(() => JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'abc123', statusCheckRollup: rollup }));
  expect(await gh.prState('/p', 4)).toEqual({ state: 'OPEN', mergeable: 'MERGEABLE', head: 'abc123', checks: [
    { name: 'GitGuardian Security Checks', state: 'pass', link: 'https://dashboard.gitguardian.com' },
    { name: 'test', state: 'fail', link: 'https://github.com/me/notes/actions/runs/7/job/9' },
    { name: 'build', state: 'pending', link: 'https://github.com/me/notes/actions/runs/7/job/10' },
    { name: 'jenkins/pr', state: 'fail', link: 'https://ci.example.com/job/1' },
    { name: 'jenkins/deploy-preview', state: 'pending', link: null },
  ] });
  expect(calls[0].args).toEqual(['pr', 'view', '4', '--json', 'state,mergeable,headRefOid,statusCheckRollup']);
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
