import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrations, openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';

const mem = () => new Store(openDb(':memory:'));

test('addProject twice returns same id', () => {
  const s = mem();
  const a = s.addProject('/tmp/x/my-app');
  const b = s.addProject('/tmp/x/my-app');
  expect(b.id).toBe(a.id);
  expect(a.name).toBe('my-app');
  expect(s.listProjects()).toHaveLength(1);
});

test('createSession starts idle; updateSession sets nativeId+status', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const ses = s.createSession({ projectId: p.id, character: 'Amine', title: 'hi' });
  expect(ses.status).toBe('idle');
  expect(ses.provider).toBe('claude-code');
  const u = s.updateSession(ses.id, { nativeId: 'abc', status: 'running' });
  expect(u.nativeId).toBe('abc');
  expect(u.status).toBe('running');
});

test('appendEvent round-trips the event JSON and orders by id', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const ses = s.createSession({ projectId: p.id, character: 'Amine', title: 't' });
  s.appendEvent(ses.id, { kind: 'assistant_text', text: 'a' });
  s.appendEvent(ses.id, { kind: 'assistant_text', text: 'b' });
  const texts = s.listEvents(ses.id).map((e) => (e.event as { text: string }).text);
  expect(texts).toEqual(['a', 'b']);
});

test('listSessions orders by most recently updated', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const a = s.createSession({ projectId: p.id, character: 'Amine', title: 'a' });
  s.createSession({ projectId: p.id, character: 'Amine', title: 'b' });
  s.appendEvent(a.id, { kind: 'assistant_text', text: 'bump' });
  expect(s.listSessions(p.id).map((x) => x.title)).toEqual(['a', 'b']);
});

test('markRunningAsIdle flips only running sessions', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const a = s.createSession({ projectId: p.id, character: 'A', title: 'a' });
  const b = s.createSession({ projectId: p.id, character: 'A', title: 'b' });
  s.updateSession(a.id, { status: 'running' });
  s.updateSession(b.id, { status: 'error' });
  expect(s.markRunningAsIdle()).toBe(1);
  expect(s.getSession(a.id)!.status).toBe('idle');
  expect(s.getSession(b.id)!.status).toBe('error');
});

test('reopening a file db keeps data and user_version', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-')), 'swarm.db');
  const db1 = openDb(file);
  new Store(db1).addProject('/tmp/keep');
  db1.close();
  const db2 = openDb(file);
  expect(db2.pragma('user_version', { simple: true })).toBe(migrations.length);
  expect(new Store(db2).listProjects()[0].path).toBe('/tmp/keep');
});

test('removeProject deletes its sessions and events, leaves other projects', () => {
  const s = mem();
  const a = s.addProject('/tmp/a');
  const b = s.addProject('/tmp/b');
  const sa = s.createSession({ projectId: a.id, character: 'A', title: 'x' });
  s.appendEvent(sa.id, { kind: 'user_text', text: 'hi' });
  const sb = s.createSession({ projectId: b.id, character: 'A', title: 'y' });
  s.removeProject(a.id);
  expect(s.listProjects().map((p) => p.path)).toEqual(['/tmp/b']);
  expect(s.getSession(sa.id)).toBeUndefined();
  expect(s.listEvents(sa.id)).toEqual([]);
  expect(s.getSession(sb.id)).toBeDefined();
});

const draft = (key: string, dependsOn: string[] = []) => ({
  key, title: `T ${key}`, spec: 'do it', acceptance: ['works'], dependsOn, assignee: 'Amine',
});

test('createTickets resolves dependency keys to ids', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const [a, b] = s.createTickets(p.id, [draft('a'), draft('b', ['a'])]);
  expect(b.dependsOn).toEqual([a.id]);
  expect([a.status, b.status]).toEqual(['planned', 'planned']);
  expect(a.acceptance).toEqual(['works']);
});

test('createTickets rejects an unknown dependency key', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  expect(() => s.createTickets(p.id, [draft('a'), draft('b', ['zz'])])).toThrow(/unknown dependency "zz"/);
  expect(s.listTickets(p.id)).toEqual([]);
});

test('deleting a ticket removes it from dependents', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const [a, b] = s.createTickets(p.id, [draft('a'), draft('b', ['a'])]);
  s.deleteTicket(a.id);
  expect(s.getTicket(b.id)!.dependsOn).toEqual([]);
  expect(s.getTicket(a.id)).toBeUndefined();
});

test('project defaults', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  expect(p.maxConcurrent).toBe(3);
  expect(p.defaultBranch).toBeNull();
  expect(s.updateProject(p.id, { defaultBranch: 'main', maxConcurrent: 2 })).toMatchObject({ defaultBranch: 'main', maxConcurrent: 2 });
});

test('removeProject deletes its tickets', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  s.createTickets(p.id, [draft('a')]);
  s.removeProject(p.id);
  expect(s.listTickets(p.id)).toEqual([]);
});

test('sessions carry role, ticket and cwd', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const [t] = s.createTickets(p.id, [draft('a')]);
  const plain = s.createSession({ projectId: p.id, character: 'Amine', title: 'x' });
  expect(plain).toMatchObject({ role: 'dev', ticketId: null, cwd: null });
  const dev = s.createSession({ projectId: p.id, character: 'Amine', title: 'y', role: 'dev', ticketId: t.id, cwd: '/w/1' });
  expect(s.sessionForTicket(t.id)!.id).toBe(dev.id);
  expect(dev.cwd).toBe('/w/1');
});

test('tickets carry issue, PR and verdicts', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  const [t] = s.createTickets(p.id, [draft('a')]);
  expect(t).toMatchObject({ issue: null, pr: null, reviewer: null, qa: null, failures: 0, verdicts: [] });
  const v = { by: 'Lea', step: 'review' as const, ok: true, notes: 'fine', at: 1 };
  expect(s.updateTicket(t.id, { issue: 12, pr: 14, reviewer: 'Lea', qa: 'Kai', failures: 1, verdicts: [v] }))
    .toMatchObject({ issue: 12, pr: 14, reviewer: 'Lea', qa: 'Kai', failures: 1, verdicts: [v] });
});

test('projects carry githubRepo and devCommand', () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  expect(p).toMatchObject({ githubRepo: null, devCommand: null });
  expect(s.updateProject(p.id, { githubRepo: 'me/notes', devCommand: 'npx expo start --web --port $PORT' }))
    .toMatchObject({ githubRepo: 'me/notes', devCommand: 'npx expo start --web --port $PORT' });
});

test('sessions keep one native id per tool', () => {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/x');
  const s = store.createSession({ projectId: p.id, character: 'Amine', title: 't', provider: 'codex' });
  expect(s.provider).toBe('codex');
  store.updateSession(s.id, { nativeId: 'thread-1' });
  expect(store.getSession(s.id)!.nativeIds).toEqual({ codex: 'thread-1' });
  store.updateSession(s.id, { provider: 'claude-code', nativeId: 'claude-1' });
  expect(store.getSession(s.id)!.nativeIds).toEqual({ codex: 'thread-1', 'claude-code': 'claude-1' });
  store.updateSession(s.id, { provider: 'codex', nativeId: store.getSession(s.id)!.nativeIds.codex ?? null });
  expect(store.getSession(s.id)!.nativeId).toBe('thread-1');
});

test("projects' App commands move into their playbook's Start command", () => {
  const db = openDb(':memory:');
  const store = new Store(db);
  const p = store.addProject('/tmp/mig');
  store.updateProject(p.id, { devCommand: 'npx expo start --web --port $PORT' });
  db.exec(migrations[18]); // the migration that moves App commands into the playbook
  const again = db;
  expect(again.prepare("SELECT text, author FROM playbook_revisions WHERE project_id = ? AND section = 'start'").get(p.id))
    .toEqual({ text: 'npx expo start --web --port $PORT', author: 'Crewroom' });
});

test('homeProject is created once, hidden from listProjects, readable by id', () => {
  const s = mem();
  s.addProject('/tmp/p');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-')) + '/chief';
  const h = s.homeProject(dir);
  expect(s.homeProject(dir).id).toBe(h.id);
  expect(fs.existsSync(dir)).toBe(true);
  expect(s.listProjects().map((p) => p.path)).toEqual(['/tmp/p']);
  expect(s.getProject(h.id)?.path).toBe(dir);
});
