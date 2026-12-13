import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppRunner, detectDevCommand, runSandboxed } from '../src/core/workspace/apps';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
const port = () => 20000 + Math.floor(Math.random() * 20000);

test('starts a server and reports its URL', async () => {
  const apps = new AppRunner();
  const p = port();
  const { url } = await apps.start('t1', {
    cwd: tmp(), port: p, timeoutMs: 15000,
    command: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)"`,
  });
  expect(url).toBe(`http://localhost:${p}`);
  expect(await (await fetch(url)).text()).toBe('ok');
  expect(apps.running('t1')).toBe(true);
  apps.stop('t1');
  expect(apps.running('t1')).toBe(false);
});

test('$PORT in the command is replaced', async () => {
  const apps = new AppRunner();
  const p = port();
  await apps.start('t2', { cwd: tmp(), port: p, timeoutMs: 15000, command: `node -e "require('http').createServer((q,s)=>s.end('x')).listen(Number(process.argv[1]))" $PORT` });
  expect(await (await fetch(`http://localhost:${p}`)).text()).toBe('x');
  apps.stopAll();
});

test('start fails fast when the process exits', async () => {
  const apps = new AppRunner();
  const t0 = Date.now();
  await expect(apps.start('t3', { cwd: tmp(), port: port(), command: 'echo boom; exit 3' })).rejects.toThrow(/didn't start[\s\S]*boom/);
  expect(Date.now() - t0).toBeLessThan(2000);
});

test('start times out when the port never opens', async () => {
  const apps = new AppRunner();
  await expect(apps.start('t4', { cwd: tmp(), port: port(), command: 'sleep 30', timeoutMs: 1500 })).rejects.toThrow(/didn't start/);
  expect(apps.running('t4')).toBe(false);
});

test('logs keep the output', async () => {
  const apps = new AppRunner();
  await apps.start('t5', { cwd: tmp(), port: port(), command: 'echo hello-log; exit 1' }).catch(() => undefined);
  expect(apps.logs('t5')).toContain('hello-log');
});

test('detectDevCommand: expo, dev script, nothing', () => {
  const write = (pkg: object) => { const d = tmp(); fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg)); return d; };
  expect(detectDevCommand(write({ dependencies: { expo: '51' } }))).toBe('npx expo start --web --port $PORT');
  expect(detectDevCommand(write({ scripts: { dev: 'vite' } }))).toBe('npm run dev -- --port $PORT');
  expect(detectDevCommand(write({ scripts: { start: 'node s.js' } }))).toBe('PORT=$PORT npm start');
  expect(detectDevCommand(write({}))).toBeNull();
  expect(detectDevCommand(tmp())).toBeNull();
});

test('a server listening only on IPv6 (::1) counts as started', async () => {
  const apps = new AppRunner();
  const p = port();
  const { url } = await apps.start('v6', { cwd: tmp(), port: p, timeoutMs: 15000,
    command: `node -e "require('http').createServer((q,s)=>s.end('v6')).listen(process.env.PORT, '::1')"` });
  expect(url).toBe(`http://localhost:${p}`);
  apps.stopAll();
});

test('a port another program already uses is refused, not reported as started', async () => {
  const net = await import('node:net');
  const p = port();
  const other = net.createServer().listen(p, '127.0.0.1');
  await new Promise((r) => other.once('listening', r));
  const apps = new AppRunner();
  await expect(apps.start('busy', { cwd: tmp(), port: p, timeoutMs: 5000, command: 'sleep 30' })).rejects.toThrow(/port \d+ is already in use/);
  other.close();
});

test('restarting waits for the old app to stop before reporting the new one', async () => {
  const apps = new AppRunner();
  const p = port();
  const cmd = (tag: string) => `node -e "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),800));require('http').createServer((q,s)=>s.end('${tag}')).listen(process.env.PORT)"`;
  await apps.start('r', { cwd: tmp(), port: p, timeoutMs: 15000, command: cmd('one') });
  const { url } = await apps.start('r', { cwd: tmp(), port: p, timeoutMs: 15000, command: cmd('two') });
  expect(await (await fetch(url)).text()).toBe('two');
  apps.stopAll();
});

describe('apps run in a sandbox', () => {
  const probe = path.join(os.homedir(), 'crewroom-sbx-test');
  afterEach(() => fs.rmSync(probe, { force: true }));

  test('a write outside the allowed folders fails inside the sandbox', async () => {
    const apps = new AppRunner();
    const p = port();
    const wt = tmp();
    await apps.start('sbx', { cwd: wt, port: p, timeoutMs: 15000, sandbox: { writable: [wt] },
      command: `touch "$HOME/crewroom-sbx-test"; echo inside > inside.txt; node -e "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)"` });
    try {
      expect(fs.existsSync(probe)).toBe(false);
      expect(fs.readFileSync(path.join(wt, 'inside.txt'), 'utf8').trim()).toBe('inside');
    } finally { apps.stopAll(); }
  });

  test('the app still serves from its worktree inside the sandbox', async () => {
    const apps = new AppRunner();
    const p = port();
    const wt = tmp();
    const { url } = await apps.start('sbx2', { cwd: wt, port: p, timeoutMs: 15000, sandbox: { writable: [wt] },
      command: `node -e "require('http').createServer((q,s)=>s.end(process.cwd())).listen(process.env.PORT)"` });
    try { expect(fs.realpathSync(await (await fetch(url)).text())).toBe(fs.realpathSync(wt)); } finally { apps.stopAll(); }
  });

  test('appSandboxProfile lists the writable folders and denies other writes', async () => {
    const { appSandboxProfile } = await import('../src/core/workspace/apps');
    const prof = appSandboxProfile(['/w/1', '/h/tmp/1']);
    expect(prof).toMatch(/\(deny file-write\*\)/);
    expect(prof).toContain('(subpath "/w/1")');
    expect(prof).toContain('(subpath "/h/tmp/1")');
    expect(prof).toContain(`(subpath "${path.join(os.homedir(), '.expo')}")`);
  });
});

test('the app sandbox keeps the shared npm cache read-only', async () => {
  const { appSandboxProfile } = await import('../src/core/workspace/apps');
  // Only the line that allows writes: ~/.npmrc is named further down, among what the app can't read.
  const writes = appSandboxProfile(['/w/1']).split('\n').find((l) => l.startsWith('(allow file-write*'))!;
  expect(writes).toContain('"/w/1"');
  expect(writes).not.toContain(path.join(os.homedir(), '.npm'));
});

test('an app left running when Crewroom died (crash, hot reload) is stopped at the next start; a program that took its place is not', async () => {
  const state = path.join(tmp(), 'apps.json');
  const p = port();
  const before = new AppRunner(state);
  await before.start('t6', { cwd: tmp(), port: p, timeoutMs: 15000, command: `node -e "require('http').createServer((q,s)=>s.end('old')).listen(process.env.PORT)"` });
  expect(await (await fetch(`http://localhost:${p}`)).text()).toBe('old');
  // Crewroom dies here: nothing stops the app. The next one cleans up.
  new AppRunner(state);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await fetch(`http://localhost:${p}`).then(() => true, () => false))) await new Promise((r) => setTimeout(r, 100));
  expect(await fetch(`http://localhost:${p}`).then(() => true, () => false)).toBe(false);
  expect(JSON.parse(fs.readFileSync(state, 'utf8'))).toEqual([]);

  // Its number reused by something else, in another folder: left alone.
  const other = spawn('sleep', ['30'], { cwd: tmp(), detached: true });
  fs.writeFileSync(state, JSON.stringify([{ pid: other.pid, cwd: tmp() }]));
  new AppRunner(state);
  await new Promise((r) => setTimeout(r, 300));
  expect(other.exitCode).toBeNull();
  process.kill(-other.pid!, 'SIGKILL');
}, 20000);

test("an app that can't even be launched fails at once, not after two minutes", async () => {
  const apps = new AppRunner();
  const t0 = Date.now();
  await expect(apps.start('t7', { cwd: path.join(tmp(), 'missing'), port: port(), command: 'node x.js', timeoutMs: 60000 })).rejects.toThrow(/didn't start/);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test('a test run still going when Crewroom quits is stopped with the apps', async () => {
  const apps = new AppRunner();
  const dir = tmp();
  const run = runSandboxed({ cwd: dir, command: 'sleep 30', writable: [dir], timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  apps.stopAll();
  const r = await run;
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(r.code).not.toBe(0);
});
