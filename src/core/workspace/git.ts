import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import type { GitState } from '../../shared/types';

const exec = promisify(execFile);

/** A git failure with a message meant for the user. */
export class CrewGitError extends Error {}

/** The branch conflicts with the target branch; the merge was undone. */
export class MergeConflictError extends CrewGitError {
  constructor(public files: string[]) {
    super(`Merge conflict in ${files.join(', ') || 'some files'}.`);
  }
}

/** Every git call made by the app carries CREWROOM_APP=1, which the guard hooks let through. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, env: { ...process.env, CREWROOM_APP: '1' }, maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}
const ok = (p: Promise<unknown>) => p.then(() => true, () => false);

/** Runs git jobs one at a time (FIFO), for operations on a project's shared refs. */
export class GitLock {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}


export async function gitState(dir: string): Promise<GitState> {
  const top = await git(dir, ['rev-parse', '--show-toplevel']).catch(() => null);
  // A folder inside some bigger repo doesn't count: the project must be its own repo.
  if (!top || fs.realpathSync(top) !== fs.realpathSync(dir)) return { repo: false, hasCommit: false, branch: null, dirty: false, fileCount: 0 };
  const [hasCommit, branch, status, files] = await Promise.all([
    ok(git(dir, ['rev-parse', '--verify', '-q', 'HEAD'])),
    git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => null),
    git(dir, ['status', '--porcelain']),
    git(dir, ['ls-files', '-co', '--exclude-standard']),
  ]);
  return { repo: true, hasCommit, branch: branch || null, dirty: status !== '', fileCount: files ? files.split('\n').length : 0 };
}

/**
 * Makes the folder a repo with a first commit of everything not ignored. A repo that already has commits is left as
 * it is (the user's uncommitted work is never committed for them). Returns the default branch: the remote's when
 * it says, else the branch checked out now.
 */
export async function setupRepo(dir: string): Promise<string> {
  const st = await gitState(dir);
  if (!st.repo) await git(dir, ['init', '-q']);
  if (!st.hasCommit) {
    await git(dir, ['add', '-A']);
    if (await git(dir, ['status', '--porcelain'])) await git(dir, ['commit', '-q', '-m', 'Initial commit']);
  }
  const remote = await git(dir, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']).catch(() => '');
  return remote.startsWith('origin/') ? remote.slice('origin/'.length) : git(dir, ['symbolic-ref', '--short', 'HEAD']);
}

/** Creates the ticket's worktree; reuses one left from an interrupted start, or an existing branch (keeps its work). */
export async function createWorktree(repo: string, wt: string, branch: string, base: string): Promise<void> {
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const list = await git(repo, ['worktree', 'list', '--porcelain']);
  const real = fs.existsSync(wt) ? fs.realpathSync(wt) : null;
  if (real && list.split('\n').some((l) => l === `worktree ${real}` || l === `worktree ${wt}`)) return;
  const branchExists = await ok(git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]));
  await git(repo, branchExists ? ['worktree', 'add', '-q', wt, branch] : ['worktree', 'add', '-q', '--no-track', '-b', branch, wt, base]);
}

/**
 * Gives a worktree the project's installed node_modules without installing again: an APFS clone (`cp -c`, instant,
 * no extra disk until files change), falling back to a plain copy. Not a symlink: bundlers like Metro resolve the link
 * back into the project folder and import the wrong files. Kept out of git status. Returns true when it copied.
 */
export async function shareNodeModules(projectPath: string, worktree: string, o: { replace?: boolean } = {}): Promise<boolean> {
  const src = path.join(projectPath, 'node_modules');
  const dst = path.join(worktree, 'node_modules');
  if (!fs.existsSync(src)) return false;
  // A review or QA copy gets the dev's current dependencies each round (a ticket can add some).
  if (o.replace && (fs.existsSync(dst) || isLink(dst))) fs.rmSync(dst, { recursive: true, force: true, maxRetries: 3 });
  if (fs.existsSync(dst) || isLink(dst)) return false;
  await promisify(execFile)('cp', ['-cR', src, dst]).catch(() => promisify(execFile)('cp', ['-R', src, dst]));
  const common = path.resolve(worktree, await git(worktree, ['rev-parse', '--git-common-dir']));
  const exclude = path.join(common, 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (!current.split('\n').includes('/node_modules')) fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}/node_modules\n`);
  return true;
}

const isLink = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** A worktree detached at `ref` (for QA), so the branch stays free for its dev. Replaces one already at `wt`. */
export async function createDetachedWorktree(repo: string, wt: string, ref: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
  fs.rmSync(wt, { recursive: true, force: true });
  await git(repo, ['worktree', 'prune']);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  await git(repo, ['worktree', 'add', '-q', '--detach', wt, ref]);
}

/** Updates origin/<branch> (only the remote-tracking ref; the user's own branches and checkout are untouched). */
export async function fetchBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ['fetch', '-q', 'origin', branch]);
}

/** The commit a branch points at. */
export const tipOf = (repo: string, branch: string): Promise<string> => git(repo, ['rev-parse', branch]);

const mergedRef = (ticketId: number) => `refs/crewroom/merged/${ticketId}`;
/** Remembers where a ticket's branch was when its PR in this repo merged: a later commit there would never ship. */
export async function markMerged(repo: string, ticketId: number, branch: string): Promise<void> {
  await git(repo, ['update-ref', mergedRef(ticketId), branch]);
}
/** Commits on the ticket's branch since its PR in this repo merged (0 when nothing was remembered). */
export async function addedSinceMerge(repo: string, ticketId: number, branch: string): Promise<number> {
  return Number(await git(repo, ['rev-list', '--count', `${mergedRef(ticketId)}..${branch}`]).catch(() => 0));
}
export async function forgetMerged(repo: string, ticketId: number): Promise<void> {
  await git(repo, ['update-ref', '-d', mergedRef(ticketId)]).catch(() => undefined);
}

/** After a PR merged on GitHub: fast-forward the project's branch, only when it's checked out and clean. */
export async function pullFastForward(repo: string, branch: string): Promise<{ updated: boolean; note?: string }> {
  const current = await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  if (current !== branch) {
    return { updated: false, note: `${current || 'Another commit'} is checked out in the project folder, so ${branch} wasn't updated. Pull it when you switch back.` };
  }
  if (await git(repo, ['status', '--porcelain', '--untracked-files=no'])) {
    return { updated: false, note: `There are uncommitted changes in the project folder, so ${branch} wasn't updated. Commit or stash them, then pull.` };
  }
  try {
    await git(repo, ['pull', '-q', '--ff-only', 'origin', branch]);
    return { updated: true };
  } catch (e) {
    return { updated: false, note: `Couldn't update ${branch}: ${(e as Error).message.split('\n').slice(-2).join(' ')}` };
  }
}

/** Removes the worktree and its branch. Anything already gone is fine. */
export async function removeWorktree(repo: string, wt: string, branch: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
  fs.rmSync(wt, { recursive: true, force: true });
  await git(repo, ['worktree', 'prune']);
  if (branch) await git(repo, ['branch', '-D', branch]).catch(() => undefined);
}

/**
 * The ticket branch's state as Merge will see it: commits on `branch` itself (not on HEAD), uncommitted changes,
 * and whether the worktree is really on that branch with no rebase or merge left half done.
 */
export async function branchStatus(wt: string, base: string, branch?: string): Promise<{ dirty: boolean; ahead: number; onBranch: boolean; midOperation: boolean }> {
  const target = branch ?? 'HEAD';
  const [status, ahead, head, own] = await Promise.all([
    git(wt, ['status', '--porcelain']),
    git(wt, ['rev-list', '--count', `${base}..${target}`]),
    git(wt, ['symbolic-ref', '-q', 'HEAD']).catch(() => ''),
    git(wt, ['rev-parse', '--path-format=absolute', '--git-dir']),
  ]);
  const midOperation = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].some((f) => fs.existsSync(path.join(own, f)));
  return { dirty: status !== '', ahead: Number(ahead), onBranch: !branch || head === `refs/heads/${branch}`, midOperation };
}

/** Merges a ticket branch into `into` in the project folder, refusing rather than touching the user's work. */
export async function mergeBranch(repo: string, branch: string, into: string): Promise<void> {
  const current = await git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  if (current !== into) throw new CrewGitError(`The project folder has ${current || 'no branch'} checked out: switch the project folder back to ${into} first.`);
  if (await git(repo, ['status', '--porcelain', '--untracked-files=no'])) {
    throw new CrewGitError('There are uncommitted changes in the project folder: commit or stash them first.');
  }
  try {
    await git(repo, ['merge', '--no-ff', '-q', '-m', `Merge ${branch}`, branch]);
  } catch (e) {
    const files = await git(repo, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
    await git(repo, ['merge', '--abort']).catch(() => undefined);
    if (files) throw new MergeConflictError(files.split('\n'));
    throw new CrewGitError(`The merge of ${branch} failed and was undone: ${(e as Error).message.split('\n').slice(-3).join(' ')}`);
  }
}

/**
 * A worktree's shared git folder and its own admin folder (absolute; works when .git is a file too), and the user's
 * local branches: every branch outside swarm/, plus the default branch even if it has no commits yet.
 */
export function gitDirsSync(worktree: string, defaultBranch: string): { common: string; own: string; userBranches: string[] } {
  const run = (args: string[]) => execFileSync('git', args, { cwd: worktree }).toString().trim();
  const [common, own] = run(['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir']).split('\n');
  const branches = run(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter((b) => b && !b.startsWith('swarm/'));
  return { common, own, userBranches: [...new Set([defaultBranch, ...branches])] };
}

export const HOOK_MARK = '# crewroom-hook';

const HOOKS: Record<string, string> = {
  'pre-push': `#!/bin/sh
${HOOK_MARK}
if [ -n "$CREWROOM_AGENT_BRANCH" ] && [ -z "$CREWROOM_APP" ]; then
  echo "Crewroom: agents can't push. Crewroom handles pushing." >&2
  exit 1
fi
exit 0
`,
  'commit-msg': `#!/bin/sh
${HOOK_MARK}
# Agent commits: drop tool co-author trailers so the history reads as the user's own work.
[ -n "$CREWROOM_AGENT_BRANCH" ] || exit 0
grep -v -i '^Co-Authored-By: Claude' "$1" > "$1.crew" && mv "$1.crew" "$1"
exit 0
`,
  'reference-transaction': `#!/bin/sh
${HOOK_MARK}
if [ "$1" != prepared ] || [ -z "$CREWROOM_AGENT_BRANCH" ] || [ -n "$CREWROOM_APP" ]; then
  cat >/dev/null
  exit 0
fi
while read -r old new ref; do
  case "$ref" in
    "refs/heads/$CREWROOM_AGENT_BRANCH") ;;
    refs/heads/*|refs/tags/*)
      echo "Crewroom: you may only change your own branch $CREWROOM_AGENT_BRANCH (tried $ref)" >&2
      exit 1 ;;
  esac
done
exit 0
`,
};

/** Installs the guard hooks in the shared .git, leaving any hook the user already has alone. */
export async function installHooks(repo: string): Promise<{ installed: boolean; note?: string }> {
  const hooksPath = await git(repo, ['config', '--get', 'core.hooksPath']).catch(() => '');
  if (hooksPath) {
    // Git runs the project's own hooks folder (e.g. husky) instead of .git/hooks; don't write into the user's tracked files.
    return { installed: false, note: `This project sets core.hooksPath (${hooksPath}), so Crewroom's git hooks can't run here. Agents are still limited by the sandbox and command guard.` };
  }
  const dir = path.resolve(repo, await git(repo, ['rev-parse', '--git-common-dir']), 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  const skipped: string[] = [];
  for (const [name, body] of Object.entries(HOOKS)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(HOOK_MARK)) {
      skipped.push(name);
      continue;
    }
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  return skipped.length
    ? { installed: false, note: `Kept your existing ${skipped.join(' and ')} hook; agents are still limited by the sandbox and command guard.` }
    : { installed: true };
}

/** Lockfiles and minified files: generated, so they don't count toward how big a change is to review. */
const GENERATED = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|composer\.lock|Gemfile\.lock|go\.sum|[^/]+\.min\.(js|css))$/;

/**
 * How big a branch's change is since it left `base`, generated files left out. The remote's base when there is one:
 * the local one can be behind (a dev that rebased onto origin/main would otherwise count everything merged since).
 */
/**
 * What each commit of the change adds (origin/<base> when there is one), as -U0 diffs: every commit is pushed, so a key
 * added in one and removed in the next is still found.
 */
export async function addedDiff(wt: string, base: string): Promise<string> {
  const remote = await git(wt, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}`]).then(() => true, () => false);
  return git(wt, ['log', '-p', '--no-merges', '-U0', '--no-color', '--no-renames', '--format=', `${remote ? `origin/${base}` : base}..HEAD`]);
}

export async function diffSize(wt: string, base: string): Promise<{ files: number; added: number; removed: number }> {
  const remote = await git(wt, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}`]).then(() => true, () => false);
  const out = await git(wt, ['diff', '--numstat', '--no-renames', `${remote ? `origin/${base}` : base}...HEAD`]);
  const size = { files: 0, added: 0, removed: 0 };
  for (const line of out.split('\n').filter(Boolean)) {
    const [a, r, file] = line.split('\t');
    if (GENERATED.test(file)) continue;
    size.files++;
    size.added += Number(a) || 0; // binary files show "-"
    size.removed += Number(r) || 0;
  }
  return size;
}
