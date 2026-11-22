import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppRunner, detectDevCommand } from '../src/core/apps';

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
