import { expect, test } from 'vitest';
import { devSandbox } from '../src/core/safety/sandbox';
import { allowedHost } from '../src/core/safety/egress';

test('agents can install packages for any kind of project, but still reach no git host', () => {
  const dev = devSandbox({ worktree: '/w', gitDir: '/g', worktreeGitDir: '/g/w', tmpDir: '/t', userBranches: [] }).network!.allowedDomains!;
  for (const host of ['pypi.org', 'files.pythonhosted.org', 'conda.anaconda.org', 'repo.anaconda.com', 'cloud.r-project.org', 'bioconductor.org', 'crates.io', 'proxy.golang.org', 'rubygems.org', 'registry.npmjs.org']) {
    expect(dev).toContain(host);
    expect(allowedHost(host)).toBe(true);
  }
  for (const host of ['github.com', 'gitlab.com', 'bitbucket.org', 'codeload.github.com']) {
    expect(dev).not.toContain(host);
    expect(allowedHost(host)).toBe(false);
  }
});
