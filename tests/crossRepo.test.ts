import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { crew, fakeGitHub, git, tmp } from './harness';
import { acme } from './acme';
import { waitsFor } from '../src/shared/parallel';
import { handlers } from '../src/core/crew/teamTools';

/** acme with one ticket across api and web (merged in that order), approved and started. */
async function across(o: { repo?: string } = {}) {
  const c = await acme({ browser: null });
  const [t0] = c.team.proposePlan(c.acmeId, 0, [c.draft('x', o.repo ?? 'api, web')]);
  await c.team.approvePlan(c.acmeId);
  await c.team.tick(c.acmeId);
  const ticket = () => c.store.getTicket(t0.id)!;
  const dir = (repo: string) => path.join(ticket().worktree!, repo);
  const commit = (repo: string, file = 'new.txt') => {
    fs.writeFileSync(path.join(dir(repo), file), 'x');
    git(dir(repo), ['add', '-A']);
    git(dir(repo), ['commit', '-qm', `change ${repo}`]);
  };
  const handIn = () => c.team.setTicketStatus(t0.id, 'in_review', 'done', 'Amine', { what: 'a field through api and web', howTested: 'ran both' });
  return { ...c, ticket, dir, commit, handIn };
}

test('a ticket can name several repos: they are kept in the order given, which is the merge order', async () => {
  const { team, acmeId, draft, api, web } = await acme();
  const [a, b, c] = team.proposePlan(acmeId, 0, [draft('a', 'api, web'), draft('b', ' Web ,api, web', [], 'Nora'), draft('c', 'web', [], 'Nora')]);
  expect(a.parts.map((x) => x.repoId)).toEqual([api.id, web.id]);
  expect(a.repoId).toBe(api.id);
  expect(b.parts.map((x) => x.repoId)).toEqual([web.id, api.id]);
  expect(c.parts).toEqual([{ repoId: web.id, pr: null, mergedAt: null }]);
  expect(() => team.proposePlan(acmeId, 0, [draft('d', 'api, mobile')])).toThrow(/no repo "mobile" in this project: api or web/);
});

test('a ticket across several repos needs every one of them on GitHub', async () => {
  const { team, acmeId, draft } = await acme({ github: false });
  expect(() => team.proposePlan(acmeId, 0, [draft('a', 'api, web')])).toThrow(/ticket "a": a ticket across several repos opens one PR per repo, and api has no GitHub remote/);
});

test("a ticket across repos starts with one folder holding a worktree per repo, on the same branch, and its dev writes in all of them", async () => {
  const c = await acme({ browser: null });
  fs.writeFileSync(path.join(c.webDir, '.env'), 'KEY=1');
  c.team.updateRepo(c.web.id, { copyFiles: ['.env'] });
  const [t0] = c.team.proposePlan(c.acmeId, 0, [c.draft('x', 'api, web')]);
  await c.team.approvePlan(c.acmeId);
  expect(c.github.called('createIssue').map((x) => x.args[0])).toEqual([c.apiDir]); // one issue, in the first repo
  await c.team.tick(c.acmeId);
  const t = c.store.getTicket(t0.id)!;
  expect(t.status).toBe('in_progress');
  expect(t.worktree).toBe(path.join(c.home, 'worktrees', String(c.acmeId), String(t.id)));
  expect(fs.readdirSync(t.worktree!).sort()).toEqual(['api', 'web']);
  expect(fs.existsSync(path.join(t.worktree!, 'api', 'server.py'))).toBe(true);
  expect(fs.existsSync(path.join(t.worktree!, 'web', 'App.js'))).toBe(true);
  expect(fs.readFileSync(path.join(t.worktree!, 'web', '.env'), 'utf8')).toBe('KEY=1'); // each repo's own setup
  for (const d of [c.apiDir, c.webDir]) expect(git(d, ['branch', '--list', t.branch!])).toContain(t.branch!);
  const dev = c.opened.at(-1)!;
  expect(dev.opts.cwd).toBe(t.worktree);
  const fsRules = dev.opts.sandbox!.filesystem!;
  for (const d of [c.apiDir, c.webDir]) {
    const common = fs.realpathSync(path.join(d, '.git'));
    expect(fsRules.allowWrite).toContain(`${common}/objects`);
    expect(fsRules.allowWrite).toContain(`${common}/refs/heads/swarm`);
    expect(fsRules.denyWrite).toContain(`${common}/refs/heads/main`);
    expect(fsRules.denyWrite).not.toContain(d); // neither repo is "another repo": its commits land there
  }
  expect(fsRules.allowWrite).toContain(path.join(t.worktree!, 'api'));
  expect(fsRules.allowWrite).toContain(path.join(t.worktree!, 'web'));
  expect(dev.opts.systemPromptAppend).toMatch(/Your ticket changes 2 repos\. Your folder holds a worktree of each, all on your branch: api\/, web\//);
  expect(dev.opts.systemPromptAppend).toMatch(/Commit in each repo you change/);
});

test('handing in checks every repo, leaves out one with no change, and opens numbered PRs that name each other, in merge order', async () => {
  const s = await across();
  fs.writeFileSync(path.join(s.dir('web'), 'loose.txt'), 'x');
  s.commit('api');
  await expect(s.handIn()).rejects.toThrow(/web: commit your work first \(uncommitted changes\)/);
  fs.rmSync(path.join(s.dir('web'), 'loose.txt'));
  await s.handIn(); // web has no change: only api gets a PR, with no number
  expect(s.github.called('createPr').map((x) => [x.args[0], (x.args[1] as { title: string }).title])).toEqual([[s.apiDir, 'Ticket x']]);
  expect(s.ticket().parts.map((x) => x.pr != null)).toEqual([true, false]);
  expect(s.ticket().notes).toMatch(/No change in web/);

  const b = await across();
  b.commit('web');
  b.commit('api');
  await b.handIn();
  expect(b.github.called('pushBranch').map((x) => x.args[0])).toEqual([b.apiDir, b.webDir]);
  const prs = b.github.called('createPr').map((x) => ({ dir: x.args[0], ...(x.args[1] as { title: string; body: string; head: string }) }));
  expect(prs.map((x) => [x.dir, x.title, x.head])).toEqual([[b.apiDir, '[1/2] Ticket x', b.ticket().branch], [b.webDir, '[2/2] Ticket x', b.ticket().branch]]);
  const t = b.ticket();
  const [apiPr, webPr] = t.parts.map((x) => x.pr!);
  expect(t.pr).toBe(apiPr);
  // Once both exist, each PR's text names the other and the order.
  const bodies = new Map(b.github.called('editPr').map((x) => [`${x.args[0]}#${x.args[1]}`, x.args[2] as string]));
  expect(bodies.get(`${b.apiDir}#${apiPr}`)).toMatch(new RegExp(`Merge in this order[\\s\\S]*1\\. \\*\\*api\\*\\* \\(this PR\\)[\\s\\S]*2\\. web: me/web#${webPr}`));
  expect(bodies.get(`${b.webDir}#${webPr}`)).toMatch(new RegExp(`1\\. api: me/api#${apiPr}[\\s\\S]*2\\. \\*\\*web\\*\\* \\(this PR\\)`));
  // The issue is in the first repo; it closes when the last PR merges.
  expect(bodies.get(`${b.apiDir}#${apiPr}`)).toContain(`Part of #${t.issue}`);
  expect(bodies.get(`${b.webDir}#${webPr}`)).toContain(`Closes me/api#${t.issue}`);
  expect(t.status).toBe('in_review');
});

test('a ticket across repos is merged when all its PRs are: one merged on GitHub leaves it open', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const [apiPr, webPr] = s.ticket().parts.map((x) => x.pr!);
  s.github.setPr(apiPr, { state: 'MERGED', mergeable: 'UNKNOWN' });
  await s.team.pipeline.poll(s.acmeId);
  expect(s.ticket().status).toBe('in_review');
  expect(s.ticket().parts.map((x) => x.mergedAt != null)).toEqual([true, false]);
  s.github.setPr(webPr, { state: 'MERGED', mergeable: 'UNKNOWN' });
  const folder = s.ticket().worktree!;
  const branch = s.ticket().branch!;
  await s.team.pipeline.poll(s.acmeId);
  expect(s.ticket().status).toBe('merged');
  expect(fs.existsSync(folder)).toBe(false);
  for (const d of [s.apiDir, s.webDir]) expect(git(d, ['branch', '--list', branch])).toBe('');
});

test('giving up a ticket across repos closes every PR and removes every worktree and branch', async () => {
  const s = await across();
  s.commit('api'); s.commit('web');
  await s.handIn();
  const { worktree, branch, parts } = s.ticket();
  await s.team.abandonTicket(s.ticket().id);
  expect(s.github.called('closePr').map((x) => [x.args[0], x.args[1]])).toEqual([[s.apiDir, parts[0].pr], [s.webDir, parts[1].pr]]);
  expect(fs.existsSync(worktree!)).toBe(false);
  for (const d of [s.apiDir, s.webDir]) {
    expect(git(d, ['branch', '--list', branch!])).toBe('');
    expect(git(d, ['worktree', 'list'])).not.toContain(worktree!);
  }
});

test("files a ticket across repos will change start with the repo's name, and are compared repo by repo", async () => {
  const { team, acmeId, draft, store } = await acme();
  const [x, a, w, w2] = team.proposePlan(acmeId, 0, [
    { ...draft('x', 'api, web'), touches: ['api/notes.py', 'web/App.js'] },
    { ...draft('a', 'api', [], 'Nora'), touches: ['App.js'] }, // App.js of api: not the one x changes
    { ...draft('w', 'web', [], 'Nora'), touches: ['App.js'] },
    { ...draft('w2', 'web', [], 'Nora'), touches: ['api/notes.py'] }, // a folder named api inside web
  ]);
  const p = store.getProject(acmeId)!;
  const busy = [{ ...x, status: 'in_progress' as const }, a, w, w2];
  expect(waitsFor(a, busy, p.repos)).toBeNull();
  expect(waitsFor(w, busy, p.repos)).toEqual({ ticket: x.id, files: ['App.js'] });
  expect(waitsFor(w2, busy, p.repos)).toBeNull();
  expect(waitsFor(x, [x, { ...w, status: 'in_progress' as const }], p.repos)).toEqual({ ticket: w.id, files: ['web/App.js'] });
});

test("start_app runs the ticket's app with its other repos from the dev's own copies, started again on each call; a test run names its repo", async () => {
  const github = fakeGitHub({ repo: 'me/notes' });
  github.gh.repoOf = async (dir: string) => `me/${path.basename(dir)}`;
  const c = await crew({ portBase: 24600, github, browser: null }); // away from the other test files' apps
  const root = tmp('across-');
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    git(dir, ['init', '-q', '-b', 'main']); git(dir, ['add', '-A']); git(dir, ['commit', '-qm', 'init']);
    return dir;
  };
  // api answers what data.txt held when it started; web answers the API_URL it was started with.
  const apiDir = mk('api', { 'data.txt': 'main', 'server.js': "const d=require('fs').readFileSync(__dirname+'/data.txt','utf8');require('http').createServer((q,s)=>s.end('api:'+d)).listen(Number(process.env.PORT))" });
  const check = "fetch(process.env.API_URL).then((r) => r.text()).then((t) => { console.log('api said ' + t); process.exit(t === 'api:again' ? 0 : 1); })";
  const webDir = mk('web', { 'server.js': "require('http').createServer((q,s)=>s.end(String(process.env.API_URL))).listen(Number(process.env.PORT))",
    'package.json': JSON.stringify({ scripts: { test: `node -e "${check}"` } }) });
  const p = c.store.addProject(root, [{ path: apiDir, name: 'api', kind: 'service' }, { path: webDir, name: 'web', kind: 'app' }]);
  await c.team.setupProject(p.id);
  const [api, web] = c.store.getProject(p.id)!.repos;
  for (const r of [api, web]) c.team.playbook.update(p.id, 'start', 'node server.js', 'you', 'x', undefined, r.id);
  c.team.updateRepo(web.id, { appEnv: ['API_URL={api.url}'] }); // no "Runs with": api is part of the ticket
  const [t0] = c.team.proposePlan(p.id, 0, [{ ...c.draft('x'), repo: 'api, web' }]);
  await c.team.approvePlan(p.id);
  await c.team.tick(p.id);
  const t = c.store.getTicket(t0.id)!;
  const port = t.port!;
  const ctx = { team: c.team, sessionId: c.store.sessionForTicket(t.id)!.id, character: 'Amine', role: 'dev' as const, projectId: p.id, ticketId: t.id };
  const body = async (url: string) => (await fetch(url)).text();
  expect(c.opened.at(-1)!.opts.systemPromptAppend).toMatch(/start_app starts web, and with it api from your folder too/);
  expect(c.opened.at(-1)!.opts.systemPromptAppend).toMatch(/run_tests runs its package\.json scripts with repo: "web"/);
  try {
    fs.writeFileSync(path.join(t.worktree!, 'api', 'data.txt'), 'mine'); // not committed yet: the dev tries it first
    const out = await handlers.start_app(ctx, {});
    expect(out).toContain(`running at http://localhost:${port}`);
    expect(out).toContain(`Also running from your folder: api at http://localhost:${port + 10}.`);
    expect(await body(`http://localhost:${port}`)).toBe(`http://localhost:${port + 10}`);
    expect(await body(`http://localhost:${port + 10}`)).toBe('api:mine');
    fs.writeFileSync(path.join(t.worktree!, 'api', 'data.txt'), 'again');
    await handlers.start_app(ctx, {});
    expect(await body(`http://localhost:${port + 10}`)).toBe('api:again');
    const ran = await handlers.run_tests(ctx, { script: 'test', repo: 'web' });
    expect(ran).toMatch(/^npm run test → exit 0/);
    expect(ran).toContain('api said api:again');
    expect(await handlers.run_tests(ctx, { script: 'test', repo: 'mobile' })).toMatch(/Error: no repo "mobile" in your ticket: api or web/);
    expect(await handlers.app_logs(ctx, { repo: 'api' })).not.toMatch(/^Error/);
  } finally {
    await c.team.abandonTicket(t.id);
  }
  await expect(fetch(`http://localhost:${port + 10}`)).rejects.toThrow();
  expect(fs.existsSync(t.worktree!)).toBe(false);
}, 120000);
