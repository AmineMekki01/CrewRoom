import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Accounts, opencodeSignedIn, withTimeout } from '../src/core/accounts/accounts';

export function accountsSetup(o: Partial<ConstructorParameters<typeof Accounts>[1]> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
  const db = openDb(':memory:');
  const accounts = new Accounts(db, { home, ...o });
  return { home, db, accounts };
}

test('the terminal login is account 1 and is created once', () => {
  const { accounts } = accountsSetup();
  const a = accounts.ensureDefault();
  accounts.ensureDefault();
  expect(accounts.list()).toHaveLength(1);
  expect(a).toMatchObject({ id: 1, configDir: null, cap: 90, enabled: true, label: 'Claude 1' });
});

test('added accounts get their own config folder', () => {
  const { accounts, home } = accountsSetup();
  accounts.ensureDefault();
  const b = accounts.add();
  expect(b.label).toBe('Claude 2');
  expect(b.configDir).toBe(path.join(home, 'accounts', String(b.id)));
  expect(fs.existsSync(b.configDir!)).toBe(true);
});

test("caps are clamped to 10-100 and account 1 can't be removed", () => {
  const { accounts } = accountsSetup();
  const a = accounts.ensureDefault();
  expect(accounts.update(a.id, { cap: 5 }).cap).toBe(10);
  expect(accounts.update(a.id, { cap: 250 }).cap).toBe(100);
  expect(accounts.update(a.id, { enabled: false }).enabled).toBe(false);
  expect(() => accounts.remove(a.id)).toThrow("The terminal login can't be removed.");
  const b = accounts.add();
  accounts.remove(b.id);
  expect(accounts.list().map((x) => x.id)).toEqual([a.id]);
});

const u = (fiveHour: number | null, weekly: number | null, resetsAt: number | null = null) => ({ fiveHour, weekly, resetsAt, at: Date.now() });

test('usage comes from the usage call and from stream events', async () => {
  const { accounts } = accountsSetup({ usageOf: async () => u(31, 18) });
  const a = accounts.ensureDefault();
  await accounts.refresh();
  expect(accounts.usage(a.id)).toMatchObject({ fiveHour: 31, weekly: 18 });
  expect(accounts.room(a.id)).toBe(69);
  accounts.observe(a.id, { kind: 'rate_limit', status: 'allowed_warning', limitType: 'seven_day', utilization: 0.5 });
  expect(accounts.usage(a.id)!.weekly).toBe(50);
  accounts.observe(a.id, { kind: 'rate_limit', status: 'allowed', limitType: 'five_hour' });
  expect(accounts.usage(a.id)!.fiveHour).toBe(31);
});

test('a failing usage call keeps the last known usage and never throws', async () => {
  let fail = false;
  const { accounts } = accountsSetup({ usageOf: async () => { if (fail) throw new Error('changed shape'); return u(40, 10); } });
  const a = accounts.ensureDefault();
  await accounts.refresh();
  fail = true;
  await expect(accounts.refresh()).resolves.toBeUndefined();
  expect(accounts.usage(a.id)!.fiveHour).toBe(40);
});

test('a limit error marks the account full until its reset', () => {
  const { accounts } = accountsSetup();
  const a = accounts.ensureDefault();
  expect(accounts.usage(a.id)).toBeNull();
  expect(accounts.overCap(a.id)).toBe(false);
  accounts.observe(a.id, { kind: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 600 });
  expect(accounts.overCap(a.id)).toBe(true);
  const b = accounts.add();
  accounts.limitHit(b.id);
  expect(accounts.usage(b.id)).toMatchObject({ fiveHour: 100, weekly: 100 });
  expect(accounts.usage(b.id)!.resetsAt).toBeGreaterThan(Date.now() + 50 * 60_000);
});

test('over cap when either window reaches the cap', async () => {
  const { accounts } = accountsSetup({ usageOf: async () => u(20, 72) });
  const a = accounts.ensureDefault();
  await accounts.refresh();
  expect(accounts.overCap(a.id)).toBe(false);
  accounts.update(a.id, { cap: 70 });
  expect(accounts.overCap(a.id)).toBe(true);
});

test('a pinned account is used while it has room', async () => {
  const usage = new Map<string | null, ReturnType<typeof u>>();
  const { accounts } = accountsSetup({ usageOf: async (d) => usage.get(d) ?? u(null, null) });
  const a = accounts.ensureDefault();
  const b = accounts.update(accounts.add().id, { email: 'b@example.com' });
  usage.set(null, u(10, 10));
  usage.set(b.configDir, u(60, 10));
  await accounts.refresh();
  expect(accounts.pick()!.id).toBe(a.id);
  expect(accounts.pick(accounts.resolve(String(b.id)))!.id).toBe(b.id);
  expect(accounts.pick(accounts.resolve('Claude 2'))!.id).toBe(b.id);
  accounts.update(b.id, { cap: 50 });
  expect(accounts.pick(b.id)!.id).toBe(a.id);
});

test('I7: a new account shares the terminal login\'s Claude settings', () => {
  const terminalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'term-'));
  fs.writeFileSync(path.join(terminalDir, 'settings.json'), '{"x":1}');
  fs.writeFileSync(path.join(terminalDir, 'CLAUDE.md'), 'Be brief.');
  const { accounts } = accountsSetup({ terminalDir });
  accounts.ensureDefault();
  const b = accounts.add();
  expect(fs.readFileSync(path.join(b.configDir!, 'settings.json'), 'utf8')).toBe('{"x":1}');
  expect(fs.readFileSync(path.join(b.configDir!, 'CLAUDE.md'), 'utf8')).toBe('Be brief.');
  expect(fs.existsSync(path.join(b.configDir!, 'agents'))).toBe(false);
});

test('Codex accounts are separate from Claude accounts', () => {
  const { accounts } = accountsSetup();
  const c1 = accounts.ensureDefault();
  const x1 = accounts.ensureDefault('codex');
  accounts.ensureDefault('codex');
  expect(c1.provider).toBe('claude-code');
  expect(x1).toMatchObject({ provider: 'codex', configDir: null, label: 'Codex 1' });
  expect(accounts.list('codex').map((a) => a.id)).toEqual([x1.id]);
  expect(accounts.list('claude-code').map((a) => a.id)).toEqual([c1.id]);
  expect(accounts.pick('codex')!.id).toBe(x1.id);
  expect(accounts.pick('claude-code')!.id).toBe(c1.id);
  const x2 = accounts.add('codex');
  expect(x2.label).toBe('Codex 2');
});

test('an added Codex account is usable once it has a login', () => {
  const codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-'));
  const { accounts } = accountsSetup({ codexHomeDir });
  accounts.ensureDefault('codex');
  const x2 = accounts.add('codex');
  expect(accounts.usable(x2.id)).toBe(false);
  fs.writeFileSync(path.join(x2.configDir!, 'auth.json'), '{}');
  expect(accounts.usable(x2.id)).toBe(true);
  expect(accounts.dirOf(accounts.list('codex')[0])).toBe(codexHomeDir);
});

test('Codex usage comes from its latest session log', async () => {
  const { codexUsage } = await import('../src/core/accounts/accounts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cxu-'));
  const day = path.join(home, 'sessions', '2026', '11', '23');
  fs.mkdirSync(day, { recursive: true });
  const line = (primary: object, secondary: object | null) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary, secondary } } });
  fs.writeFileSync(path.join(day, 'rollout-old.jsonl'), line({ used_percent: 5, window_minutes: 300, resets_at: 1 }, null) + '\n');
  fs.utimesSync(path.join(day, 'rollout-old.jsonl'), new Date(2000, 1, 1), new Date(2000, 1, 1));
  fs.writeFileSync(path.join(day, 'rollout-new.jsonl'), '{"type":"session_meta"}\n'
    + line({ used_percent: 12.5, window_minutes: 300, resets_at: 1797000000 }, { used_percent: 40, window_minutes: 10080, resets_at: 1797500000 }) + '\n');
  expect(codexUsage(home)).toMatchObject({ fiveHour: 13, weekly: 40, resetsAt: 1797000000 * 1000 });
  fs.writeFileSync(path.join(day, 'rollout-free.jsonl'), line({ used_percent: 0, window_minutes: 43200, resets_at: 1797982193 }, null) + '\n');
  expect(codexUsage(home)).toMatchObject({ fiveHour: null, weekly: 0, resetsAt: 1797982193 * 1000 });
});

test('no Codex logs means unknown usage', async () => {
  const { codexUsage } = await import('../src/core/accounts/accounts');
  expect(codexUsage(fs.mkdtempSync(path.join(os.tmpdir(), 'cxu-')))).toMatchObject({ fiveHour: null, weekly: null, resetsAt: null });
});

test('refreshing a Codex account reads its logs', async () => {
  const codexHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxr-'));
  const day = path.join(codexHomeDir, 'sessions', '2026', '11', '23');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, 'rollout-a.jsonl'), JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 93, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 } } } }) + '\n');
  const { accounts } = accountsSetup({ codexHomeDir, usageOf: async () => { throw new Error('the Claude usage call must not run for Codex'); } });
  const x = accounts.ensureDefault('codex');
  await accounts.refresh(x.id);
  expect(accounts.usage(x.id)!.fiveHour).toBe(93);
  expect(accounts.overCap(x.id)).toBe(true);
});

test("a Codex account's email and plan come from its login file", async () => {
  const { codexInfo } = await import('../src/core/accounts/accounts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxi-'));
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const idToken = `${b64({ alg: 'none' })}.${b64({ email: 'me@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })}.sig`;
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ tokens: { id_token: idToken } }));
  expect(codexInfo(dir)).toEqual({ email: 'me@example.com', plan: 'plus' });
  expect(() => codexInfo(fs.mkdtempSync(path.join(os.tmpdir(), 'cxi-')))).toThrow('Not logged in to Codex yet.');
});

test("when the terminal signs in to another account, the terminal-login account is switched off and says why", async () => {
  let email = 'first@x.com';
  const { accounts } = accountsSetup({ infoOf: async () => ({ email, plan: 'Claude Pro' }) });
  const a = accounts.ensureDefault();
  await accounts.refreshInfo();
  expect(accounts.get(a.id)).toMatchObject({ email: 'first@x.com', enabled: true });
  email = 'second@x.com'; // the user ran /login in their terminal
  await accounts.refreshInfo();
  expect(accounts.get(a.id)).toMatchObject({ email: 'second@x.com', enabled: false });
  expect(accounts.notice(a.id)).toBe('Your terminal switched from first@x.com to second@x.com, and this account follows the terminal: switched off. Add first@x.com as its own account so agents never depend on the terminal.');
  accounts.update(a.id, { enabled: true }); // the user turns it back on: their choice
  await accounts.refreshInfo();
  expect(accounts.get(a.id)!.enabled).toBe(true);
});

test('two accounts on the same login are flagged: they share one limit', async () => {
  const { accounts } = accountsSetup({ infoOf: async () => ({ email: 'same@x.com', plan: 'Claude Pro' }) });
  const a = accounts.ensureDefault();
  const b = accounts.add();
  await accounts.refreshInfo();
  expect(accounts.notice(a.id)).toBe('Same login as Claude 2 (same@x.com): they share one usage limit. Turn one off, or sign it in to another account.');
  expect(accounts.notice(b.id)).toBe('Same login as Claude 1 (same@x.com): they share one usage limit. Turn one off, or sign it in to another account.');
  accounts.update(b.id, { enabled: false });
  expect(accounts.notice(a.id)).toBeNull();
});

test('terminal logins are checked on every usage poll', async () => {
  let calls = 0;
  const { accounts } = accountsSetup({ infoOf: async () => { calls++; return { email: 'a@x.com', plan: '' }; }, usageOf: async () => ({ fiveHour: 1, weekly: 1, resetsAt: null, at: Date.now() }) });
  accounts.ensureDefault();
  const stop = accounts.startPolling(20);
  await new Promise((r) => setTimeout(r, 70));
  stop();
  expect(calls).toBeGreaterThanOrEqual(2);
});

test("the terminal login is replaced by an account of Crewroom's own: same name, its own folder, signed in once", () => {
  const { accounts, home } = accountsSetup();
  const old = accounts.update(accounts.ensureDefault().id, { cap: 70, email: 'me@x.com' });
  accounts.ownLogins('claude-code');
  accounts.ownLogins('claude-code'); // once
  const list = accounts.list('claude-code');
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ label: 'Claude 1', cap: 70, enabled: true, email: null });
  expect(list[0].configDir).toBe(path.join(home, 'accounts', String(list[0].id)));
  expect(accounts.usable(list[0].id)).toBe(false); // until it's signed in
  expect(accounts.get(old.id)).toMatchObject({ retired: true, enabled: false, configDir: null });
  expect(accounts.usable(old.id)).toBe(false);
});

test('a fresh install gets an account of its own to sign in to, never the terminal login', () => {
  const { accounts, home } = accountsSetup();
  accounts.ensureOwn('claude-code');
  accounts.ensureOwn('claude-code');
  expect(accounts.list('claude-code')).toEqual([expect.objectContaining({ label: 'Claude 1', configDir: path.join(home, 'accounts', '1') })]);
});

test('an API-key account needs no sign-in, has no usage limits to poll, and shows only the end of its key', async () => {
  let polled = 0;
  const { accounts } = accountsSetup({ usageOf: async () => { polled++; return { fiveHour: 1, weekly: 1, resetsAt: null, at: Date.now() }; } });
  const a = accounts.addApiKey('claude-code', 'sealed-secret', 'sk-ant-api03-abcdWXYZ');
  expect(a).toMatchObject({ label: 'Claude 1', email: 'API key …WXYZ', plan: 'Pay per use', enabled: true });
  expect(accounts.usable(a.id)).toBe(true);
  expect(accounts.apiKey(a.id)).toBe('sealed-secret');
  await accounts.refresh();
  expect(polled).toBe(0);
});

test("the OpenCode account shows what the agents' own OpenCode is signed in to, however it was signed in, and notices a sign-out", async () => {
  let listed = 'OpenCode Console  Personal                    stored\n';
  const { accounts } = accountsSetup({ opencodeAuth: async () => listed });
  const a = accounts.ensureDefault('opencode');
  await accounts.refreshInfo();
  expect(accounts.get(a.id)!.email).toBe('OpenCode Console · Personal');
  listed = 'No authenticated integrations\n';
  await accounts.refreshInfo(a.id);
  expect(accounts.get(a.id)!.email).toBeNull();
});

test('opencodeSignedIn reads `opencode auth list`: each integration once, with its account', () => {
  expect(opencodeSignedIn('OpenCode Console  Personal                    stored\nOpenCode Console  Personal                    stored\nAnthropic  API key  stored\n'))
    .toBe('OpenCode Console · Personal, Anthropic · API key');
  expect(opencodeSignedIn('No authenticated integrations')).toBeNull();
  expect(opencodeSignedIn('')).toBeNull();
});

test("an API-key account with a daily $ limit stops taking new work once today's spend reaches it", () => {
  const { accounts, db } = accountsSetup();
  const a = accounts.addApiKey('claude-code', 'sealed', 'sk-ant-api03-abcdWXYZ');
  db.prepare("INSERT INTO projects (id, path, name, created_at) VALUES (1, '/p', 'p', 0)").run();
  db.prepare("INSERT INTO sessions (id, project_id, character, provider, status, title, created_at, updated_at, account_id) VALUES (1, 1, 'Nora', 'claude-code', 'idle', 'x', 0, 0, ?)").run(a.id);
  const turn = (ts: number, costUsd: number) => db.prepare("INSERT INTO events (session_id, ts, kind, payload) VALUES (1, ?, 'turn_done', ?)").run(ts, JSON.stringify({ kind: 'turn_done', costUsd, inputTokens: 0, outputTokens: 0 }));
  turn(Date.now() - 2 * 86400_000, 3); // two days ago: not today
  turn(Date.now(), 4.5); // $1.50 more today
  expect(accounts.spentToday(a.id)).toBeCloseTo(1.5);
  expect(accounts.update(a.id, { dailyUsd: 2 }).dailyUsd).toBe(2);
  expect(accounts.usable(a.id)).toBe(true);
  turn(Date.now(), 5); // $2.00 today
  accounts.spendChanged(a.id); // as the session manager does when a turn ends
  expect(accounts.usable(a.id)).toBe(false);
  expect(accounts.update(a.id, { dailyUsd: null }).dailyUsd).toBeNull();
  expect(accounts.usable(a.id)).toBe(true);
});

test("a turn counts for the account that ran it, even after its session moved to another account", () => {
  const { accounts, db } = accountsSetup();
  const key = accounts.addApiKey('claude-code', 'sealed', 'sk-ant-api03-abcdWXYZ');
  db.prepare("INSERT INTO projects (id, path, name, created_at) VALUES (1, '/p', 'p', 0)").run();
  db.prepare("INSERT INTO sessions (id, project_id, character, provider, status, title, created_at, updated_at, account_id) VALUES (1, 1, 'Nora', 'claude-code', 'idle', 'x', 0, 0, ?)").run(key.id);
  const turn = (costUsd: number, accountId: number) => db.prepare("INSERT INTO events (session_id, ts, kind, payload) VALUES (1, ?, 'turn_done', ?)").run(Date.now(), JSON.stringify({ kind: 'turn_done', costUsd, inputTokens: 0, outputTokens: 0, accountId }));
  turn(1, key.id);
  turn(3, 999); // after a move to a subscription account: not the key's spend
  expect(accounts.spentToday(key.id)).toBeCloseTo(1);
});

test('a daily limit of 0 means no new work on the account; an empty box means no limit', () => {
  const { accounts } = accountsSetup();
  const a = accounts.addApiKey('claude-code', 'sealed', 'sk-ant-api03-abcdWXYZ');
  expect(accounts.update(a.id, { dailyUsd: 0 }).dailyUsd).toBe(0);
  expect(accounts.usable(a.id)).toBe(false);
  expect(accounts.update(a.id, { dailyUsd: null }).dailyUsd).toBeNull();
});

test('a call that never answers is given up after its time, and one that answers leaves no timer behind', async () => {
  vi.useFakeTimers();
  try {
    const never = withTimeout(new Promise(() => {}), 10_000, 'login check timed out');
    vi.advanceTimersByTime(10_000);
    await expect(never).rejects.toThrow('login check timed out');
    expect(await withTimeout(Promise.resolve('ok'), 10_000, 'x')).toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
