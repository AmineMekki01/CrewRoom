import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { EgressProxy, allowedHost } from '../src/core/safety/egress';
import { opencodeSandboxProfile } from '../src/core/workspace/apps';

test('only allowlisted hosts are allowed; GitHub never', () => {
  expect(allowedHost('opencode.ai')).toBe(true);
  expect(allowedHost('api.opencode.ai')).toBe(true);
  expect(allowedHost('api.anthropic.com')).toBe(true);
  expect(allowedHost('registry.npmjs.org')).toBe(true);
  expect(allowedHost('github.com')).toBe(false);
  expect(allowedHost('api.github.com')).toBe(false);
  expect(allowedHost('evil-opencode.ai')).toBe(false);
  expect(allowedHost('opencode.ai.evil.com')).toBe(false);
});

test('the proxy tunnels allowed hosts and refuses the rest', async () => {
  const target = net.createServer((s) => s.end('hello')).listen(0, '127.0.0.1');
  await new Promise((r) => target.once('listening', r));
  const port = (target.address() as net.AddressInfo).port;
  const proxy = new EgressProxy((h) => h === '127.0.0.1');
  const url = await proxy.start();
  const connect = (host: string) => new Promise<string>((resolve) => {
    const s = net.connect(Number(new URL(url).port), '127.0.0.1', () => s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    let got = ''; s.on('data', (d) => { got += d; }); s.on('close', () => resolve(got)); s.on('error', () => resolve(got));
    setTimeout(() => s.destroy(), 1500);
  });
  expect(await connect('127.0.0.1')).toMatch(/^HTTP\/1\.1 200[\s\S]*hello$/);
  expect(await connect('github.com')).toMatch(/^HTTP\/1\.1 403/);
  expect(proxy.denied).toEqual(['github.com']);
  await proxy.stop();
  target.close();
});

test('under the OpenCode profile a process reaches only localhost, and writes only its folders and its own OpenCode home', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
  const node = (profile: string, code: string) => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', code], { cwd: dir, timeout: 15000 }).toString().trim();
  const net = `require('net').connect(443, '1.1.1.1').on('connect', () => { console.log('out'); process.exit(0) }).on('error', () => { console.log('blocked'); process.exit(0) })`;
  const write = (f: string) => `try { require('fs').writeFileSync(${JSON.stringify(f)}, 'x'); console.log('wrote') } catch { console.log('blocked') }`;
  const profile = opencodeSandboxProfile([], home); // a read-only role
  expect(node(profile, net)).toBe('blocked');
  expect(node(profile, write(path.join(dir, 'a.txt')))).toBe('blocked');
  expect(node(profile, write('/private/tmp/crewroom-oc-profile-test'))).toBe('blocked');
  expect(node(profile, write(path.join(home, 'ok.txt')))).toBe('wrote');
  expect(node(opencodeSandboxProfile([dir], home), write(path.join(dir, 'a.txt')))).toBe('wrote');
});

test("the OpenCode profile keeps agents away from the user's OpenCode, ssh keys, local sockets and other tools' tokens", () => {
  const p = opencodeSandboxProfile([], '/x/agent-home');
  const h = os.homedir();
  for (const d of ['.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cache/opencode', '.ssh', '.claude/ide', '.config/gh', '.config/glab-cli', 'Library/Application Support/glab-cli']) {
    expect(p).toContain(`(subpath "${path.join(h, d)}")`);
  }
  expect(p).toMatch(/\(deny file-read\*/);
  expect(p).not.toContain('unix-socket');
  expect(p).not.toContain('/private/tmp');
});
