import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, git } from './harness';
import { evidenceDir, listProof, publishProof, proofMarkdown, type Proof } from '../src/core/workspace/evidence';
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
  const out = await publishProof({ home, projectId: 3, projectPath: dir, repo: { githubRepo: 'me/notes', host: null }, ticketId: 7, round: 2, role: 'qa', proofs: proofs() });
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
  await publishProof({ home, projectId: 3, projectPath: dir, repo: { githubRepo: 'me/notes', host: null }, ticketId: 7, round: 1, role: 'dev', proofs: proofs(1) });
  await publishProof({ home, projectId: 3, projectPath: dir, repo: { githubRepo: 'me/notes', host: null }, ticketId: 7, round: 1, role: 'qa', proofs: proofs(1) });
  expect(git(origin, ['ls-tree', '-r', '--name-only', 'crewroom-evidence']).split('\n')).toEqual(['t7/r1-dev/a-home.png', 't7/r1-qa/a-home.png']);
  expect(git(dir, ['branch', '--show-current'])).toBe('main');
});

test('a failed push returns local-only proof', async () => {
  const { dir } = project();
  git(dir, ['remote', 'remove', 'origin']);
  const out = await publishProof({ home: tmp('home-'), projectId: 3, projectPath: dir, repo: { githubRepo: 'me/notes', host: null }, ticketId: 7, round: 1, role: 'dev', proofs: proofs() });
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
    const { listProof: list, proofMarkdown: md } = await import('../src/core/workspace/evidence');
    const d = dir();
    for (const n of ['a.png', 'b.png', 'c.png']) fs.writeFileSync(path.join(d, n), 'same pixels');
    fs.writeFileSync(path.join(d, 'd.png'), 'other pixels');
    const p = list(d);
    expect(p.map((x) => [x.name, x.repeats ?? 1])).toEqual([['a.png', 3], ['d.png', 1]]);
    expect(md(p.map((x) => ({ ...x, url: `https://x/${x.name}` })))).toBe('![a.png](https://x/a.png) (same screen for 3 checks)\n![d.png](https://x/d.png)');
  });

  test("errors in the app's console are picked out of the saved logs", async () => {
    const { consoleErrors } = await import('../src/core/workspace/evidence');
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
    const { shortenVideos, findFfmpeg } = await import('../src/core/workspace/evidence');
    const ff = await findFfmpeg();
    if (!ff) return; // nothing to trim with: the original stays
    const d = dir();
    const { execFileSync } = await import('node:child_process');
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:d=6:r=20', '-f', 'lavfi', '-i', 'testsrc=s=160x120:d=1:r=20',
      '-filter_complex', '[0][1]concat=n=2', '-c:v', 'libvpx', path.join(d, 'video-1.webm')]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(d, 'video-1.webm'), old, old); // finished a while ago
    await shortenVideos(d);
    expect(fs.readdirSync(d).sort()).toEqual(['full', 'video-1-short.webm']);
    expect(fs.readdirSync(path.join(d, 'full'))).toEqual(['video-1.webm']); // the original is kept aside
    const secs = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(d, 'video-1-short.webm')]).toString());
    expect(secs).toBeLessThan(6); // 7 s in: the still held 2 s, the motion at its pace, the end held 2 s
    await shortenVideos(d); // never twice
    expect(fs.readdirSync(d).sort()).toEqual(['full', 'video-1-short.webm']);
  }, 60000);
});

describe('proof: review fixes', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  test('a video still being written is left alone', async () => {
    const { shortenVideos, findFfmpeg } = await import('../src/core/workspace/evidence');
    const ff = await findFfmpeg();
    if (!ff) return;
    const d = dir();
    const { execFileSync } = await import('node:child_process');
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:d=6:r=20', '-c:v', 'libvpx', path.join(d, 'video-1.webm')]);
    await shortenVideos(d); // just written: Playwright may still be recording it
    expect(fs.readdirSync(d)).toEqual(['video-1.webm']);
  });

  test('failed requests (a missing favicon, an expected 401) are not app errors', async () => {
    const { consoleErrors } = await import('../src/core/workspace/evidence');
    const d = dir();
    fs.writeFileSync(path.join(d, 'console-1.log'), [
      '[  5ms] [ERROR] Failed to load resource: the server responded with a status of 404 (Not Found) @ http://localhost:4100/favicon.ico:0',
      '[  9ms] [ERROR] Failed to load resource: the server responded with a status of 401 (Unauthorized) @ http://localhost:4100/api/login:0',
    ].join('\n'));
    expect(consoleErrors(d)).toEqual([]);
  });
});

test('each console error comes with the browser steps that led to it', async () => {
  const { consoleErrorsWithSteps } = await import('../src/core/workspace/evidence');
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

describe('error steps: review fixes', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  const ev = (id: number, event: any) => ({ id, sessionId: 1, ts: id, event });
  const call = (id: number, name: string, input: any) => ev(id, { kind: 'tool_call', toolUseId: `t${id}`, name: `mcp__playwright__browser_${name}`, input });
  const result = (id: number, of: number, text: string) => ev(id, { kind: 'tool_result', toolUseId: `t${of}`, isError: false, text });

  test('each error is tied to the action whose line range holds it, not the first action that logged anything', async () => {
    const { consoleErrorsWithSteps } = await import('../src/core/workspace/evidence');
    const d = dir();
    fs.writeFileSync(path.join(d, 'console-A.log'), '[ 1ms] [INFO] Download the React DevTools\n[ 9ms] TypeError: x is undefined\n[ 9ms] [ERROR] The above error occurred in the <List> component:\n');
    const events = [
      call(1, 'navigate', { url: 'http://localhost:4105' }), result(2, 1, '### Events\n- New console entries: ../console-A.log#L1'),
      call(3, 'click', { element: 'Delete button' }), result(4, 3, '### Events\n- New console entries: ../console-A.log#L2-L3'),
    ];
    expect(consoleErrorsWithSteps(d, events as any)).toEqual([{
      errors: ['TypeError: x is undefined', '[ERROR] The above error occurred in the <List> component:'],
      after: ['opened http://localhost:4105', 'clicked Delete button'],
    }]);
  });

  test('a group lists at most 5 errors, missing input never crashes, and secrets stay hidden', async () => {
    const { consoleErrorsWithSteps } = await import('../src/core/workspace/evidence');
    const d = dir();
    fs.writeFileSync(path.join(d, 'console-B.log'), Array.from({ length: 8 }, (_, i) => `[ 1ms] Error: item ${i} not found`).join('\n'));
    const events = [
      call(1, 'navigate_back', null),
      call(2, 'type', { element: 'Password field', text: 'hunter2' }),
      call(3, 'navigate', { url: 'http://localhost:4105/login?token=abc123' }), result(4, 3, 'New console entries: ../console-B.log#L1-L8'),
    ];
    const [g] = consoleErrorsWithSteps(d, events as any);
    expect(g.errors).toEqual(['Error: item 0 not found', 'Error: item 1 not found', 'Error: item 2 not found', 'Error: item 3 not found', 'Error: item 4 not found', '(+3 more)']);
    expect(g.after).toEqual(['went back', 'typed (hidden) into Password field', 'opened http://localhost:4105/login']);
  });

  test('on the PR, errors and steps are code, so tags, @names and markdown show as written', async () => {
    const { consoleErrorLines } = await import('../src/core/workspace/evidence');
    const md = consoleErrorLines([{ errors: ['[ERROR] The above error occurred in the <NoteCard> component:'], after: ["ran in the page: localStorage.getItem('@morrow/notes-v2') `x`"] }], 'Kai', { markdown: true });
    expect(md).toBe("- `[ERROR] The above error occurred in the <NoteCard> component:`\n  Right after Kai: 1) `` ran in the page: localStorage.getItem('@morrow/notes-v2') `x` ``");
  });
});


test('short videos hold every state long enough to read, and a blinking cursor is not a change', async () => {
  const { shortenVideos, findFfmpeg } = await import('../src/core/workspace/evidence');
  const ff = await findFfmpeg();
  if (!ff) return;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  const { execFileSync } = await import('node:child_process');
  const src = (c: string, secs: number) => ['-f', 'lavfi', '-i', `color=${c}:s=1280x900:d=${secs}:r=25`];
  // At recording size: 4 s still with a blinking 2x24 caret, 5 s red, a 0.12 s flash of blue (an instant agent action), 4 s green.
  execFileSync(ff, ['-v', 'error', ...src('white', 4), ...src('red', 5), ...src('blue', 0.12), ...src('green', 4),
    '-filter_complex', "[0]drawbox=x=600:y=400:w=2:h=24:color=black:t=fill:enable='lt(mod(t,1),0.5)'[w];[w][1][2][3]concat=n=4",
    '-c:v', 'libvpx', path.join(d, 'video-1.webm')]);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(d, 'video-1.webm'), old, old);
  await shortenVideos(d);
  // Seconds of each colour in the result, sampled 10 times a second from the centre pixel.
  const px = execFileSync(ff, ['-v', 'error', '-i', path.join(d, 'video-1-short.webm'), '-vf', 'fps=10,crop=2:2:60:60,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const secs: Record<string, number> = {};
  for (let i = 0; i + 2 < px.length; i += 3) {
    const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
    const c = r > 200 && g > 200 && b > 200 ? 'white' : r > 150 && g < 100 ? 'red' : b > 150 && r < 100 && g < 100 ? 'blue' : g > 80 && r < 100 ? 'green' : 'other';
    secs[c] = (secs[c] ?? 0) + 0.1;
  }
  expect(secs.white).toBeLessThanOrEqual(2.3); // the blinking cursor didn't keep the still at full length
  expect(secs.blue).toBeGreaterThanOrEqual(0.9); // the instant action is on screen long enough to see
  expect(secs.red).toBeLessThanOrEqual(2.3);
  expect(secs.green).toBeGreaterThanOrEqual(0.9);
}, 60000);

describe('readable videos: review fixes', () => {
  const setup = async () => {
    const { shortenVideos, findFfmpeg } = await import('../src/core/workspace/evidence');
    const ff = await findFfmpeg();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
    const { execFileSync } = await import('node:child_process');
    const make = (args: string[]) => {
      execFileSync(ff!, ['-v', 'error', ...args, '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', path.join(d, 'video-1.webm')]);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(d, 'video-1.webm'), old, old);
    };
    const secs = (f: string) => Number(execFileSync(ff!.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
    // The colour (0-255 grey) of a small area of the short video's last frame.
    const lastGrey = (x: number, y: number) => execFileSync(ff!, ['-v', 'error', '-sseof', '-0.2', '-i', path.join(d, 'video-1-short.webm'), '-frames:v', '1',
      '-vf', `crop=4:4:${x}:${y},scale=1:1,format=gray`, '-f', 'rawvideo', '-'])[0];
    return { shortenVideos, ff, d, make, secs, lastGrey };
  };

  test('a long video with many changes is still shortened', async () => {
    const { shortenVideos, ff, d, make, secs } = await setup();
    if (!ff) return;
    // 3 s of a big panel sliding across (75 changes), 2 s still, four times: about 300 changes.
    make(['-f', 'lavfi', '-i', 'color=white:s=1280x900:d=20:r=25', '-f', 'lavfi', '-i', 'color=black:s=400x400:d=20:r=25',
      '-filter_complex', "[0][1]overlay=x='mod(t*1500,880)':y=200:enable='lt(mod(t,5),3)'"]);
    await shortenVideos(d);
    expect(fs.existsSync(path.join(d, 'video-1-short.webm'))).toBe(true);
    expect(secs(path.join(d, 'video-1-short.webm'))).toBeLessThan(20);
  }, 120000);

  test('a small change (a ticked checkbox) is in the video, and a blinking caret is not a change', async () => {
    const { shortenVideos, ff, d, make, lastGrey } = await setup();
    if (!ff) return;
    // 12 s: a blinking 2x24 caret throughout; only an 8x8 checkbox ticks, at 4 s.
    make(['-f', 'lavfi', '-i', 'color=white:s=1280x900:d=12:r=25', '-vf',
      "drawbox=x=600:y=300:w=2:h=24:color=black:t=fill:enable='lt(mod(t,1),0.5)',drawbox=x=200:y=200:w=8:h=8:color=black:t=fill:enable='gte(t,4)'"]);
    await shortenVideos(d);
    expect(lastGrey(202, 202)).toBeLessThan(100); // the ticked checkbox is on the final screen
  }, 120000);

  test('a screen that changes steadily (a ticking timer) is never made longer', async () => {
    const { shortenVideos, ff, d, make, secs } = await setup();
    if (!ff) return;
    make(['-f', 'lavfi', '-i', 'color=white:s=1280x900:d=12:r=25', '-vf', "drawbox=x=300:y=300:w=200:h=200:color=black:t=fill:enable='lt(mod(t,1),0.5)'"]);
    await shortenVideos(d);
    expect(secs(path.join(d, 'video-1-short.webm'))).toBeLessThanOrEqual(12);
  }, 120000);
});
