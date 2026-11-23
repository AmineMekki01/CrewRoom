import os from 'node:os';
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

describe('proof that is easy to read', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));

  test('identical screenshots are shown once, with how many checks they cover', async () => {
    const { listProof: list, proofMarkdown: md } = await import('../src/core/evidence');
    const d = dir();
    for (const n of ['a.png', 'b.png', 'c.png']) fs.writeFileSync(path.join(d, n), 'same pixels');
    fs.writeFileSync(path.join(d, 'd.png'), 'other pixels');
    const p = list(d);
    expect(p.map((x) => [x.name, x.repeats ?? 1])).toEqual([['a.png', 3], ['d.png', 1]]);
    expect(md(p.map((x) => ({ ...x, url: `https://x/${x.name}` })))).toBe('![a.png](https://x/a.png) (same screen for 3 checks)\n![d.png](https://x/d.png)');
  });

  test("errors in the app's console are picked out of the saved logs", async () => {
    const { consoleErrors } = await import('../src/core/evidence');
    const d = dir();
    fs.writeFileSync(path.join(d, 'console-1.log'), [
      '[      81ms] [WARNING] "shadow*" style props are deprecated. Use "boxShadow". @ http://localhost:4105/x.bundle:33144',
      '[      95ms] TypeError: Cannot read properties of undefined (reading \'0\')',
      '[      99ms] TypeError: Cannot read properties of undefined (reading \'0\')',
      '[     100ms] [ERROR] The above error occurred in the <NoteCard> component:',
      '    at AppErrorBoundary (http://localhost:4105/x.bundle:50350:7)',
    ].join('\n'));
    fs.writeFileSync(path.join(d, 'console-2.log'), '[ 5ms] [LOG] fine\n');
    expect(consoleErrors(d)).toEqual(["TypeError: Cannot read properties of undefined (reading '0')", '[ERROR] The above error occurred in the <NoteCard> component:']);
  });

  test('videos keep every change but skip the still stretches (when a full ffmpeg is installed)', async () => {
    const { shortenVideos, findFfmpeg } = await import('../src/core/evidence');
    const ff = await findFfmpeg();
    if (!ff) return; // nothing to trim with: the original stays
    const d = dir();
    const { execFileSync } = await import('node:child_process');
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:d=6:r=20', '-f', 'lavfi', '-i', 'testsrc=s=160x120:d=1:r=20',
      '-filter_complex', '[0][1]concat=n=2', '-c:v', 'libvpx', path.join(d, 'video-1.webm')]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(d, 'video-1.webm'), old, old); // finished a while ago
    await shortenVideos(d);
    expect(fs.readdirSync(d)).toEqual(['video-1-short.webm']);
    const secs = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(d, 'video-1-short.webm')]).toString());
    expect(secs).toBeLessThan(3);
    await shortenVideos(d); // never twice
    expect(fs.readdirSync(d)).toEqual(['video-1-short.webm']);
  }, 60000);
});

describe('proof: review fixes', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  test('a video still being written is left alone', async () => {
    const { shortenVideos, findFfmpeg } = await import('../src/core/evidence');
    const ff = await findFfmpeg();
    if (!ff) return;
    const d = dir();
    const { execFileSync } = await import('node:child_process');
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:d=6:r=20', '-c:v', 'libvpx', path.join(d, 'video-1.webm')]);
    await shortenVideos(d); // just written: Playwright may still be recording it
    expect(fs.readdirSync(d)).toEqual(['video-1.webm']);
  });

  test('failed requests (a missing favicon, an expected 401) are not app errors', async () => {
    const { consoleErrors } = await import('../src/core/evidence');
    const d = dir();
    fs.writeFileSync(path.join(d, 'console-1.log'), [
      '[  5ms] [ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://localhost:4100/favicon.ico:0',
      '[  9ms] [ERROR] Failed to load resource: the server responded with a status of 401 (Unauthorized) @ http://localhost:4100/api/login:0',
    ].join('\n'));
    expect(consoleErrors(d)).toEqual([]);
  });
});

test('each console error comes with the browser steps that led to it', async () => {
  const { consoleErrorsWithSteps } = await import('../src/core/evidence');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  fs.writeFileSync(path.join(d, 'console-2026-11-23T15-06-16-796Z.log'),
    "[ 95ms] TypeError: Cannot read properties of undefined (reading '0')\n[ 100ms] [ERROR] The above error occurred in the <NoteCard> component:\n");
  fs.writeFileSync(path.join(d, 'console-2026-11-23T15-06-25-537Z.log'), '[ 5ms] [WARNING] fine\n');
  const ev = (id: number, event: any) => ({ id, sessionId: 1, ts: id, event });
  const events = [
    ev(1, { kind: 'tool_call', toolUseId: 'a', name: 'mcp__playwright__browser_take_screenshot', input: {} }),
    ev(2, { kind: 'tool_call', toolUseId: 'b', name: 'mcp__playwright__browser_type', input: { element: 'quick add input', text: 'Milk', submit: true } }),
    ev(3, { kind: 'tool_call', toolUseId: 'c', name: 'mcp__playwright__browser_evaluate', input: { function: "() => {localStorage.setItem('@morrow/notes-v2', JSON.stringify([{id:'healthy',content:'x'}]));\n return 1}" } }),
    ev(4, { kind: 'tool_call', toolUseId: 'd', name: 'mcp__playwright__browser_navigate', input: { url: 'http://localhost:4105' } }),
    ev(5, { kind: 'tool_result', toolUseId: 'd', isError: false, text: '- New console entries: ../../../evidence/1/8/r1-qa/console-2026-11-23T15-06-16-796Z.log#L1-L57' }),
  ];
  expect(consoleErrorsWithSteps(d, events as any)).toEqual([{
    errors: ["TypeError: Cannot read properties of undefined (reading '0')", '[ERROR] The above error occurred in the <NoteCard> component:'],
    after: ['typed "Milk" into quick add input and submitted', "ran in the page: () => {localStorage.setItem('@morrow/notes-v2', JSON.stringify([{id:'healthy',content:'x'}])); return 1}", 'opened http://localhost:4105'],
  }]);
});
