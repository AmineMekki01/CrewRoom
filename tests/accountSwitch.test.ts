import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDb } from '../src/core/db';
import { Store } from '../src/core/store';
import { SessionManager } from '../src/core/sessionManager';
import { Accounts } from '../src/core/accounts';
import type { ClaudeSessionOpts } from '../src/core/claudeSession';
import type { Usage } from '../src/shared/types';
import { transcriptPath } from '../src/core/sessionMove';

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
  const a2 = accounts.add();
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
  expect(full).toEqual([{ sessionId: s.id, projectId: project.id, resetsAt: resets }]);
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
  expect(sent).toMatch(/^You are continuing work another session started/);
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
