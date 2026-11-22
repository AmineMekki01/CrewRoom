import { deniedGitCommand, devSandbox } from '../src/core/guard';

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
  ['echo "git push is not allowed"', false],
])('deniedGitCommand(%s) denies=%s', (cmd, denied) => {
  expect(deniedGitCommand(cmd) !== null).toBe(denied);
});

test('devSandbox keeps hooks read-only and allows the worktree', () => {
  const s = devSandbox({ worktree: '/w/1', gitDir: '/p/.git', tmpDir: '/h/tmp/1/1' });
  expect(s.enabled).toBe(true);
  expect(s.autoAllowBashIfSandboxed).toBe(true);
  expect(s.filesystem?.allowWrite).toEqual(expect.arrayContaining(['/w/1', '/p/.git', '/h/tmp/1/1']));
  expect(s.filesystem?.denyWrite).toEqual(['/p/.git/hooks']);
  expect(s.network?.allowLocalBinding).toBe(true);
});
