import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/core/db';
import { Store } from '../src/core/store';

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
  expect(db2.pragma('user_version', { simple: true })).toBe(1);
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
