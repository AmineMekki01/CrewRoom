import fs from 'node:fs';
import path from 'node:path';
import { tmp, git } from './harness';
import { evidenceDir, listProof, publishProof, proofMarkdown, type Proof } from '../src/core/evidence';
import type { Ticket } from '../src/shared/types';

const ticket = { id: 7, projectId: 3, round: 2 } as Ticket;

function project() {
  const dir = tmp('proj-');
  fs.writeFileSync(path.join(dir, 'App.js'), 'app');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  const origin = tmp('origin-');
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', origin]);
  return { dir, origin };
}

function proofs(n = 2) {
  const d = tmp('proof-');
  fs.writeFileSync(path.join(d, 'a-home.png'), 'png');
  if (n > 1) fs.writeFileSync(path.join(d, 'b-flow.webm'), 'webm');
  fs.writeFileSync(path.join(d, 'trace.zip'), 'zip');
  return listProof(d);
}

test('evidenceDir is per project, ticket, round and role', () => {
  expect(evidenceDir('/h', ticket, 'qa')).toBe('/h/evidence/3/7/r2-qa');
  expect(evidenceDir('/h', ticket, 'dev', 1)).toBe('/h/evidence/3/7/r1-dev');
});

test('listProof classifies images and videos and ignores the rest', () => {
  expect(proofs().map((p) => [p.name, p.kind, p.url])).toEqual([['a-home.png', 'image', null], ['b-flow.webm', 'video', null]]);
  expect(listProof('/nope')).toEqual([]);
});

test('first publish creates the orphan branch with only the proof', async () => {
  const { dir, origin } = project();
  const home = tmp('home-');
  const out = await publishProof({ home, projectId: 3, projectPath: dir, repo: 'me/notes', ticketId: 7, round: 2, role: 'qa', proofs: proofs() });
  expect(out.map((p) => p.url)).toEqual([
    'https://github.com/me/notes/blob/crewroom-evidence/t7/r2-qa/a-home.png?raw=true',
    'https://github.com/me/notes/blob/crewroom-evidence/t7/r2-qa/b-flow.webm?raw=true',
  ]);
  const files = git(origin, ['ls-tree', '-r', '--name-only', 'crewroom-evidence']).split('\n');
  expect(files).toEqual(['t7/r2-qa/a-home.png', 't7/r2-qa/b-flow.webm']);
});

test('second publish adds to the branch', async () => {
  const { dir, origin } = project();
  const home = tmp('home-');
  await publishProof({ home, projectId: 3, projectPath: dir, repo: 'me/notes', ticketId: 7, round: 1, role: 'dev', proofs: proofs(1) });
  await publishProof({ home, projectId: 3, projectPath: dir, repo: 'me/notes', ticketId: 7, round: 1, role: 'qa', proofs: proofs(1) });
  expect(git(origin, ['ls-tree', '-r', '--name-only', 'crewroom-evidence']).split('\n')).toEqual(['t7/r1-dev/a-home.png', 't7/r1-qa/a-home.png']);
  expect(git(dir, ['branch', '--show-current'])).toBe('main');
});

test('a failed push returns local-only proof', async () => {
  const { dir } = project();
  git(dir, ['remote', 'remove', 'origin']);
  const out = await publishProof({ home: tmp('home-'), projectId: 3, projectPath: dir, repo: 'me/notes', ticketId: 7, round: 1, role: 'dev', proofs: proofs() });
  expect(out.every((p) => p.url === null)).toBe(true);
});

test('proofMarkdown: images inline, videos linked, local-only named', () => {
  const p: Proof[] = [
    { name: 'home.png', kind: 'image', local: '/x/home.png', url: 'https://u/home.png' },
    { name: 'flow.webm', kind: 'video', local: '/x/flow.webm', url: 'https://u/flow.webm' },
    { name: 'local.png', kind: 'image', local: '/x/local.png', url: null },
  ];
  expect(proofMarkdown(p)).toBe('![home.png](https://u/home.png)\n[▶ flow.webm](https://u/flow.webm)\n`local.png` (in Crewroom)');
});
