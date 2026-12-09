import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { crew, git, tmp } from './harness';
import { handlers } from '../src/core/crew/teamTools';

/**
 * A project of two repos. api answers "api:<the text of data.txt>"; web answers the API_URL it was started with.
 * web runs with api. One ticket in web, started.
 */
async function stack() {
  const c = await crew({ portBase: 24400 }); // away from the other test files' apps
  const root = tmp('stack-');
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    git(dir, ['init', '-q', '-b', 'main']); git(dir, ['add', '-A']); git(dir, ['commit', '-qm', 'init']);
    return dir;
  };
  const apiDir = mk('api', { 'data.txt': 'main', 'server.js': "require('http').createServer((q,s)=>s.end('api:'+require('fs').readFileSync(__dirname+'/data.txt','utf8'))).listen(Number(process.env.PORT))" });
  const webDir = mk('web', { 'server.js': "require('http').createServer((q,s)=>s.end(String(process.env.API_URL))).listen(Number(process.env.PORT))" });
  const p0 = c.store.addProject(root, [{ path: apiDir, name: 'api', kind: 'service' }, { path: webDir, name: 'web', kind: 'app' }]);
  await c.team.setupProject(p0.id);
  let [api, web] = c.store.getProject(p0.id)!.repos;
  for (const r of [api, web]) c.team.playbook.update(p0.id, 'start', 'node server.js', 'you', 'x', undefined, r.id);
  const body = async (url: string) => (await fetch(url)).text();
  const start = async (repo = 'web') => {
    const [t] = c.team.proposePlan(p0.id, 0, [{ ...c.draft('a'), repo }]);
    await c.team.approvePlan(p0.id);
    await c.team.tick(p0.id);
    const ticket = () => c.store.getTicket(t.id)!;
    const ctx = (role: 'dev' | 'qa' | 'reviewer' = 'dev') => ({ team: c.team, sessionId: c.store.sessionForTicket(t.id)!.id, character: 'Amine', role, projectId: p0.id, ticketId: t.id });
    return { ticket, ctx };
  };
  return { ...c, acmeId: p0.id, api, web, apiDir, webDir, body, start, project: () => c.store.getProject(p0.id)! };
}

test('a repo says which repos it runs with and what its app is told about them', async () => {
  const { team, api, web, project } = await stack();
  const after = team.updateRepo(web.id, { runsWith: [api.id], appEnv: ['API_URL={api.url}', ' API_PORT={api.port} ', ''] }).repos[1];
  expect(after).toMatchObject({ runsWith: [api.id], appEnv: ['API_URL={api.url}', 'API_PORT={api.port}'] });
  expect(project().repos[0]).toMatchObject({ runsWith: [], appEnv: [] });
  expect(() => team.updateRepo(web.id, { appEnv: ['not a setting'] })).toThrow(/NAME=value/);
  expect(() => team.updateRepo(web.id, { appEnv: ['X={mobile.url}'] })).toThrow(/no repo "mobile"/);
  expect(() => team.updateRepo(web.id, { appEnv: ['X={api.token}'] })).toThrow(/\{api\.url\} or \{api\.port\}/);
  expect(() => team.updateRepo(web.id, { runsWith: [web.id] })).toThrow(/itself/);
  expect(() => team.updateRepo(web.id, { runsWith: [9999] })).toThrow(/not in this project/);
});

test('start_app also starts the repos the app runs with, from a clean copy of their main branch, and tells the app where they are', async () => {
  const s = await stack();
  s.team.updateRepo(s.web.id, { runsWith: [s.api.id], appEnv: ['API_URL={api.url}'] });
  fs.writeFileSync(path.join(s.apiDir, 'data.txt'), 'uncommitted work'); // the user's own edits are not what runs
  const { ticket, ctx } = await s.start();
  const port = ticket().port!;
  try {
    const out = await handlers.start_app(ctx(), {});
    expect(out).toContain(`running at http://localhost:${port}`);
    expect(out).toMatch(new RegExp(`Also running: api at http://localhost:${port + 10} \\(its main branch, not part of your change\\)`));
    expect(await s.body(`http://localhost:${port}`)).toBe(`http://localhost:${port + 10}`); // web was told where api is
    expect(await s.body(`http://localhost:${port + 10}`)).toBe('api:main');
    // The ports right after the app's own stay free: its tests and its agent use them.
    await expect(fetch(`http://localhost:${port + 1}`)).rejects.toThrow();
    // QA starts its own web on its own port; the same api keeps running for it.
    const qaDir = path.join(s.home, 'worktrees', String(s.acmeId), `${ticket().id}-qa`);
    git(s.webDir, ['worktree', 'add', '-q', '--detach', qaDir, ticket().branch!]);
    expect(await handlers.start_app(ctx('qa'), {})).toContain(`Also running: api at http://localhost:${port + 10}`);
    expect(await s.body(`http://localhost:${port + 5}`)).toBe(`http://localhost:${port + 10}`);
    expect(await handlers.app_logs(ctx(), { repo: 'api' })).not.toMatch(/^Error/);
    expect(await handlers.app_logs(ctx(), { repo: 'nope' })).toMatch(/Error: no repo "nope" is running with your app/);
  } finally {
    await s.team.abandonTicket(ticket().id);
  }
  // Giving the ticket up stops everything it started and removes the copy of api.
  await expect(fetch(`http://localhost:${port + 10}`)).rejects.toThrow();
  expect(fs.readdirSync(path.join(s.home, 'worktrees', String(s.acmeId)))).toEqual([]);
}, 120000);

test('an app that names a repo it does not run with is refused with what to change', async () => {
  const s = await stack();
  s.team.updateRepo(s.web.id, { appEnv: ['API_URL={api.url}'] }); // no "runs with"
  const { ticket, ctx } = await s.start();
  try {
    expect(await handlers.start_app(ctx(), {})).toMatch(/Error: .*API_URL=\{api\.url\}.*api is not started with web.*Runs with/s);
  } finally { await s.team.abandonTicket(ticket().id); }
}, 60000);

test('agents are told what start_app starts for them', async () => {
  const s = await stack();
  s.team.updateRepo(s.web.id, { runsWith: [s.api.id], appEnv: ['API_URL={api.url}'] });
  const { ticket } = await s.start();
  const dev = s.opened.find((o) => o.opts.cwd === ticket().worktree)!;
  expect(dev.opts.systemPromptAppend).toMatch(/start_app also starts api from its main branch.*your app gets API_URL=\{api\.url\}/s);
  await s.team.abandonTicket(ticket().id);
}, 60000);

test('a repo that is removed is no longer something others run with', async () => {
  const s = await stack();
  s.team.updateRepo(s.web.id, { runsWith: [s.api.id] });
  expect(s.team.removeRepo(s.api.id).repos[0]).toMatchObject({ name: 'web', runsWith: [] });
});

test('a test run gets the same: the repos the app runs with are started, and the tests are told where they are', async () => {
  const s = await stack();
  s.team.updateRepo(s.web.id, { runsWith: [s.api.id], appEnv: ['API_URL={api.url}'] });
  const { ticket, ctx } = await s.start();
  const check = "fetch(process.env.API_URL).then((r) => r.text()).then((t) => { console.log('api said ' + t); process.exit(t === 'api:main' ? 0 : 1); })";
  fs.writeFileSync(path.join(ticket().worktree!, 'package.json'), JSON.stringify({ scripts: { test: `node -e "${check}"` } }));
  try {
    const out = await handlers.run_tests(ctx(), { script: 'test' });
    expect(out).toMatch(/^npm run test → exit 0/);
    expect(out).toContain('api said api:main');
  } finally { await s.team.abandonTicket(ticket().id); }
}, 120000);
