import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { SessionManager } from '../src/core/agents/sessionManager';
import type { ClaudeSessionOpts } from '../src/core/agents/claudeSession';

function setup() {
  const chars = fs.mkdtempSync(path.join(os.tmpdir(), 'chars-'));
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\nmodel: sonnet\n---\nBe Amine.');
  fs.writeFileSync(path.join(chars, 'Lina.md'), '---\nname: Lina\ntool: opencode\n---\nBe Lina.');
  const store = new Store(openDb(':memory:'));
  const project = store.addProject('/tmp/proj');
  const opened: { opts: ClaudeSessionOpts; send: any; interrupt: any; close: any }[] = [];
  const mgr = new SessionManager(store, {
    charactersDir: chars,
    createSession: (opts) => {
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
      opened.push(f);
      return f as any;
    },
  });
  return { store, project, mgr, opened };
}

test('start stores session, user_text event, status running', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'Add dark mode\nplease' });
  expect(s.title).toBe('Add dark mode');
  expect(store.getSession(s.id)!.status).toBe('running');
  expect(store.listEvents(s.id).map((e) => e.event)).toEqual([{ kind: 'user_text', text: 'Add dark mode\nplease' }]);
  expect(opened[0].opts).toMatchObject({ cwd: '/tmp/proj', model: 'sonnet', systemPromptAppend: 'Be Amine.', resumeId: undefined });
  expect(opened[0].send).toHaveBeenCalledWith('Add dark mode\nplease');
});

test('session_started stores nativeId; turn_done sets idle', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'claude-sonnet' });
  opened[0].opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 0, outputTokens: 0 });
  expect(store.getSession(s.id)).toMatchObject({ nativeId: 'n1', model: 'claude-sonnet', status: 'idle' });
});

test('send to a closed session reopens with resumeId = nativeId', () => {
  const { project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  opened[0].opts.onEnd();
  mgr.send(s.id, 'continue');
  expect(opened).toHaveLength(2);
  expect(opened[1].opts.resumeId).toBe('n1');
  expect(opened[1].send).toHaveBeenCalledWith('continue');
});

test('send to a live session reuses it', () => {
  const { project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  mgr.send(s.id, 'more');
  expect(opened).toHaveLength(1);
  expect(opened[0].send).toHaveBeenLastCalledWith('more');
});

test('recoverOnStartup leaves no running sessions', () => {
  const { store, project, mgr } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  mgr.recoverOnStartup();
  expect(store.getSession(s.id)!.status).toBe('idle');
});

test('onEnd with error sets status error and keeps error event', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'error', text: 'Not logged in' });
  opened[0].opts.onEnd('Not logged in');
  expect(store.getSession(s.id)!.status).toBe('error');
  expect(store.listEvents(s.id).at(-1)!.event).toEqual({ kind: 'error', text: 'Not logged in' });
});

test('permission ask emits request; resolve records decision', async () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const asked: any[] = [];
  mgr.on('permission', (r) => asked.push(r));
  const p = opened[0].opts.onPermission('Bash', { command: 'curl x' }, new AbortController().signal);
  expect(asked[0]).toMatchObject({ sessionId: s.id, toolName: 'Bash', input: { command: 'curl x' } });
  mgr.resolvePermission(asked[0].requestId, 'allow');
  expect(await p).toBe('allow');
  const perms = store.listEvents(s.id).filter((e) => e.event.kind === 'permission').map((e) => (e.event as any).decision);
  expect(perms).toEqual([undefined, 'allow']);
});

test('stop resolves pending permission as deny and emits permissionResolved', async () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const resolved: string[] = [];
  mgr.on('permissionResolved', (id) => resolved.push(id));
  let rid = '';
  mgr.on('permission', (r) => (rid = r.requestId));
  const p = opened[0].opts.onPermission('Bash', {}, new AbortController().signal);
  await mgr.stop(s.id);
  expect(await p).toBe('deny');
  expect(resolved).toEqual([rid]);
  expect(opened[0].interrupt).toHaveBeenCalled();
  expect(store.getSession(s.id)!.status).toBe('idle');
});

test('aborted permission signal resolves deny', async () => {
  const { project, mgr, opened } = setup();
  mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const ac = new AbortController();
  const p = opened[0].opts.onPermission('Bash', {}, ac.signal);
  ac.abort();
  expect(await p).toBe('deny');
});

test('a character that does not exist cannot start', () => {
  const { project, mgr } = setup();
  expect(() => mgr.start({ projectId: project.id, character: 'Nobody', prompt: 'x' })).toThrow('character not runnable: Nobody');
});

test('pendingPermissions lists only unresolved requests', () => {
  const { project, mgr, opened } = setup();
  mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  void opened[0].opts.onPermission('Bash', {}, new AbortController().signal);
  void opened[0].opts.onPermission('Write', {}, new AbortController().signal);
  const [first] = mgr.pendingPermissions();
  mgr.resolvePermission(first.requestId, 'deny');
  expect(mgr.pendingPermissions().map((p) => p.toolName)).toEqual(['Write']);
});

test('a turn ended by stop() is idle, not error; the next real error still counts', async () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  await mgr.stop(s.id);
  opened[0].opts.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'interrupted' });
  expect(store.getSession(s.id)!.status).toBe('idle');
  expect(store.listEvents(s.id).at(-1)!.event).toMatchObject({ kind: 'turn_done', isError: false, stopped: true });
  mgr.send(s.id, 'again');
  opened[0].opts.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'real' });
  expect(store.getSession(s.id)!.status).toBe('error');
});

test('send to a session whose character is gone records an error instead of throwing', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEnd();
  fs.rmSync(path.join((mgr as any).opts.charactersDir, 'Amine.md'));
  expect(() => mgr.send(s.id, 'continue')).not.toThrow();
  const last = store.listEvents(s.id).slice(-2).map((e) => e.event);
  expect(last[0]).toEqual({ kind: 'user_text', text: 'continue' });
  expect(last[1]).toMatchObject({ kind: 'error' });
  expect((last[1] as any).text).toContain('Amine');
  expect(store.getSession(s.id)!.status).toBe('error');
});

test('already-aborted permission signal resolves deny immediately', async () => {
  const { project, mgr, opened } = setup();
  mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const ac = new AbortController();
  ac.abort();
  expect(await opened[0].opts.onPermission('Bash', {}, ac.signal)).toBe('deny');
  expect(mgr.pendingPermissions()).toEqual([]);
});

test('removeProject closes its live sessions and denies their pending requests', async () => {
  const { store, project, mgr, opened } = setup();
  mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const p = opened[0].opts.onPermission('Bash', {}, new AbortController().signal);
  mgr.removeProject(project.id);
  expect(await p).toBe('deny');
  expect(opened[0].close).toHaveBeenCalled();
  expect(store.listProjects()).toEqual([]);
});

test('start passes role, ticket and cwd to the session setup', () => {
  const { store, project, opened } = setup();
  const seen: any[] = [];
  const mgr2 = new SessionManager(store, {
    charactersDir: (setup as any).lastChars ?? fs.mkdtempSync(path.join(os.tmpdir(), 'c-')),
    createSession: (opts) => { const f = { opts, send: vi.fn(), interrupt: vi.fn(), close: vi.fn() }; opened.push(f); return f as any; },
    sessionSetup: (s) => { seen.push(s); return { cwd: s.cwd!, systemPromptAppend: 'dev prompt', env: { PORT: '4100' } }; },
    loadCharacter: () => ({ name: 'Amine', tool: 'claude-code', roles: ['dev'], personality: 'x', file: '', unsupported: false, model: 'sonnet' }),
  });
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-')); // a real folder: a missing one is refused (spec §25)
  const s = mgr2.start({ projectId: project.id, character: 'Amine', prompt: 'Start ticket #1', role: 'dev', ticketId: 1, cwd: wt, title: '#1 Search' });
  expect(s).toMatchObject({ role: 'dev', ticketId: 1, cwd: wt, title: '#1 Search' });
  expect(seen[0].id).toBe(s.id);
  expect(opened.at(-1)!.opts).toMatchObject({ cwd: wt, systemPromptAppend: 'dev prompt', env: { PORT: '4100' }, model: 'sonnet' });
});

test('deliver to an idle session with wake opens and sends it', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  opened[0].opts.onEnd();
  mgr.deliver(s.id, 'Nora', 'what shape for /users?', { wake: true });
  expect(opened).toHaveLength(2);
  expect(opened[1].send).toHaveBeenCalledWith('Message from Nora: what shape for /users?');
  expect(store.listEvents(s.id).at(-1)!.event).toEqual({ kind: 'message_in', from: 'Nora', text: 'what shape for /users?' });
  expect(store.getSession(s.id)!.status).toBe('running');
});

test('deliver without wake to an idle session only records', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEnd();
  mgr.deliver(s.id, 'Nora', 'fyi', { wake: false });
  expect(opened).toHaveLength(1);
  expect(store.listEvents(s.id).at(-1)!.event.kind).toBe('message_in');
});

test('deliver to a live session sends it even without wake', () => {
  const { project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  mgr.deliver(s.id, 'Nora', 'fyi', { wake: false });
  expect(opened[0].send).toHaveBeenLastCalledWith('Message from Nora: fyi');
});

test('a pending permission sets status waiting, and resolving it sets running', async () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const asked = opened[0].opts.onPermission('Bash', { command: 'ls' }, new AbortController().signal);
  expect(store.getSession(s.id)!.status).toBe('waiting');
  mgr.resolvePermission(mgr.pendingPermissions()[0].requestId, 'allow');
  expect(await asked).toBe('allow');
  expect(store.getSession(s.id)!.status).toBe('running');
});

test('take over stops the agent and returns its native session', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  const asked = opened[0].opts.onPermission('Bash', { command: 'ls' }, new AbortController().signal);
  expect(mgr.takeOver(s.id)).toEqual({ cwd: '/tmp/proj', nativeId: 'n1' });
  expect(opened[0].close).toHaveBeenCalled();
  expect(store.getSession(s.id)!.status).toBe('stopped');
  expect(store.listEvents(s.id).at(-1)!.event).toEqual({ kind: 'note', text: 'You took over in the terminal.' });
  return expect(asked).resolves.toBe('deny');
});

test('take over refuses a session that never started', () => {
  const { project, mgr } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  expect(() => mgr.takeOver(s.id)).toThrow(/hasn't started yet/);
});

test('hand back makes the session idle and the next message resumes it', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  mgr.takeOver(s.id);
  mgr.handBack(s.id);
  expect(store.getSession(s.id)!.status).toBe('idle');
  expect(store.listEvents(s.id).at(-1)!.event.kind).toBe('note');
  mgr.send(s.id, 'carry on');
  expect(opened.at(-1)!.opts.resumeId).toBe('n1');
});

test('while taken over, messages are kept but never wake the agent; hand back lets them through again', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  mgr.takeOver(s.id);
  const before = opened.length;
  mgr.deliver(s.id, 'Lea', 'Review: changes needed', { wake: true });
  expect(opened.length).toBe(before);
  expect(store.listEvents(s.id).at(-1)!.event).toMatchObject({ kind: 'message_in', from: 'Lea' });
  expect(() => mgr.send(s.id, 'hello')).toThrow(/took over/);
  mgr.handBack(s.id);
  mgr.deliver(s.id, 'Lea', 'again', { wake: true });
  expect(opened.length).toBe(before + 1);
});

test('a session left taken over by a restart comes back idle', () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  mgr.takeOver(s.id);
  mgr.recoverOnStartup();
  expect(store.getSession(s.id)!.status).toBe('idle');
});

test('closing then waking a session keeps the new live session (the old one ends later)', async () => {
  const chars = fs.mkdtempSync(path.join(os.tmpdir(), 'chars-'));
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\n---\nBe Amine.');
  const store = new Store(openDb(':memory:'));
  const project = store.addProject('/tmp/proj');
  const opened: any[] = [];
  const mgr = new SessionManager(store, {
    charactersDir: chars,
    createSession: (opts) => {
      // Like the real session: close() aborts, and onEnd arrives on a later tick.
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn(() => setTimeout(() => opts.onEnd(), 5)) };
      opened.push(f);
      return f as any;
    },
  });
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  opened[0].opts.onEvent({ kind: 'session_started', nativeId: 'n1', model: 'm' });
  mgr.close(s.id);
  mgr.deliver(s.id, 'Lea', 'changes needed', { wake: true });
  await new Promise((r) => setTimeout(r, 20));
  expect(mgr.isLive(s.id)).toBe(true);
  expect(store.getSession(s.id)!.status).toBe('running');
  mgr.deliver(s.id, 'Lea', 'one more thing', { wake: true });
  expect(opened).toHaveLength(2);
});

test('closing a session mid-turn (a verdict just saved) lets the turn end on its own: no interrupt, recorded as done', async () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'review' });
  mgr.close(s.id, { afterTurn: true }); // the tool call that saved the verdict is still open
  await new Promise((r) => setTimeout(r, 20));
  expect(opened[0].interrupt).not.toHaveBeenCalled();
  expect(opened[0].close).not.toHaveBeenCalled();
  opened[0].opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0.1, inputTokens: 1, outputTokens: 1 });
  await new Promise((r) => setTimeout(r, 0));
  expect(opened[0].close).toHaveBeenCalled();
  expect(store.listEvents(s.id).at(-1)!.event).toMatchObject({ kind: 'turn_done', isError: false });
  expect(store.listEvents(s.id).at(-1)!.event).not.toHaveProperty('stopped');
});

test("a turn that doesn't end soon after close is stopped, and says Crewroom stopped it, not the user", async () => {
  const { store, project, mgr, opened } = setup();
  mgr.closeGraceMs = 30;
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'review' });
  mgr.close(s.id, { afterTurn: true });
  await new Promise((r) => setTimeout(r, 60));
  expect(opened[0].interrupt).toHaveBeenCalled();
  opened[0].opts.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'interrupted' });
  await new Promise((r) => setTimeout(r, 0));
  expect(opened[0].close).toHaveBeenCalled();
  expect(store.listEvents(s.id).at(-1)!.event).toMatchObject({ kind: 'turn_done', isError: false, stopped: true, stoppedBy: 'crewroom' });
});

test('a message to a session still ending its turn after close stops that turn now, as before', async () => {
  const { project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'build' });
  mgr.close(s.id, { afterTurn: true });
  mgr.send(s.id, 'Review asked for changes');
  await new Promise((r) => setTimeout(r, 10));
  expect(opened[0].interrupt).toHaveBeenCalled();
});

test("an agent that ends while it waits for a permission drops the request: nothing is left to answer, and no decision is recorded", () => {
  const { store, project, mgr, opened } = setup();
  const s = mgr.start({ projectId: project.id, character: 'Amine', prompt: 'hi' });
  const resolved: string[] = [];
  mgr.on('permissionResolved', (id: string) => resolved.push(id));
  void opened[0].opts.onPermission('WebFetch', { url: 'https://github.com' }, new AbortController().signal);
  const [req] = mgr.pendingPermissions();
  opened[0].opts.onEnd();
  expect(mgr.pendingPermissions()).toEqual([]);
  expect(resolved).toEqual([req.requestId]);
  expect(store.listEvents(s.id).filter((e) => e.event.kind === 'permission' && 'decision' in e.event)).toEqual([]);
});
