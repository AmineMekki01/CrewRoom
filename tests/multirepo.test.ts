import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { git } from './harness';
import { acme } from './acme';
import { handlers } from '../src/core/crew/teamTools';
import type { ToolCtx } from '../src/core/crew/teamTools';

test('setting up a project sets up each repo: its branch, its GitHub repo and its own Start command', async () => {
  const { api, web } = await acme();
  expect(api).toMatchObject({ defaultBranch: 'main', githubRepo: 'me/api', startCommand: null });
  expect(web).toMatchObject({ defaultBranch: 'main', githubRepo: 'me/web', startCommand: 'npx expo start --web --port $PORT' });
});

test('a ticket runs in the repo it names: its issue, worktree, branch and PR are there, and a ticket that depends on it starts after its merge', async () => {
  const { team, store, github, acmeId, draft, apiDir, webDir } = await acme();
  const [a, w] = team.proposePlan(acmeId, 0, [draft('a', 'api'), draft('w', 'web', ['a'], 'Nora')]);
  await team.approvePlan(acmeId);
  expect(github.called('createIssue').map((c) => c.args[0])).toEqual([apiDir, webDir]);
  await team.tick(acmeId);
  const ta = store.getTicket(a.id)!;
  expect(ta.status).toBe('in_progress');
  expect(fs.existsSync(path.join(ta.worktree!, 'server.py'))).toBe(true); // a checkout of api, not web
  expect(git(apiDir, ['branch', '--list', ta.branch!])).toContain(ta.branch!);
  expect(git(webDir, ['branch', '--list', ta.branch!])).toBe('');
  expect(store.getTicket(w.id)!.status).toBe('approved'); // waits for the api ticket's merge
  fs.writeFileSync(path.join(ta.worktree!, 'health.py'), 'ok');
  git(ta.worktree!, ['add', '-A']);
  git(ta.worktree!, ['commit', '-qm', 'health']);
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine', { what: 'health endpoint', howTested: 'curl' });
  expect(github.called('pushBranch').map((c) => c.args[0])).toEqual([apiDir]);
  expect(github.called('createPr').map((c) => c.args[0])).toEqual([apiDir]);
  await team.pipeline.closeOut(a.id); // merged on GitHub
  await team.tick(acmeId);
  const tw = store.getTicket(w.id)!;
  expect(tw.status).toBe('in_progress');
  expect(fs.existsSync(path.join(tw.worktree!, 'App.js'))).toBe(true);
  expect(git(webDir, ['branch', '--list', tw.branch!])).toContain(tw.branch!);
});

test('tickets naming the same file in different repos run together; in one repo the later one waits', async () => {
  const { team, store, acmeId, draft } = await acme({ github: false });
  const [a, w, a2] = team.proposePlan(acmeId, 0, [
    { ...draft('a', 'api'), touches: ['README.md'] }, { ...draft('w', 'web', [], 'Nora'), touches: ['README.md'] }, { ...draft('a2', 'api', [], 'Nora'), touches: ['README.md'] }]);
  await team.approvePlan(acmeId);
  await team.tick(acmeId);
  expect([a, w, a2].map((t) => store.getTicket(t.id)!.status)).toEqual(['in_progress', 'in_progress', 'approved']);
});

test('the lead is told the repos and has to name one for each ticket', async () => {
  const { team, opened, acmeId, apiDir, ctx, store } = await acme();
  const s = team.startPlan(acmeId, 'Lea', 'add a health endpoint');
  const lead = opened.at(-1)!;
  expect(lead.opts.systemPromptAppend).toMatch(/## Repos\nThis project is made of several git repos\.\n- api \(service\): .*api, GitHub me\/api\n- web \(app\): /);
  expect(lead.opts.systemPromptAppend).toMatch(/every ticket names the repo it changes \(repo\). Work that needs two repos is normally two tickets/i);
  expect(lead.opts.additionalDirectories).toEqual(expect.arrayContaining([apiDir]));
  const noRepo = await handlers.create_tickets(ctx(s.id), { tickets: [{ key: 'a', title: 'A', spec: 's', acceptance: ['x'], dependsOn: [], assignee: 'Amine' }] });
  expect(noRepo).toMatch(/Error: ticket "a": name its repo \(repo\): api or web/);
  expect(await handlers.create_tickets(ctx(s.id), { tickets: [{ key: 'a', title: 'A', spec: 's', acceptance: ['x'], dependsOn: [], assignee: 'Amine', repo: 'web' }] })).not.toMatch(/^Error/);
  expect(store.listTickets(acmeId).map((t) => t.repoId)).toEqual([store.getProject(acmeId)!.repos[1].id]);
});

test("a dev is told its ticket's repo, can read the other repos, and writes the playbook page of its own repo", async () => {
  const { team, store, opened, acmeId, draft, apiDir, webDir, web, api, ctx } = await acme({ github: false });
  const [w] = team.proposePlan(acmeId, 0, [draft('w', 'web')]);
  await team.approvePlan(acmeId);
  await team.tick(acmeId);
  const dev = opened.find((o) => o.opts.cwd === store.getTicket(w.id)!.worktree)!;
  expect(dev.opts.systemPromptAppend).toMatch(/Your ticket is in the web repo/);
  expect(dev.opts.systemPromptAppend).toContain('## Playbook of the web repo');
  expect(dev.opts.systemPromptAppend).not.toContain('## Playbook of the api repo');
  expect(dev.opts.additionalDirectories).toEqual(expect.arrayContaining([apiDir]));
  // The other repo is read-only. Its own repo is not: the worktree's git data lives in it, and a commit writes there.
  const denied = (dev.opts.sandbox as any).filesystem.denyWrite as string[];
  expect(denied).toContain(apiDir);
  expect(denied).not.toContain(webDir);
  expect(dev.opts.additionalDirectories).not.toContain(webDir);
  const s = store.sessionForTicket(w.id)!;
  expect(await handlers.update_playbook(ctx(s.id), { section: 'setup', text: 'npm ci', reason: 'worked it out' })).toMatch(/^Updated/);
  expect(team.playbook.get(acmeId, web.id).find((r) => r.section === 'setup')?.text).toBe('npm ci');
  expect(await handlers.update_playbook(ctx(s.id), { section: 'gotchas', text: 'needs Python 3.12', reason: 'read it', repo: 'api' })).toMatch(/^Updated/);
  expect(team.playbook.get(acmeId, api.id).map((r) => r.text)).toEqual(['needs Python 3.12']);
  expect(await handlers.update_playbook(ctx(s.id), { section: 'gotchas', text: 'x', reason: 'y', repo: 'mobile' })).toMatch(/Error: no repo "mobile".*api or web/);
});

test("you can move a planned ticket to another repo; a chat's ticket names its repo too", async () => {
  const { team, store, acmeId, draft, api } = await acme({ github: false });
  const [w] = team.proposePlan(acmeId, 0, [draft('w', 'web')]);
  expect(team.editTicket(w.id, { repoId: api.id }).repoId).toBe(api.id);
  expect(() => team.proposeTicket(acmeId, 'Amine', { title: 'T', spec: 's', acceptance: ['x'] })).toThrow(/name its repo/);
  expect(team.proposeTicket(acmeId, 'Amine', { title: 'T', spec: 's', acceptance: ['x'], repo: 'web' }).repoId).not.toBe(api.id);
  await team.approvePlan(acmeId);
  await team.tick(acmeId);
  expect(() => team.editTicket(w.id, { repoId: api.id })).toThrow();
});

test('a repo added later is set up like the others; a second repo with a remote makes no difference to the first', async () => {
  const { team, store, acmeId, root, apiDir } = await acme();
  const dir = path.join(root, 'deploy');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'Chart.yaml'), 'name: x');
  const p = await team.addRepo(acmeId, { path: dir, name: 'deploy', kind: 'config' });
  expect(p.repos.map((r) => [r.name, r.kind, r.defaultBranch, r.githubRepo])).toEqual([
    ['api', 'service', 'main', 'me/api'], ['web', 'app', 'main', 'me/web'], ['deploy', 'config', 'main', 'me/deploy']]);
  expect(git(dir, ['log', '--oneline'])).toMatch(/Initial commit/);
  expect(store.getProject(acmeId)!.repos[0].path).toBe(apiDir);
  expect(team.removeRepo(p.repos[2].id).repos).toHaveLength(2);
});

test('a project with one repo is told nothing about repos', async () => {
  const { team, opened, projectId } = await acme();
  team.startPlan(projectId, 'Lea', 'x');
  expect(opened.at(-1)!.opts.systemPromptAppend).not.toMatch(/## Repos|names the one repo/);
  expect(opened.at(-1)!.opts.systemPromptAppend).toContain('## Project playbook');
});
