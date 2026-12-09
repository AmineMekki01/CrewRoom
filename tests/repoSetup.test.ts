import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { crew, fakeGitHub, git } from './harness';
import { handlers } from '../src/core/crew/teamTools';

/** One approved ticket for Amine, started. `before` changes the project's repo first. */
async function started(o: { github?: boolean; before?: (c: Awaited<ReturnType<typeof crew>>, repoId: number) => void } = {}) {
  const c = await crew(o.github ? { github: fakeGitHub({ repo: 'me/notes' }) } : {});
  const repo = () => c.store.getProject(c.projectId)!.repos[0];
  o.before?.(c, repo().id);
  const [a] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const t = () => c.store.getTicket(a.id)!;
  const handIn = async (extra: Record<string, unknown> = {}) => {
    const dev = c.store.listSessions(c.projectId).find((s) => s.ticketId === a.id && s.role === 'dev')!;
    const ctx = { team: c.team, sessionId: dev.id, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: a.id };
    return handlers.update_ticket(ctx, { id: a.id, status: 'in_review', what: 'x', how_tested: 'y', ...extra });
  };
  const commit = (file: string, text: string) => { fs.writeFileSync(path.join(t().worktree!, file), text); git(t().worktree!, ['add', '-A']); git(t().worktree!, ['commit', '-qm', 'work']); };
  return { ...c, t, repo, handIn, commit };
}

test('a repo keeps its setup: files to copy, a setup script, its own checks and whether merging deploys', async () => {
  const c = await crew();
  const r = c.store.getProject(c.projectId)!.repos[0];
  expect(r).toMatchObject({ copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false });
  const after = c.team.updateRepo(r.id, { copyFiles: ['.env.local', ' config/dev.json '], setupCommand: ' npm ci ', checks: ['pytest -q', ''], mergingDeploys: true }).repos[0];
  expect(after).toMatchObject({ copyFiles: ['.env.local', 'config/dev.json'], setupCommand: 'npm ci', checks: ['pytest -q'], mergingDeploys: true });
  expect(() => c.team.updateRepo(r.id, { copyFiles: ['../outside'] })).toThrow(/inside the repo/);
  expect(() => c.team.updateRepo(r.id, { copyFiles: ['/etc/passwd'] })).toThrow(/inside the repo/);
  expect(c.team.updateRepo(r.id, { setupCommand: '' }).repos[0].setupCommand).toBeNull();
});

describe('a new worktree is made ready', () => {
  test("ignored files are copied from your checkout and the setup script runs in it", async () => {
    const { t } = await started({ before: (c, repoId) => {
      fs.writeFileSync(path.join(c.proj, '.gitignore'), '.env.local\nsecrets/\n');
      fs.writeFileSync(path.join(c.proj, '.env.local'), 'API=http://localhost:1');
      fs.mkdirSync(path.join(c.proj, 'secrets'));
      fs.writeFileSync(path.join(c.proj, 'secrets', 'dev.json'), '{}');
      git(c.proj, ['add', '-A']); git(c.proj, ['commit', '-qm', 'ignore']);
      c.team.updateRepo(repoId, { copyFiles: ['.env.local', 'secrets', 'not-there.txt'], setupCommand: 'cat .env.local > setup-saw && echo done' });
    } });
    expect(t().status).toBe('in_progress');
    expect(fs.readFileSync(path.join(t().worktree!, '.env.local'), 'utf8')).toBe('API=http://localhost:1');
    expect(fs.existsSync(path.join(t().worktree!, 'secrets', 'dev.json'))).toBe(true);
    expect(fs.readFileSync(path.join(t().worktree!, 'setup-saw'), 'utf8')).toBe('API=http://localhost:1'); // the script ran after the copy
  }, 60000);

  test('a setup script that fails blocks the ticket and shows its output', async () => {
    const { t, opened, store, projectId } = await started({ before: (c, repoId) => c.team.updateRepo(repoId, { setupCommand: 'echo "no lockfile found"; exit 3' }) });
    expect(t().status).toBe('blocked');
    expect(t().notes).toMatch(/setup script failed \(exit 3\).*no lockfile found/s);
    expect(store.listSessions(projectId).filter((s) => s.ticketId === t().id)).toEqual([]); // no dev started on a broken copy
    expect(opened.filter((o) => o.opts.cwd === t().worktree)).toEqual([]);
  }, 60000);
});

describe("a repo's own checks run at hand-in", () => {
  test('they replace the package.json scripts, in order, and a failure sends the work back with its output', async () => {
    const ok = await started({ before: (c, repoId) => c.team.updateRepo(repoId, { checks: ['echo one >> order', 'echo two >> order'] }) });
    ok.commit('package.json', JSON.stringify({ scripts: { test: 'exit 1' } })); // not run: the repo has its own checks
    const dev = ok.opened.find((o) => o.opts.cwd === ok.t().worktree)!;
    expect(dev.opts.systemPromptAppend).toMatch(/## This repo's setup\n.*runs this repo's own checks, not the package\.json scripts: `echo one >> order`, `echo two >> order`/s);
    expect(await ok.handIn()).toMatch(/is now in_review/);
    expect(fs.readFileSync(path.join(ok.t().worktree!, 'order'), 'utf8')).toBe('one\ntwo\n');
    expect(ok.t().handin?.checks).toBe('echo one >> order and echo two >> order passed');

    const bad = await started({ before: (c, repoId) => c.team.updateRepo(repoId, { checks: ['echo "Error: chart is invalid"; exit 1'] }) });
    bad.commit('Chart.yaml', 'broken');
    const out = await bad.handIn();
    expect(out).toMatch(/^Error: .*failed \(exit 1\)/s);
    expect(out).toContain('Error: chart is invalid');
    expect(bad.t().status).toBe('in_progress');
  }, 90000);
});

describe('what a repo is decides how its tickets are checked', () => {
  test('a config repo needs no screenshot and no QA, and says so when it is ready; merging one that deploys carries a warning', async () => {
    const c = await started({ github: true, before: (x, repoId) => { x.team.updateRepo(repoId, { kind: 'config', mergingDeploys: true }); x.team.playbook.update(x.projectId, 'start', 'npm start', 'you', 'x'); } });
    c.commit('values.yaml', 'replicas: 2');
    expect(await c.handIn()).toMatch(/is now in_review/); // a browser and a Start command are there, and still no proof is asked
    const reviewer = c.store.sessionForTicket(c.t().id, 'reviewer')!;
    await c.team.pipeline.verdict(c.t().id, { sessionId: reviewer.id, character: 'Lea', role: 'reviewer' }, { summary: 'fine', findings: [] });
    expect(c.t().status).toBe('ready_to_merge');
    expect(c.store.sessionForTicket(c.t().id, 'qa')).toBeUndefined();
    const ready = c.team.inbox(c.projectId).find((i) => i.kind === 'review')!;
    expect(ready.text).toMatch(/no QA: a config repo has nothing to run/);
    expect(ready.text).toMatch(/⚠ merging deploys/);
    expect(c.team.inbox(c.projectId).some((i) => i.kind === 'alert' && /skipped QA/.test(i.text))).toBe(false);
  }, 60000);

  test('an app still needs its screenshot', async () => {
    const c = await started({ github: true, before: (x) => { x.team.playbook.update(x.projectId, 'start', 'npm start', 'you', 'x'); } });
    c.commit('App.js', 'changed');
    expect(await c.handIn()).toMatch(/Run the app first/);
  }, 60000);

  test('a service is reviewed and tested, without a screenshot', async () => {
    const c = await started({ github: true, before: (x, repoId) => { x.team.updateRepo(repoId, { kind: 'service' }); x.team.playbook.update(x.projectId, 'start', 'npm start', 'you', 'x'); } });
    c.commit('server.js', 'changed');
    expect(await c.handIn()).toMatch(/is now in_review/);
    const reviewer = c.store.sessionForTicket(c.t().id, 'reviewer')!;
    await c.team.pipeline.verdict(c.t().id, { sessionId: reviewer.id, character: 'Lea', role: 'reviewer' }, { summary: 'fine', findings: [] });
    expect(c.t().status).toBe('in_qa');
  }, 60000);
});

test("the reviewer's and QA's copies get the copied files too", async () => {
  const c = await started({ github: true, before: (x, repoId) => {
    fs.writeFileSync(path.join(x.proj, '.gitignore'), '.env.local\n');
    fs.writeFileSync(path.join(x.proj, '.env.local'), 'KEY=1');
    git(x.proj, ['add', '-A']); git(x.proj, ['commit', '-qm', 'ignore']);
    x.team.updateRepo(repoId, { kind: 'service', copyFiles: ['.env.local'] });
  } });
  c.commit('server.js', 'changed');
  expect(await c.handIn()).toMatch(/is now in_review/);
  const reviewer = c.store.sessionForTicket(c.t().id, 'reviewer')!;
  expect(fs.readFileSync(path.join(reviewer.cwd!, '.env.local'), 'utf8')).toBe('KEY=1');
}, 60000);
