import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { SessionManager } from '../src/core/agents/sessionManager';
import { Accounts } from '../src/core/accounts/accounts';
import type { ClaudeSessionOpts } from '../src/core/agents/claudeSession';
import type { Usage } from '../src/shared/types';
import { transcriptPath } from '../src/core/agents/sessionMove';

export const u = (fiveHour: number | null, weekly: number | null = 0, resetsAt: number | null = null): Usage => ({ fiveHour, weekly, resetsAt, at: Date.now() });

export function switchSetup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const chars = path.join(home, 'chars');
  fs.mkdirSync(chars);
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\nmodel: sonnet\n---\nBe Amine.');
  const store = new Store(openDb(':memory:'));
  const project = store.addProject(home);
  const usage = new Map<string | null, Usage>();
  const accounts = new Accounts(store.db, { home, terminalDir: path.join(home, 'terminal-login'), usageOf: async (dir) => usage.get(dir) ?? u(null, null) });
  const a1 = accounts.ensureDefault();
  const a2 = accounts.update(accounts.add().id, { email: 'second@example.com' });
  const opened: { opts: ClaudeSessionOpts; send: any; interrupt: any; close: any }[] = [];
  const mgr = new SessionManager(store, {
    charactersDir: chars, accounts,
    createSession: (opts) => {
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
      opened.push(f);
      return f as any;
    },
  });
  const setUsage = async (id: number, x: Usage) => { usage.set(accounts.get(id)!.configDir, x); await accounts.refresh(id); };
  return { home, store, project, accounts, a1, a2, mgr, opened, setUsage };
}

test('a new session starts on the account with the most room and sticks to it', async () => {
  const { mgr, project, opened, a2, store, setUsage, a1 } = switchSetup();
  await setUsage(a1.id, u(60, 10));
  await setUsage(a2.id, u(20, 5));
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  expect(opened[0].opts.configDir).toBe(a2.configDir);
  expect(store.getSession(s.id)!.accountId).toBe(a2.id);
  await setUsage(a2.id, u(50, 5));
  mgr.close(s.id);
  mgr.send(s.id, 'again');
  expect(opened[1].opts.configDir).toBe(a2.configDir);
});

test('the terminal login runs without a config dir', async () => {
  const { mgr, project, opened, a2, setUsage, a1 } = switchSetup();
  await setUsage(a2.id, u(90, 5));
  await setUsage(a1.id, u(10, 5));
  mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  expect(opened[0].opts.configDir).toBeUndefined();
});

test('with every account full nothing starts, and it starts when one has room again', async () => {
  const { mgr, project, opened, a1, a2, store, setUsage } = switchSetup();
  const resets = Date.now() + 3_600_000;
  await setUsage(a1.id, u(95, 10, resets));
  await setUsage(a2.id, u(99, 10, resets + 1000));
  const full: unknown[] = [];
  mgr.on('accounts-full', (x) => full.push(x));
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  expect(opened).toHaveLength(0);
  expect(store.getSession(s.id)!.status).toBe('waiting');
  expect(full).toEqual([{ sessionId: s.id, projectId: project.id, resetsAt: resets, tool: 'claude-code' }]);
  await setUsage(a1.id, u(5, 10));
  expect(opened).toHaveLength(1);
  expect(opened[0].send).toHaveBeenCalledWith('hi');
  expect(store.getSession(s.id)!.status).toBe('running');
});

const turnDone = (extra: object = {}) => ({ kind: 'turn_done' as const, isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1, ...extra });

async function running(c: ReturnType<typeof switchSetup>, transcript = true) {
  await c.setUsage(c.a1.id, u(50));
  await c.setUsage(c.a2.id, u(10));
  const s = c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'hi', cwd: c.home });
  const f = c.opened[0];
  f.opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  f.opts.onEvent({ kind: 'assistant_text', text: 'The secret word is pelican.' });
  if (transcript) {
    const file = transcriptPath(c.a2.configDir!, c.home, 'n1');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"assistant"}\n');
  }
  return { s, f };
}

test('a session over its cap moves at the next turn and keeps its conversation', async () => {
  const c = switchSetup();
  const { s, f } = await running(c);
  await c.setUsage(c.a2.id, u(95));
  f.opts.onEvent(turnDone());
  expect(f.close).toHaveBeenCalled();
  c.mgr.send(s.id, 'next');
  const g = c.opened[1];
  expect(g.opts.configDir).toBeUndefined(); // the terminal login
  expect(g.opts.resumeId).toBe('n1');
  expect(fs.existsSync(transcriptPath(c.accounts.dirOf(c.a1), c.home, 'n1'))).toBe(true);
  expect(g.send).toHaveBeenCalledWith('next');
  expect(c.store.getSession(s.id)!.accountId).toBe(c.a1.id);
  expect(c.store.listEvents(s.id).map((e) => e.event)).toContainEqual({ kind: 'note', text: 'Moved to Claude 1 (Claude 2 was at its cap).' });
});

test('a limit error moves it now and resends the last message', async () => {
  const c = switchSetup();
  const { f } = await running(c);
  f.opts.onEvent(turnDone({ isError: true, errorText: 'Claude AI usage limit reached|1795389600' }));
  expect(c.opened).toHaveLength(2);
  expect(c.opened[1].opts.configDir).toBeUndefined(); // the terminal login
  expect(c.opened[1].send).toHaveBeenCalledWith('hi');
  expect(c.accounts.overCap(c.a2.id)).toBe(true);
});

test('with no other account it pauses instead of looping', async () => {
  const c = switchSetup();
  const { s, f } = await running(c);
  c.accounts.update(c.a1.id, { enabled: false });
  f.opts.onEvent(turnDone({ isError: true, errorText: 'rate limit reached' }));
  f.opts.onEvent(turnDone({ isError: true, errorText: 'rate limit reached' }));
  expect(c.opened).toHaveLength(1);
  expect(c.store.getSession(s.id)!.status).toBe('waiting');
});

test('a missing transcript starts fresh on the new account with a handoff', async () => {
  const c = switchSetup();
  const { s, f } = await running(c, false);
  await c.setUsage(c.a2.id, u(95));
  f.opts.onEvent(turnDone());
  c.mgr.send(s.id, 'next');
  const g = c.opened[1];
  expect(g.opts.resumeId).toBeUndefined();
  const sent = g.send.mock.calls[0][0] as string;
  expect(sent).toMatch(/^You are continuing this work on a different tool|^You are continuing this work/);
  expect(sent).toContain('The secret word is pelican.');
  expect(sent.endsWith('next')).toBe(true);
});

test('a cap lowered while a session sits idle moves it before its next turn starts', async () => {
  const c = switchSetup();
  const { s, f } = await running(c);
  f.opts.onEvent(turnDone());
  expect(f.close).not.toHaveBeenCalled();
  c.accounts.update(c.a2.id, { cap: 10 });
  c.mgr.send(s.id, 'next');
  expect(f.close).toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalledWith('next');
  expect(c.opened[1].opts.resumeId).toBe('n1');
  expect(c.opened[1].send).toHaveBeenCalledWith('next');
});

// --- review fixes ---

test('C1: a full account counts as free again once its reset time passes, and waiting work starts', async () => {
  vi.useFakeTimers();
  try {
    const c = switchSetup();
    c.accounts.limitHit(c.a1.id, Date.now() + 1000);
    c.accounts.limitHit(c.a2.id, Date.now() + 1000);
    const s = c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'hi' });
    expect(c.opened).toHaveLength(0);
    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(c.accounts.pick()).not.toBeNull();
    expect(c.opened).toHaveLength(1);
    expect(c.store.getSession(s.id)!.status).toBe('running');
  } finally {
    vi.useRealTimers();
  }
});

test('I1: a session from before accounts existed keeps its conversation when it opens on another account', async () => {
  const c = switchSetup();
  await c.setUsage(c.a1.id, u(60));
  await c.setUsage(c.a2.id, u(5));
  const s = c.store.createSession({ projectId: c.project.id, character: 'Amine', title: 'old', cwd: c.home });
  c.store.updateSession(s.id, { nativeId: 'old-native' });
  const old = transcriptPath(c.accounts.dirOf(c.a1), c.home, 'old-native');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'x');
  c.mgr.send(s.id, 'continue');
  expect(c.opened[0].opts.configDir).toBe(c.a2.configDir);
  expect(c.opened[0].opts.resumeId).toBe('old-native');
  expect(fs.existsSync(transcriptPath(c.a2.configDir!, c.home, 'old-native'))).toBe(true);
});

test('I2: closing, stopping or taking over a waiting session drops its queued messages', async () => {
  const c = switchSetup();
  await c.setUsage(c.a1.id, u(99));
  await c.setUsage(c.a2.id, u(99));
  const a = c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'a' });
  const b = c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'b' });
  c.mgr.close(a.id);
  await c.mgr.stop(b.id);
  await c.setUsage(c.a1.id, u(5));
  expect(c.opened).toHaveLength(0);
});

test('I2: a session taken over while waiting is not reopened behind the user', async () => {
  const c = switchSetup();
  const { s, f } = await running(c);
  await c.setUsage(c.a1.id, u(99));
  await c.setUsage(c.a2.id, u(99));
  f.opts.onEvent(turnDone());
  c.mgr.send(s.id, 'more');
  c.mgr.takeOver(s.id);
  await c.setUsage(c.a1.id, u(5));
  expect(c.opened).toHaveLength(1);
});

test('I3: changing an account in Settings notifies listeners and wakes waiting work', async () => {
  const c = switchSetup();
  const seen: number[] = [];
  c.accounts.onChange(() => seen.push(1));
  await c.setUsage(c.a1.id, u(95));
  await c.setUsage(c.a2.id, u(95));
  c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'hi' });
  seen.length = 0;
  c.accounts.update(c.a2.id, { cap: 100 });
  expect(seen.length).toBeGreaterThan(0);
  expect(c.opened).toHaveLength(1);
});

test('I4: an account that is not logged in yet is never picked', async () => {
  const c = switchSetup();
  await c.setUsage(c.a1.id, u(30));
  await c.setUsage(c.a2.id, u(50));
  const a3 = c.accounts.add();
  expect(c.accounts.pick()!.id).not.toBe(a3.id);
  c.accounts.update(a3.id, { email: 'third@example.com' });
  expect(c.accounts.pick()!.id).toBe(a3.id);
});

test('I5: work waiting for an account when the app quit is sent once an account has room', async () => {
  const c = switchSetup();
  await c.setUsage(c.a1.id, u(99));
  await c.setUsage(c.a2.id, u(99));
  const s = c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'first prompt' });
  c.mgr.deliver(s.id, 'Lea', 'also this', { wake: true });
  c.store.markRunningAsIdle();
  const opened: any[] = [];
  const mgr2 = new SessionManager(c.store, { charactersDir: path.join(c.home, 'chars'), accounts: c.accounts,
    createSession: (opts) => { const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() }; opened.push(f); return f as any; } });
  mgr2.resumeWaiting();
  expect(opened).toHaveLength(0);
  await c.setUsage(c.a1.id, u(5));
  expect(opened).toHaveLength(1);
  expect(opened[0].send.mock.calls.map((x: any[]) => x[0])).toEqual(['first prompt', 'Message from Lea: also this']);
});

test("a session that ran on the retired terminal login keeps its conversation on the account that replaced it", async () => {
  const c = switchSetup();
  const s = c.store.createSession({ projectId: c.project.id, character: 'Amine', title: 'old', cwd: c.home });
  c.store.updateSession(s.id, { nativeId: 'term-native', accountId: c.a1.id });
  const old = transcriptPath(c.accounts.dirOf(c.a1), c.home, 'term-native');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'x');
  c.accounts.ownLogins('claude-code');
  const own = c.accounts.list('claude-code').find((a) => a.label === 'Claude 1')!;
  c.accounts.update(own.id, { email: 'me@example.com' }); // signed in
  await c.setUsage(own.id, u(5));
  await c.setUsage(c.a2.id, u(80));
  c.mgr.send(s.id, 'continue');
  expect(c.opened[0].opts.configDir).toBe(own.configDir);
  expect(c.opened[0].opts.resumeId).toBe('term-native');
  expect(fs.existsSync(transcriptPath(own.configDir!, c.home, 'term-native'))).toBe(true);
});

test('a session on an API-key account runs with that key', async () => {
  const c = switchSetup();
  const key = c.accounts.addApiKey('claude-code', 'sealed', 'sk-ant-api03-xxxx1234');
  (c.mgr as any).opts.apiKeyOf = (id: number) => (id === key.id ? 'sk-ant-api03-real' : undefined);
  c.accounts.update(c.a1.id, { enabled: false });
  c.accounts.update(c.a2.id, { enabled: false });
  c.mgr.start({ projectId: c.project.id, character: 'Amine', prompt: 'hi' });
  expect(c.opened[0].opts.configDir).toBe(key.configDir);
  expect(c.opened[0].opts.env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-real' });
});

test('an error that only mentions 429 (a line number, an id) is a plain error, not a usage limit', async () => {
  const c = switchSetup();
  const { s, f } = await running(c);
  f.opts.onEvent(turnDone({ isError: true, errorText: 'TypeError at server.js:429: cannot read x' }));
  expect(c.opened).toHaveLength(1);
  expect(c.accounts.overCap(c.a2.id)).toBe(false);
  expect(c.store.getSession(s.id)!.status).toBe('error');
});

test('a real 429 from the API is a usage limit', async () => {
  const c = switchSetup();
  const { f } = await running(c);
  f.opts.onEvent(turnDone({ isError: true, errorText: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }));
  expect(c.opened).toHaveLength(2);
  expect(c.opened[1].send).toHaveBeenCalledWith('hi');
});

test('a turn that fails right after the account reported its limit is moved and retried, whatever its error says', async () => {
  const c = switchSetup();
  const { f } = await running(c);
  f.opts.onEvent({ kind: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 600 });
  f.opts.onEvent(turnDone({ isError: true, errorText: 'Request failed' }));
  expect(c.opened).toHaveLength(2);
  expect(c.opened[1].send).toHaveBeenCalledWith('hi');
});

test('moved without its transcript after a limit, the brief does not repeat the message it then sends', async () => {
  const c = switchSetup();
  const { s, f } = await running(c, false);
  f.opts.onEvent(turnDone());
  c.mgr.send(s.id, 'next');
  f.opts.onEvent(turnDone({ isError: true, errorText: 'usage limit reached' })); // failed before any answer
  const sent = c.opened[1].send.mock.calls[0][0] as string;
  expect(sent).toContain('The secret word is pelican.');
  expect(sent.endsWith('\n\nnext')).toBe(true);
  expect(sent).not.toContain('- Asked: next');
});
