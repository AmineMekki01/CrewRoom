import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  GitLock, gitState, setupRepo, createWorktree, removeWorktree, branchStatus, mergeBranch, installHooks, HOOK_MARK,
} from '../src/core/git';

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
  expect(await branchStatus(wt, 'main')).toEqual({ dirty: false, ahead: 1 });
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
