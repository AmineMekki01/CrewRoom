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

export const u = (fiveHour: number | null, weekly: number | null = 0, resetsAt: number | null = null): Usage => ({ fiveHour, weekly, resetsAt, at: Date.now() });

export function switchSetup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const chars = path.join(home, 'chars');
  fs.mkdirSync(chars);
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\nmodel: sonnet\n---\nBe Amine.');
  const store = new Store(openDb(':memory:'));
  const project = store.addProject(home);
  const usage = new Map<string | null, Usage>();
  const accounts = new Accounts(store.db, { home, usageOf: async (dir) => usage.get(dir) ?? u(null, null) });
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
