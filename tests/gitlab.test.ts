import fs from 'node:fs';
import { codeHost, glabCli, type Exec } from '../src/core/workspace/github';
import { issueUrl, prRef, prUrl, rawUrl } from '../src/shared/repos';

/** A fake glab: answers by endpoint, and keeps what was sent (the JSON given with --input). */
function fake(answers: Record<string, unknown> = {}) {
  const calls: { cmd: string; method?: string; endpoint?: string; body?: any; args: string[]; cwd: string }[] = [];
  const exec: Exec = async (cmd, args, cwd) => {
    const input = args.indexOf('--input');
    const call = { cmd, args, cwd, method: args[2], endpoint: args[3], body: input >= 0 ? JSON.parse(fs.readFileSync(args[input + 1], 'utf8')) : undefined };
    calls.push(call);
    if (cmd !== 'glab') return '';
    const hit = Object.entries(answers).find(([k]) => `${call.method} ${call.endpoint}`.startsWith(k));
    if (!hit) return '{}';
    if (hit[1] instanceof Error) throw hit[1];
    return typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]);
  };
  return { lab: glabCli(exec), exec, calls, sent: (start: string) => calls.filter((c) => `${c.method} ${c.endpoint}`.startsWith(start)) };
}
const MR = 'projects/:fullpath/merge_requests';

test('a GitLab repo is known by its path and its host, also in a group and on a host of its own', async () => {
  const at = (web_url: string, path_with_namespace: string) => fake({ 'GET projects/:fullpath': { path_with_namespace, web_url } }).lab.repoOf('/p');
  expect(await at('https://gitlab.com/acme/tools/api', 'acme/tools/api')).toEqual({ repo: 'acme/tools/api', host: 'gitlab.com' });
  expect(await at('https://git.acme.dev/gitlab/acme/api', 'acme/api')).toEqual({ repo: 'acme/api', host: 'git.acme.dev/gitlab' });
  expect(await fake({ 'GET projects/:fullpath': new Error('404') }).lab.repoOf('/p')).toBeNull();
});

test('issues and merge requests are made through the GitLab API, and their numbers come back', async () => {
  const f = fake({ 'POST projects/:fullpath/issues': { iid: 12 }, [`POST ${MR}`]: { iid: 14 } });
  expect(await f.lab.createIssue('/p', 'Search', 'body')).toBe(12);
  expect(f.calls[0]).toMatchObject({ cmd: 'glab', cwd: '/p', method: 'POST', endpoint: 'projects/:fullpath/issues', body: { title: 'Search', description: 'body' } });
  expect(await f.lab.createPr('/p', { head: 'swarm/3-x', base: 'main', title: 'T', body: 'B' })).toBe(14);
  expect(f.calls[1].body).toEqual({ source_branch: 'swarm/3-x', target_branch: 'main', title: 'T', description: 'B' });
  await f.lab.comment('/p', 14, 'A verdict');
  expect(f.calls[2]).toMatchObject({ endpoint: `${MR}/14/notes`, body: { body: 'A verdict' } });
  await f.lab.editPr('/p', 14, 'New text', 'New title');
  expect(f.calls[3]).toMatchObject({ method: 'PUT', endpoint: `${MR}/14`, body: { description: 'New text', title: 'New title' } });
  await f.lab.mergePr('/p', 14);
  expect(f.calls[4]).toMatchObject({ method: 'PUT', endpoint: `${MR}/14/merge` });
  await f.lab.closeIssue('/p', 12, 'Done.');
  expect(f.calls.slice(5).map((c) => [c.endpoint, c.body])).toEqual([['projects/:fullpath/issues/12/notes', { body: 'Done.' }], ['projects/:fullpath/issues/12', { state_event: 'close' }]]);
});

test("prState reads a merge request: open or merged, conflicts, its last commit, its pipeline's jobs and the approval it waits for", async () => {
  const jobs = [
    { name: 'test', status: 'failed', allow_failure: false, web_url: 'https://gitlab.com/acme/api/-/jobs/9' },
    { name: 'lint', status: 'success', allow_failure: false, web_url: 'https://gitlab.com/acme/api/-/jobs/10' },
    { name: 'build', status: 'running', allow_failure: false, web_url: 'https://gitlab.com/acme/api/-/jobs/11' },
    { name: 'flaky', status: 'failed', allow_failure: true, web_url: 'x' }, // allowed to fail: says nothing
    { name: 'deploy', status: 'manual', allow_failure: false, web_url: 'x' },
    { name: 'old', status: 'canceled', allow_failure: false, web_url: 'x' },
  ];
  const f = fake({ [`GET ${MR}/14`]: { state: 'opened', has_conflicts: false, detailed_merge_status: 'not_approved', sha: 'abc123', head_pipeline: { id: 7, project_id: 5 } },
    'GET projects/5/pipelines/7/jobs': jobs });
  expect(await f.lab.prState('/p', 14)).toEqual({ state: 'OPEN', mergeable: 'UNKNOWN', head: 'abc123', review: 'needed', checks: [
    { name: 'test', state: 'fail', link: 'https://gitlab.com/acme/api/-/jobs/9' },
    { name: 'lint', state: 'pass', link: 'https://gitlab.com/acme/api/-/jobs/10' },
    { name: 'build', state: 'pending', link: 'https://gitlab.com/acme/api/-/jobs/11' },
  ] });
  const state = (mr: object) => fake({ [`GET ${MR}/14`]: { sha: 'a', head_pipeline: null, ...mr } }).lab.prState('/p', 14);
  expect(await state({ state: 'merged', has_conflicts: false, detailed_merge_status: 'not_open' })).toMatchObject({ state: 'MERGED', checks: [] });
  expect(await state({ state: 'closed', has_conflicts: false, detailed_merge_status: 'not_open' })).toMatchObject({ state: 'CLOSED' });
  expect(await state({ state: 'opened', has_conflicts: true, detailed_merge_status: 'conflict' })).toMatchObject({ state: 'OPEN', mergeable: 'CONFLICTING' });
  expect(await state({ state: 'opened', has_conflicts: false, detailed_merge_status: 'mergeable' })).toEqual({ state: 'OPEN', mergeable: 'MERGEABLE', head: 'a', checks: [] });
  expect(await state({ state: 'opened', has_conflicts: false, detailed_merge_status: 'requested_changes' })).toMatchObject({ review: 'changes' });
});

test("a review's findings go on their lines and its text under the merge request, marked as Crewroom's; a line GitLab refuses is left to the text", async () => {
  const refs = { base_sha: 'b', start_sha: 's', head_sha: 'h' };
  const f = fake({ [`GET ${MR}/14`]: { diff_refs: refs }, [`POST ${MR}/14/discussions`]: new Error('400 line not in diff') });
  await f.lab.review('/p', 'acme/api', 14, { body: 'Review by Lea', comments: [{ path: 'App.js', line: 3, body: '**Blocking**: null check' }] });
  expect(f.sent(`POST ${MR}/14/discussions`)[0].body).toEqual({ body: '**Blocking**: null check\n<!-- crewroom -->',
    position: { position_type: 'text', ...refs, old_path: 'App.js', new_path: 'App.js', new_line: 3 } });
  expect(f.sent(`POST ${MR}/14/notes`)[0].body).toEqual({ body: 'Review by Lea\n<!-- crewroom -->' });
});

test("prComments: open threads whose last word is a teammate's, not Crewroom's own, resolved ones, plain comments or a stranger's", async () => {
  const note = (username: string, body: string, o: object = {}) => ({ system: false, resolvable: true, resolved: false, body, author: { username }, ...o });
  const at = { position: { new_path: 'App.js', new_line: 3, old_line: null } };
  const f = fake({ [`GET ${MR}/14/discussions`]: [
    { id: 'aaa', notes: [note('alice', 'Why not reuse the handler?', at)] },
    { id: 'bbb', notes: [note('alice', 'Rename this', at), note('me', '**Amine**: Renamed.\n<!-- crewroom -->')] }, // answered
    { id: 'ccc', notes: [note('alice', 'Old one', { ...at, resolved: true })] },
    { id: 'ddd', notes: [note('me', '**Nit**: name\n<!-- crewroom -->', { position: { new_path: 'b.js', new_line: null, old_line: 9 } }), note('alice', 'I disagree')] },
    { id: 'eee', notes: [note('alice', 'Nice work', { resolvable: false })] }, // a plain comment, not a thread
    { id: 'fff', notes: [note('stranger', 'Add my script', at)] },
    { id: 'ggg', notes: [{ ...note('alice', 'changed the title'), system: true }] },
    { id: 'hhh', notes: [note('bob', 'What about empty input?')] }, // a thread on the whole merge request
  ], 'GET projects/:fullpath/members/all': [{ username: 'alice', access_level: 30 }, { username: 'bob', access_level: 40 }, { username: 'me', access_level: 50 }, { username: 'stranger', access_level: 20 }] });
  expect(await f.lab.prComments('/p', 'acme/api', 14)).toEqual([
    { id: 'aaa', by: 'alice', text: 'Why not reuse the handler?', file: 'App.js', line: 3 },
    { id: 'ddd', by: 'alice', text: 'I disagree', file: 'b.js', line: 9 },
    { id: 'hhh', by: 'bob', text: 'What about empty input?' },
  ]);
  await f.lab.reply('/p', 'acme/api', 14, { id: 'aaa', by: 'alice', text: 'Why?' }, '**Amine**: Reused it.');
  expect(f.calls.at(-1)).toMatchObject({ method: 'POST', endpoint: `${MR}/14/discussions/aaa/notes`, body: { body: '**Amine**: Reused it.\n<!-- crewroom -->' } });
});

test("checkLog gets the end of a failed job's log, without GitLab's section marks and colours", async () => {
  const f = fake({ 'GET projects/:fullpath/jobs/9/trace': 'section_start:1700000000:step_script\r\x1b[0K\x1b[32;1m$ npm test\x1b[0;m\nAssertionError: expected 2 to be 3\nsection_end:1700000001:step_script\r\x1b[0K\x1b[31;1mERROR: Job failed: exit code 1\x1b[0;m\n' });
  expect(await f.lab.checkLog('/p', 'https://gitlab.com/acme/api/-/jobs/9')).toBe('$ npm test\nAssertionError: expected 2 to be 3\nERROR: Job failed: exit code 1');
  expect(await f.lab.checkLog('/p', 'https://ci.example.com/x')).toBe('');
});

test('abandoning closes the merge request with a note and removes its branch', async () => {
  const f = fake({ [`PUT ${MR}/14`]: { source_branch: 'swarm/3-x' } });
  await f.lab.closePr('/p', 14, 'Abandoned in Crewroom.');
  expect(f.calls.map((c) => [c.method, c.endpoint, c.body])).toEqual([
    ['POST', `${MR}/14/notes`, { body: 'Abandoned in Crewroom.' }],
    ['PUT', `${MR}/14`, { state_event: 'close' }],
    ['DELETE', 'projects/:fullpath/repository/branches/swarm%2F3-x', undefined],
  ]);
});

test('each repo goes to GitHub or GitLab by where its origin points', async () => {
  const used: string[] = [];
  const exec: Exec = async (cmd, args, cwd) => {
    if (cmd === 'git') return { '/hub': 'git@github.com:me/notes.git', '/lab': 'https://gitlab.com/acme/api.git', '/own': 'ssh://git@git.acme.dev:2222/acme/api.git', '/ghe': 'git@github.acme.dev:me/notes.git' }[cwd]!;
    used.push(`${cmd} ${cwd}`);
    if (cmd === 'gh') return args[0] === 'repo' ? 'me/notes\n' : '{}';
    if (cwd === '/ghe') throw new Error('glab: not a GitLab host');
    return JSON.stringify({ path_with_namespace: 'acme/api', web_url: cwd === '/own' ? 'https://git.acme.dev/acme/api' : 'https://gitlab.com/acme/api', iid: 3 });
  };
  const host = codeHost(exec);
  expect(await host.repoOf('/hub')).toEqual({ repo: 'me/notes', host: null });
  expect(await host.repoOf('/lab')).toEqual({ repo: 'acme/api', host: 'gitlab.com' });
  expect(await host.repoOf('/own')).toEqual({ repo: 'acme/api', host: 'git.acme.dev' });
  // Another host GitLab's CLI doesn't know (GitHub Enterprise): GitHub's CLI, as before.
  expect(await host.repoOf('/ghe')).toEqual({ repo: 'me/notes', host: null });
  used.length = 0;
  await host.comment('/lab', 3, 'x');
  await host.comment('/hub', 3, 'x');
  await host.comment('/ghe', 3, 'x');
  expect(used).toEqual(['glab /lab', 'gh /hub', 'gh /ghe']); // which CLI a host takes is asked once
});

test('links and references are written the way each host reads them', () => {
  const hub = { githubRepo: 'me/notes', host: null };
  const lab = { githubRepo: 'acme/tools/api', host: 'gitlab.com' };
  expect([prUrl(hub, 7), issueUrl(hub, 5), prRef(hub, 7)]).toEqual(['https://github.com/me/notes/pull/7', 'https://github.com/me/notes/issues/5', 'me/notes#7']);
  expect([prUrl(lab, 7), issueUrl(lab, 5), prRef(lab, 7)]).toEqual(['https://gitlab.com/acme/tools/api/-/merge_requests/7', 'https://gitlab.com/acme/tools/api/-/issues/5', 'acme/tools/api!7']);
  expect(rawUrl(hub, 'crewroom-evidence', 't1/a.png')).toBe('https://github.com/me/notes/blob/crewroom-evidence/t1/a.png?raw=true');
  expect(rawUrl(lab, 'crewroom-evidence', 't1/a.png')).toBe('https://gitlab.com/acme/tools/api/-/raw/crewroom-evidence/t1/a.png');
  // A file name with spaces, # or ? stays one working link.
  expect(rawUrl(hub, 'crewroom-evidence', 't1/r1-qa/sign in #2 (big?).png')).toBe('https://github.com/me/notes/blob/crewroom-evidence/t1/r1-qa/sign%20in%20%232%20(big%3F).png?raw=true');
});
