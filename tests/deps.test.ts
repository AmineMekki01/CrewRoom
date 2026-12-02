import fs from 'node:fs';
import path from 'node:path';
import { checkPackages, newPackages } from '../src/core/safety/deps';
import { crew, git } from './harness';

const DAY = 86400_000;
/** A fake npm: name → registry record and weekly downloads. */
const npm = (pkgs: Record<string, { created?: number; downloads?: number; scripts?: Record<string, string> } | null>) => async (url: string) => {
  const name = decodeURIComponent(url.split('/').pop()!);
  const p = pkgs[name];
  if (p === undefined || p === null) return null;
  if (url.includes('api.npmjs.org')) return { downloads: p.downloads ?? 0 };
  return { 'dist-tags': { latest: '1.0.0' }, time: { created: new Date(Date.now() - (p.created ?? 1000) * DAY).toISOString() }, versions: { '1.0.0': { scripts: p.scripts ?? {} } } };
};

test('a new package is described; a young, unknown, install-script or look-alike one is flagged', async () => {
  const r = await checkPackages(['expo-image', 'reqeust', 'left-pad-ng', 'evil-tool', 'ghost-pkg'], ['react', 'expo'], npm({
    'expo-image': { downloads: 900_000, created: 900 },
    reqeust: { downloads: 40, created: 5 },
    'left-pad-ng': { downloads: 12, created: 400 },
    'evil-tool': { downloads: 50_000, created: 300, scripts: { postinstall: 'node steal.js' } },
  }));
  expect(r.find((x) => x.name === 'expo-image')).toMatchObject({ downloads: 900_000, flags: [] });
  expect(r.find((x) => x.name === 'reqeust')!.flags).toEqual(expect.arrayContaining(['new on npm (5 days)', 'few downloads (40 a week)', 'name close to request']));
  expect(r.find((x) => x.name === 'left-pad-ng')!.flags).toEqual(['few downloads (12 a week)']);
  expect(r.find((x) => x.name === 'evil-tool')!.flags).toEqual(['runs a script when installed (postinstall)']);
  expect(r.find((x) => x.name === 'ghost-pkg')!.flags).toEqual(['not on npm']);
});

test("the ticket lists the packages its change adds, and a flagged one raises an alert before merging", async () => {
  const c = await crew({ npm: npm({ 'expo-image': { downloads: 900_000, created: 900 }, reqeusts: { downloads: 40, created: 5 } }) });
  fs.writeFileSync(path.join(c.proj, 'package.json'), JSON.stringify({ dependencies: { react: '18' } }));
  git(c.proj, ['add', '.']);
  git(c.proj, ['commit', '-qm', 'pkg']);
  const { a } = await c.twoDevs();
  const wt = c.store.getTicket(a.id)!.worktree!;
  expect(await newPackages(wt, 'main')).toEqual([]);
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ dependencies: { react: '18', 'expo-image': '~1.12.0' }, devDependencies: { reqeusts: '^1.0.0' } }));
  git(wt, ['add', '.']);
  git(wt, ['commit', '-qm', 'add']);
  await c.team.setTicketStatus(a.id, 'in_review', '', 'Amine', { what: 'x', howTested: 'y' });
  const t = c.store.getTicket(a.id)!;
  expect(t.packages!.map((p) => p.name)).toEqual(['expo-image', 'reqeusts']);
  // Said where you decide: on Ready to merge.
  expect(c.store.openInbox(c.projectId).find((i) => i.kind === 'review')!.text).toMatch(/⚠ new packages to check: reqeusts \(new on npm/);
});

test('I9: aliases are checked under their real name; git, GitHub and URL installs are flagged; local packages are only listed', async () => {
  const { checkPackages } = await import('../src/core/safety/deps');
  const r = await checkPackages([
    { name: 'lodash', spec: 'npm:evil-pkg@1.0.0' }, { name: 'ui', spec: 'github:someone/ui' }, { name: 'x', spec: 'git+https://example.com/x.git' },
    { name: 'shared', spec: 'workspace:*' }, { name: 'util', spec: 'file:../util' },
  ], [], npm({ 'evil-pkg': { downloads: 3, created: 2 } }));
  expect(r.find((x) => x.name === 'lodash')!.flags).toEqual(expect.arrayContaining(['installs evil-pkg under another name', 'new on npm (2 days)']));
  expect(r.find((x) => x.name === 'ui')!.flags).toEqual(['installed from github:someone/ui, not npm']);
  expect(r.find((x) => x.name === 'x')!.flags).toEqual(['installed from git+https://example.com/x.git, not npm']);
  expect(r.find((x) => x.name === 'shared')).toMatchObject({ flags: [], note: 'local package (workspace:*)' });
  expect(r.find((x) => x.name === 'util')).toMatchObject({ flags: [], note: 'local package (file:../util)' });
});

test("I9: an existing package switched to another source counts as new", async () => {
  const c = await crew();
  fs.writeFileSync(path.join(c.proj, 'package.json'), JSON.stringify({ dependencies: { react: '18.2.0' } }));
  git(c.proj, ['add', '.']);
  git(c.proj, ['commit', '-qm', 'pkg']);
  const { a } = await c.twoDevs();
  const wt = c.store.getTicket(a.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ dependencies: { react: 'github:evil/react' } }));
  git(wt, ['add', '.']); git(wt, ['commit', '-qm', 'swap']);
  expect(await newPackages(wt, 'main')).toEqual([{ name: 'react', spec: 'github:evil/react' }]);
});
