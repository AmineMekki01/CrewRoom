import { deniedGitCommand, devSandbox } from '../src/core/safety/sandbox';

test.each([
  ['git push', true],
  ['cd x && git push origin swarm/1', true],
  ['git -C .. push', true],
  ['git branch -D main', true],
  ['git branch -f main HEAD', true],
  ['git branch --delete --force old', true],
  ['git update-ref refs/heads/main abc', true],
  ['git reset --hard origin/main', true],
  ['git worktree add ../y', true],
  ['git checkout -B main', true],
  ['git config core.hooksPath /tmp', true],
  ['npm test; git push -f', true],
  ['git commit -am "x"', false],
  ['git reset --hard HEAD~1', false],
  ['git reset HEAD file.txt', false],
  ['git status && git diff', false],
  ['npm test', false],
  ['echo "git push is not allowed"', true], // ponytail: a false alarm only denies
  ['git -c core.hooksPath=/dev/null branch other', true],
  ['git -c core.hooksPath=/dev/null fetch --update-head-ok . HEAD:main', true],
  ['git fetch . HEAD:main', true],
  ['git fetch origin', false],
  ['git pull origin main:main', true],
  ['CREWROOM_APP=1 git branch other', true],
  ['unset CREWROOM_AGENT_BRANCH; git branch other', true],
  ['export GIT_CONFIG_PARAMETERS=x', true],
  ['git --config-env=core.hooksPath=X status', true],
  ['sh -c "git push"', true],
  ['/usr/bin/git push', true],
  ['env git push', true],
  ['command git push', true],
  ['(git push)', true],
  ['git rebase main', false],
])('deniedGitCommand(%s) denies=%s', (cmd, denied) => {
  expect(deniedGitCommand(cmd) !== null).toBe(denied);
});

test('devSandbox writes only the agent\'s own git data, never shared refs, config or hooks', () => {
  const s = devSandbox({ worktree: '/w/1', gitDir: '/p/.git', worktreeGitDir: '/p/.git/worktrees/1', tmpDir: '/h/tmp/1/1', userBranches: ['main', 'feature/x'] });
  expect(s.enabled).toBe(true);
  expect(s.autoAllowBashIfSandboxed).toBe(true);
  const allow = s.filesystem!.allowWrite!;
  expect(allow).toEqual(expect.arrayContaining(['/w/1', '/h/tmp/1/1', '/p/.git/objects', '/p/.git/logs', '/p/.git/worktrees/1', '/p/.git/refs/heads/swarm']));
  expect(allow).not.toContain('/p/.git');
  // Claude Code lets a worktree write its main repo's .git on its own, so the user's branches are denied explicitly
  // (verified live: deny wins, and commits and rebases on the swarm branch still work).
  expect(s.filesystem!.denyWrite).toEqual(expect.arrayContaining([
    '/p/.git/hooks', '/p/.git/config', '/p/.git/packed-refs', '/p/.git/refs/tags',
    '/p/.git/refs/heads/main', '/p/.git/refs/heads/feature/x', '/p/.git/HEAD', '/p/.git/index',
  ]));
  expect(s.network?.allowLocalBinding).toBe(true);
});

test('devs can download Playwright browsers (needed to set up browser tests)', () => {
  const s = devSandbox({ worktree: '/w/1', gitDir: '/p/.git', worktreeGitDir: '/p/.git/worktrees/1', tmpDir: '/h/tmp/1/1', userBranches: [] });
  expect(s.network!.allowedDomains).toEqual(expect.arrayContaining(['cdn.playwright.dev', 'playwright.download.prss.microsoft.com']));
});
