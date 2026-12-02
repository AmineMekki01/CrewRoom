import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { SessionManager } from '../src/core/agents/sessionManager';
import { Accounts } from '../src/core/accounts/accounts';
import { handoffBrief } from '../src/core/agents/handoff';
import { transcriptPath } from '../src/core/agents/sessionMove';
import type { ClaudeSessionOpts } from '../src/core/agents/claudeSession';
import type { CodexSessionOpts } from '../src/core/agents/codexSession';
import type { StoredEvent, Usage } from '../src/shared/types';

const u = (fiveHour: number | null, weekly: number | null = 0): Usage => ({ fiveHour, weekly, resetsAt: null, at: Date.now() });
const ev = (id: number, event: StoredEvent['event']): StoredEvent => ({ id, sessionId: 1, ts: 0, event });

test('the brief has the ticket, commits, open findings and recent messages, and stays short', () => {
  const events = [
    ev(1, { kind: 'user_text', text: 'Start ticket #3' }),
    ...Array.from({ length: 30 }, (_, i) => ev(i + 2, { kind: 'assistant_text', text: `step ${i} ${'x'.repeat(900)}` })),
    ev(40, { kind: 'message_in', from: 'Lea', text: 'Use C.muted for the version line.' }),
  ];
  const b = handoffBrief({
    ticket: { id: 3, title: 'Version line', spec: 'Show the version in Settings', acceptance: ['shows 1.0.0'] } as any,
    events, worktree: { commits: 'a1b2 Add version line', changed: 'App.js | 4 ++--' }, findings: ['blocking App.js:12 — read the version from app.json'], fromTool: 'Claude Code',
  });
  expect(b).toMatch(/^You are continuing this work on a different tool/);
  expect(b).toContain('#3 Version line');
  expect(b).toContain('- [ ] shows 1.0.0');
  expect(b).toContain('a1b2 Add version line');
  expect(b).toContain('App.js | 4 ++--');
  expect(b).toContain('read the version from app.json');
  expect(b).toContain('Lea wrote: Use C.muted for the version line.');
  expect(b).toContain('Use recall or get_history for anything else from before.');
  expect(b.length).toBeLessThanOrEqual(6000);
});

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
  const chars = path.join(home, 'chars');
  fs.mkdirSync(chars);
  fs.writeFileSync(path.join(chars, 'Bea.md'), '---\nname: Bea\nmodel: sonnet\nbackup: codex\n---\nBea.');
  fs.writeFileSync(path.join(chars, 'Cal.md'), '---\nname: Cal\nbackup: codex\nreturn_to_main: asap\n---\nCal.');
  fs.writeFileSync(path.join(chars, 'Dee.md'), '---\nname: Dee\n---\nDee.');
  const store = new Store(openDb(':memory:'));
  const project = store.addProject(home);
  const usage = new Map<string | null, Usage>();
  const accounts = new Accounts(store.db, { home, terminalDir: path.join(home, 'claude-term'), codexHomeDir: path.join(home, 'codex-term'),
    usageOf: async (dir) => usage.get(dir) ?? u(null, null) });
  const claude = accounts.ensureDefault();
  const codex = accounts.ensureDefault('codex');
  const claudeOpened: { opts: ClaudeSessionOpts; send: any; close: any; interrupt: any }[] = [];
  const codexOpened: { opts: CodexSessionOpts; send: any; close: any; interrupt: any }[] = [];
  const fake = <T,>(list: { opts: T; send: any; close: any; interrupt: any }[]) => (opts: T) => {
    const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
    list.push(f);
    return f as any;
  };
  const mgr = new SessionManager(store, { charactersDir: chars, accounts, createSession: fake(claudeOpened), createCodexSession: fake(codexOpened) });
  const full = (id: number) => accounts.limitHit(id, Date.now() + 3_600_000);
  const free = async (id: number) => { usage.set(accounts.get(id)!.configDir, u(5)); (accounts as any).usages.delete(id); await accounts.refresh(id); };
  return { home, store, project, accounts, claude, codex, mgr, claudeOpened, codexOpened, full, free };
}
const done = (f: { opts: { onEvent: (e: any) => void } }, extra = {}) => f.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1, ...extra });

test('with every Claude account full a Codex-backup character continues on Codex with a handoff brief', () => {
  const c = setup();
  const s = c.mgr.start({ projectId: c.project.id, character: 'Bea', prompt: 'Remember: pelican.', cwd: c.home });
  const f = c.claudeOpened[0];
  f.opts.onEvent({ kind: 'session_started', nativeId: 'claude-1', model: 'sonnet' });
  f.opts.onEvent({ kind: 'assistant_text', text: 'Noted, pelican.' });
  c.full(c.claude.id);
  done(f);
  c.mgr.send(s.id, 'What was the word?');
  const x = c.codexOpened[0];
  expect(x).toBeDefined();
  expect(x.opts.resumeId).toBeUndefined();
  expect(x.opts.model).toBe('gpt-reserve');
  const sent = x.send.mock.calls[0][0] as string;
  expect(sent).toMatch(/^You are continuing this work on a different tool/);
  expect(sent).toContain('Noted, pelican.');
  expect(sent).not.toContain('Asked: What was the word?');
  expect(sent.endsWith('What was the word?')).toBe(true);
  const after = c.store.getSession(s.id)!;
  expect(after.provider).toBe('codex');
  expect(after.nativeIds['claude-code']).toBe('claude-1');
  expect(c.store.listEvents(s.id).map((e) => e.event)).toContainEqual({ kind: 'note', text: 'Continuing on Codex (every Claude Code account is full).' });
});

test('without a backup it waits', () => {
  const c = setup();
  c.full(c.claude.id);
  const s = c.mgr.start({ projectId: c.project.id, character: 'Dee', prompt: 'hi' });
  expect(c.codexOpened).toHaveLength(0);
  expect(c.store.getSession(s.id)!.status).toBe('waiting');
});

test('backup full too: it waits, no ping-pong', () => {
  const c = setup();
  c.full(c.claude.id);
  c.full(c.codex.id);
  const s = c.mgr.start({ projectId: c.project.id, character: 'Bea', prompt: 'hi' });
  expect(c.claudeOpened).toHaveLength(0);
  expect(c.codexOpened).toHaveLength(0);
  expect(c.store.getSession(s.id)!.status).toBe('waiting');
});

test('asap: it returns to its original Claude conversation with a brief of the Codex part', async () => {
  const c = setup();
  const s = c.mgr.start({ projectId: c.project.id, character: 'Cal', prompt: 'Start.', cwd: c.home });
  c.claudeOpened[0].opts.onEvent({ kind: 'session_started', nativeId: 'claude-1', model: 'm' });
  const file = transcriptPath(path.join(c.home, 'claude-term'), c.home, 'claude-1'); // where Claude keeps the conversation
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  c.full(c.claude.id);
  done(c.claudeOpened[0]);
  c.mgr.send(s.id, 'Go on.');
  const x = c.codexOpened[0];
  x.opts.onEvent({ kind: 'session_started', nativeId: 'thread-1', model: 'gpt-reserve' });
  x.opts.onEvent({ kind: 'assistant_text', text: 'Added the version line on Codex.' });
  await c.free(c.claude.id);
  done(x);
  expect(x.close).toHaveBeenCalled();
  c.mgr.send(s.id, 'Next step.');
  const back = c.claudeOpened[1];
  expect(back.opts.resumeId).toBe('claude-1');
  const sent = back.send.mock.calls[0][0] as string;
  expect(sent).toMatch(/^While you were on Codex/);
  expect(sent).toContain('Added the version line on Codex.');
  expect(sent).toContain('- Asked: Go on.'); // the message that was answered on Codex
  expect(sent).not.toContain('- Asked: Next step.'); // the current message comes once, after the brief
  expect(sent.endsWith('Next step.')).toBe(true);
  expect(c.store.getSession(s.id)!.nativeIds).toEqual({ 'claude-code': 'claude-1', codex: 'thread-1' });
});

test('ticket-end: it stays until the session ends', async () => {
  const c = setup();
  const s = c.mgr.start({ projectId: c.project.id, character: 'Bea', prompt: 'Start.' });
  c.claudeOpened[0].opts.onEvent({ kind: 'session_started', nativeId: 'claude-1', model: 'm' });
  c.full(c.claude.id);
  done(c.claudeOpened[0]);
  c.mgr.send(s.id, 'Go on.');
  await c.free(c.claude.id);
  done(c.codexOpened[0]);
  c.mgr.send(s.id, 'Next.');
  expect(c.claudeOpened).toHaveLength(1);
  expect(c.codexOpened[0].send).toHaveBeenCalledTimes(2);
  const s2 = c.mgr.start({ projectId: c.project.id, character: 'Bea', prompt: 'New ticket.' });
  expect(c.store.getSession(s2.id)!.provider).toBe('claude-code');
});

test('I3: messages queued behind a running turn move with the session', () => {
  const c = setup();
  const s = c.mgr.start({ projectId: c.project.id, character: 'Bea', prompt: 'A' });
  const f = c.claudeOpened[0] as any;
  f.pending = () => ['B'];
  f.current = () => 'A';
  c.mgr.deliver(s.id, 'Lea', 'B', { wake: true });
  c.full(c.claude.id);
  f.opts.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'usage limit reached' });
  const x = c.codexOpened[0];
  const sent = x.send.mock.calls.map((a: any[]) => a[0] as string);
  expect(sent[0].endsWith('A')).toBe(true);
  expect(sent[1]).toBe('B');
});

test('I5: a message arriving during a turn waits for the turn to end before the session moves', async () => {
  const c = setup();
  const s = c.mgr.start({ projectId: c.project.id, character: 'Cal', prompt: 'Start.' });
  c.claudeOpened[0].opts.onEvent({ kind: 'session_started', nativeId: 'claude-1', model: 'm' });
  c.full(c.claude.id);
  done(c.claudeOpened[0]);
  c.mgr.send(s.id, 'Long task.');
  const x = c.codexOpened[0];
  await c.free(c.claude.id);
  c.mgr.deliver(s.id, 'Lea', 'FYI', { wake: true });
  expect(x.close).not.toHaveBeenCalled();
  expect(x.send).toHaveBeenLastCalledWith('Message from Lea: FYI');
});
