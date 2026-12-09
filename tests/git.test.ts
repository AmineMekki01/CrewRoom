import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  GitLock, gitState, setupRepo, createWorktree, removeWorktree, branchStatus, mergeBranch, installHooks, HOOK_MARK,
  shareNodeModules, createDetachedWorktree, pullFastForward,
} from '../src/core/workspace/git';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crew-git-'));
const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd, env: { ...process.env, ...env }, stdio: 'pipe' }).toString().trim();

/** A repo with one commit on `main` and a local identity. */
async function repo(): Promise<string> {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  await setupRepo(dir);
  return dir;
}

function commitIn(dir: string, file: string, env: Record<string, string> = {}) {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, ['add', file], env);
  git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', file], env);
}

test('gitState on a plain folder is not a repo', async () => {
  expect(await gitState(tmp())).toMatchObject({ repo: false, hasCommit: false });
});

test('setupRepo commits everything in a folder with no commits', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'x.js'), '1');
  fs.writeFileSync(path.join(dir, 'y.js'), '2');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  expect(await gitState(dir)).toMatchObject({ repo: true, hasCommit: false, fileCount: 2 });
  expect(await setupRepo(dir)).toBe('main');
  expect(await gitState(dir)).toMatchObject({ repo: true, hasCommit: true, dirty: false, branch: 'main' });
});

test('worktree round trip', async () => {
  const dir = await repo();
  const wt = path.join(tmp(), 'w1');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  commitIn(wt, 'b.txt');
  expect(await branchStatus(wt, 'main', 'swarm/1-x')).toEqual({ dirty: false, ahead: 1, onBranch: true, midOperation: false });
  await mergeBranch(dir, 'swarm/1-x', 'main');
  expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(true);
  await removeWorktree(dir, wt, 'swarm/1-x');
  expect(fs.existsSync(wt)).toBe(false);
  expect(git(dir, ['branch', '--list', 'swarm/1-x'])).toBe('');
  await removeWorktree(dir, wt, 'swarm/1-x'); // already gone is fine
});

test('merge refuses a dirty project', async () => {
  const dir = await repo();
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  commitIn(wt, 'b.txt');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed');
  const head = git(dir, ['rev-parse', 'HEAD']);
  await expect(mergeBranch(dir, 'swarm/1-x', 'main')).rejects.toThrow(/uncommitted changes in the project folder/);
  expect(git(dir, ['rev-parse', 'HEAD'])).toBe(head);
});

test('merge refuses when another branch is checked out', async () => {
  const dir = await repo();
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  commitIn(wt, 'b.txt');
  git(dir, ['checkout', '-q', '-b', 'other']);
  await expect(mergeBranch(dir, 'swarm/1-x', 'main')).rejects.toThrow(/switch the project folder back to main/);
});

test('hooks block agent ref changes', async () => {
  const dir = await repo();
  expect(await installHooks(dir)).toEqual({ installed: true });
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  const agent = { CREWROOM_AGENT_BRANCH: 'swarm/1-x' };
  expect(() => git(wt, ['branch', 'other'], agent)).toThrow();
  expect(() => commitIn(wt, 'c.txt', agent)).not.toThrow();
  expect(() => git(wt, ['branch', 'other'])).not.toThrow();
});

test('existing hooks are not overwritten', async () => {
  const dir = await repo();
  const hook = path.join(dir, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\necho mine\n', { mode: 0o755 });
  const r = await installHooks(dir);
  expect(r.installed).toBe(false);
  expect(r.note).toMatch(/existing pre-push/);
  expect(fs.readFileSync(hook, 'utf8')).toBe('#!/bin/sh\necho mine\n');
  expect(fs.readFileSync(hook, 'utf8')).not.toContain(HOOK_MARK);
});

test('GitLock runs one at a time', async () => {
  const lock = new GitLock();
  let active = 0;
  let max = 0;
  const job = () => lock.run(async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
  });
  await Promise.all([job(), job(), job()]);
  expect(max).toBe(1);
});

test('agent commits lose tool co-author trailers; the user commits keep theirs', async () => {
  const dir = await repo();
  await installHooks(dir);
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  const msg = 'Add x\n\nBody line.\n\nCo-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>\nCo-Authored-By: Sam <sam@x.dev>\n';
  const commitMsg = (cwd: string, env: Record<string, string>) => {
    fs.writeFileSync(path.join(cwd, `${Date.now()}.txt`), 'x');
    git(cwd, ['add', '-A'], env);
    git(cwd, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg], env);
    return git(cwd, ['log', '-1', '--format=%B']);
  };
  const agent = commitMsg(wt, { CREWROOM_AGENT_BRANCH: 'swarm/1-x' });
  expect(agent).not.toMatch(/Claude/);
  expect(agent).toContain('Co-Authored-By: Sam <sam@x.dev>');
  expect(agent).toContain('Body line.');
  expect(commitMsg(dir, {})).toContain('Co-Authored-By: Claude Haiku');
});

test('a project that sets core.hooksPath gets a note instead of a false "installed"', async () => {
  const dir = await repo();
  git(dir, ['config', 'core.hooksPath', '.husky']);
  const r = await installHooks(dir);
  expect(r.installed).toBe(false);
  expect(r.note).toMatch(/core\.hooksPath/);
});

test('cloned node_modules are a real folder and don\'t make the worktree dirty', async () => {
  const dir = await repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  git(dir, ['add', '.gitignore']);
  git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'ignore']);
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  expect(await shareNodeModules(dir, wt)).toBe(true);
  // A real folder (an APFS clone), not a symlink: bundlers like Metro follow links back into the project folder.
  expect(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink()).toBe(false);
  expect(fs.statSync(path.join(wt, 'node_modules')).isDirectory()).toBe(true);
  expect(fs.existsSync(path.join(wt, 'node_modules', 'x'))).toBe(true);
  expect((await branchStatus(wt, 'main', 'swarm/1-x')).dirty).toBe(false);
  expect(await shareNodeModules(dir, wt)).toBe(false); // already there
});

test('no node_modules in the project: nothing linked', async () => {
  const dir = await repo();
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  expect(await shareNodeModules(dir, wt)).toBe(false);
  expect(fs.existsSync(path.join(wt, 'node_modules'))).toBe(false);
});

test('detached QA worktree sits at the branch tip and leaves the branch free', async () => {
  const dir = await repo();
  const wt = path.join(tmp(), 'w');
  await createWorktree(dir, wt, 'swarm/1-x', 'main');
  commitIn(wt, 'b.txt');
  const qa = path.join(tmp(), 'qa');
  await createDetachedWorktree(dir, qa, 'swarm/1-x');
  expect(git(qa, ['rev-parse', 'HEAD'])).toBe(git(wt, ['rev-parse', 'HEAD']));
  expect(() => git(qa, ['symbolic-ref', '-q', 'HEAD'])).toThrow();
  commitIn(wt, 'c.txt'); // the dev can keep committing on its branch
  await createDetachedWorktree(dir, qa, 'swarm/1-x'); // recreated at the new tip
  expect(fs.existsSync(path.join(qa, 'c.txt'))).toBe(true);
});

test('pullFastForward updates a clean checkout, and refuses with a note when dirty or on another branch', async () => {
  const dir = await repo();
  const origin = tmp();
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', origin]);
  git(dir, ['push', '-q', 'origin', 'main']);
  const other = tmp();
  git(other, ['clone', '-q', origin, '.']);
  commitIn(other, 'merged.txt');
  git(other, ['push', '-q', 'origin', 'main']);
  expect(await pullFastForward(dir, 'main')).toEqual({ updated: true });
  expect(fs.existsSync(path.join(dir, 'merged.txt'))).toBe(true);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'local edit');
  expect(await pullFastForward(dir, 'main')).toMatchObject({ updated: false, note: expect.stringMatching(/uncommitted changes/) });
  git(dir, ['checkout', '-q', '--', 'a.txt']);
  git(dir, ['checkout', '-q', '-b', 'mine']);
  expect(await pullFastForward(dir, 'main')).toMatchObject({ updated: false, note: expect.stringMatching(/mine is checked out/) });
});

test('setting up a repo that already has commits leaves uncommitted work alone, and reads the default branch from the remote', async () => {
  const { setupRepo } = await import('../src/core/workspace/git');
  const { git: run, tmp: mk } = await import('./harness');
  const fsx = await import('node:fs');
  const pathx = await import('node:path');
  const origin = mk('origin-');
  run(origin, ['init', '-q', '-b', 'develop']);
  fsx.writeFileSync(pathx.join(origin, 'a.txt'), 'a');
  run(origin, ['add', '-A']);
  run(origin, ['commit', '-qm', 'first']);
  const clone = pathx.join(mk('clone-'), 'repo');
  run(pathx.dirname(clone), ['clone', '-q', origin, clone]);
  run(clone, ['switch', '-q', '-c', 'my-feature']);
  fsx.writeFileSync(pathx.join(clone, 'wip.txt'), 'half done');
  expect(await setupRepo(clone)).toBe('develop'); // the remote's default, not the branch checked out now
  expect(run(clone, ['status', '--porcelain'])).toContain('wip.txt'); // still uncommitted
  expect(run(clone, ['log', '--oneline'])).not.toMatch(/Initial commit/);
});
