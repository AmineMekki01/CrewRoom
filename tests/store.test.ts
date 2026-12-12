import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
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
  expect(p.repos[0].defaultBranch).toBeNull();
  expect(s.updateRepo(p.repos[0].id, { defaultBranch: 'main' }).repos[0].defaultBranch).toBe('main');
  expect(s.updateProject(p.id, { maxConcurrent: 2 }).maxConcurrent).toBe(2);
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

test("a project's repo carries githubRepo and startCommand", () => {
  const s = mem();
  const p = s.addProject('/tmp/p');
  expect(p.repos[0]).toMatchObject({ githubRepo: null, startCommand: null });
  expect(s.updateRepo(p.repos[0].id, { githubRepo: 'me/notes', startCommand: 'npx expo start --web --port $PORT' }).repos[0])
    .toMatchObject({ githubRepo: 'me/notes', startCommand: 'npx expo start --web --port $PORT' });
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
  db.prepare('UPDATE projects SET dev_command = ? WHERE id = ?').run('npx expo start --web --port $PORT', p.id); // where it lived then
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

describe('repos', () => {
  test('a new project has one repo holding its folder', () => {
    const s = mem();
    const p = s.addProject('/tmp/x/my-app');
    expect(p.repos).toEqual([{ id: expect.any(Number), projectId: p.id, name: 'my-app', path: '/tmp/x/my-app', kind: 'app',
      defaultBranch: null, githubRepo: null, host: null, startCommand: null, testing: 'web', position: 0, copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false, runsWith: [], appEnv: [] }]);
    expect(s.addProject('/tmp/x/my-app').repos).toEqual(p.repos); // adding it again adds no second repo
    expect(s.listProjects()[0].repos).toEqual(p.repos);
  });

  test("the chief's home has a repo row too, so every project has one", () => {
    const s = mem();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-')) + '/chief';
    expect(s.homeProject(dir).repos).toHaveLength(1);
    expect(s.homeProject(dir).repos).toHaveLength(1);
  });

  test('updateRepo changes one repo and returns its project', () => {
    const s = mem();
    const p = s.addProject('/tmp/p');
    const after = s.updateRepo(p.repos[0].id, { defaultBranch: 'main', githubRepo: 'me/notes', startCommand: 'npm start', testing: 'ios' });
    expect(after.id).toBe(p.id);
    expect(after.repos[0]).toMatchObject({ defaultBranch: 'main', githubRepo: 'me/notes', startCommand: 'npm start', testing: 'ios' });
  });

  test("a new ticket belongs to the project's repo", () => {
    const s = mem();
    const p = s.addProject('/tmp/p');
    const [t] = s.createTickets(p.id, [{ key: 'a', title: 'A', spec: '', acceptance: [], dependsOn: [], assignee: 'Amine' }]);
    expect(t.repoId).toBe(p.repos[0].id);
    expect(s.listTickets(p.id)[0].repoId).toBe(p.repos[0].id);
  });

  test('removing a project removes its repos', () => {
    const s = mem();
    const p = s.addProject('/tmp/p');
    s.createTickets(p.id, [{ key: 'a', title: 'A', spec: '', acceptance: [], dependsOn: [], assignee: 'Amine' }]);
    s.removeProject(p.id);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM repos').get()).toEqual({ n: 0 });
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM ticket_repos').get()).toEqual({ n: 0 });
  });

  /** A database as the version before repos left it, with one project and two tickets. */
  const oldDb = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-')), 'swarm.db');
    const at = migrations.findIndex((m) => m.includes('CREATE TABLE repos'));
    const db = new Database(file);
    for (const m of migrations.slice(0, at)) db.exec(m);
    db.pragma(`user_version = ${at}`);
    db.prepare(`INSERT INTO projects (id, path, name, created_at, default_branch, github_repo, dev_command, testing)
      VALUES (7, '/w/morrow', 'Morrow', 1, 'main', 'me/morrow', 'npx expo start --web --port $PORT', 'ios')`).run();
    db.prepare("INSERT INTO projects (id, path, name, created_at, hidden) VALUES (8, '/home/chief', 'Chief', 1, 1)").run();
    for (const id of [3, 4]) {
      db.prepare(`INSERT INTO tickets (id, project_id, title, spec, acceptance, depends_on, assignee, status, created_at, updated_at)
        VALUES (?, 7, 't', '', '[]', '[]', 'Amine', 'merged', 1, 1)`).run(id);
    }
    db.prepare('UPDATE tickets SET pr = 12 WHERE id = 3').run();
    db.close();
    return file;
  };

  test("updating an older database moves each project's folder, branch, GitHub repo, start command and testing into one repo", () => {
    const s = new Store(openDb(oldDb()));
    const p = s.getProject(7)!;
    expect(p).toMatchObject({ name: 'Morrow', path: '/w/morrow' });
    expect(p.repos).toEqual([{ id: expect.any(Number), projectId: 7, name: 'Morrow', path: '/w/morrow', kind: 'app',
      defaultBranch: 'main', githubRepo: 'me/morrow', host: null, startCommand: 'npx expo start --web --port $PORT', testing: 'ios', position: 0, copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false, runsWith: [], appEnv: [] }]);
    expect(s.getProject(8)!.repos).toHaveLength(1);
    expect(s.listTickets(7).map((t) => t.repoId)).toEqual([p.repos[0].id, p.repos[0].id]);
    // A ticket's PR is now kept with its repo (a ticket can have one per repo).
    expect(s.listTickets(7).map((t) => t.parts)).toEqual([[{ repoId: p.repos[0].id, pr: 12, mergedAt: null, checks: null, comments: null, approval: null }], [{ repoId: p.repos[0].id, pr: null, mergedAt: null, checks: null, comments: null, approval: null }]]);
  });

  test('updating an older database keeps a copy of it as it was', () => {
    const file = oldDb();
    openDb(file).close();
    const copy = new Database(`${file}.before-update`, { readonly: true });
    expect(copy.prepare("SELECT name FROM sqlite_master WHERE name = 'repos'").get()).toBeUndefined();
    expect(copy.prepare('SELECT name FROM projects WHERE id = 7').get()).toEqual({ name: 'Morrow' });
    copy.close();
    openDb(file).close(); // nothing to update: the copy is left alone
    expect(fs.existsSync(`${file}.before-update`)).toBe(true);
  });

  test('a new database gets no copy', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-')), 'swarm.db');
    openDb(file).close();
    expect(fs.existsSync(`${file}.before-update`)).toBe(false);
  });
});

describe('several repos in a project', () => {
  const draft = (key: string, repo?: string) => ({ key, title: key, spec: '', acceptance: [], dependsOn: [], assignee: 'Amine', ...(repo ? { repo } : {}) });
  const two = () => {
    const s = mem();
    const p = s.addProject('/w/acme', [{ path: '/w/acme/api', name: 'api', kind: 'service' }, { path: '/w/acme/web', name: 'web', kind: 'app' }]);
    return { s, p };
  };

  test('a project made from a parent folder holds the repos picked, in order', () => {
    const { p } = two();
    expect(p).toMatchObject({ path: '/w/acme', name: 'acme' });
    expect(p.repos.map((r) => [r.name, r.path, r.kind, r.position])).toEqual([['api', '/w/acme/api', 'service', 0], ['web', '/w/acme/web', 'app', 1]]);
  });

  test('a repo is added later, renamed and given a kind; names stay unique in the project', () => {
    const { s, p } = two();
    const after = s.addRepo(p.id, { path: '/elsewhere/deploy', name: 'deploy', kind: 'config' });
    expect(after.repos.map((r) => r.name)).toEqual(['api', 'web', 'deploy']);
    expect(() => s.addRepo(p.id, { path: '/x/web', name: 'web', kind: 'app' })).toThrow(/already has a repo named web/);
    expect(() => s.addRepo(p.id, { path: '/w/acme/api', name: 'api2', kind: 'app' })).toThrow(/already in this project/);
    expect(s.updateRepo(after.repos[2].id, { name: 'argo', kind: 'config' }).repos[2]).toMatchObject({ name: 'argo', kind: 'config' });
    expect(() => s.updateRepo(after.repos[2].id, { name: 'api' })).toThrow(/already has a repo named api/);
    expect(() => s.updateRepo(after.repos[2].id, { name: 'my repo' })).toThrow(/letters, digits/);
  });

  test("a ticket goes to the repo its draft names; with one repo the name isn't needed", () => {
    const { s, p } = two();
    const [a, b] = s.createTickets(p.id, [draft('a', 'web'), draft('b', 'API')]);
    expect([a.repoId, b.repoId]).toEqual([p.repos[1].id, p.repos[0].id]);
    expect(() => s.createTickets(p.id, [draft('c')])).toThrow(/ticket "c": name its repo \(repo\): api or web/);
    expect(() => s.createTickets(p.id, [draft('d', 'mobile')])).toThrow(/ticket "d": no repo "mobile" in this project: api or web/);
    expect(s.listTickets(p.id)).toHaveLength(2); // a refused plan adds nothing
    const one = s.addProject('/w/solo');
    expect(s.createTickets(one.id, [draft('x')])[0].repoId).toBe(one.repos[0].id);
  });

  test("a planned ticket's repo can be changed", () => {
    const { s, p } = two();
    const [a] = s.createTickets(p.id, [draft('a', 'web')]);
    expect(s.setTicketRepos(a.id, [p.repos[0].id]).repoId).toBe(p.repos[0].id);
    expect(() => s.setTicketRepos(a.id, [999])).toThrow(/not in this project/);
  });

  test('a repo with tickets stays; one without can be removed, but never the last', () => {
    const { s, p } = two();
    s.createTickets(p.id, [draft('a', 'web')]);
    expect(() => s.removeRepo(p.repos[1].id)).toThrow(/has tickets/);
    expect(s.removeRepo(p.repos[0].id).repos.map((r) => r.name)).toEqual(['web']);
    const solo = s.addProject('/w/solo');
    expect(() => s.removeRepo(solo.repos[0].id)).toThrow(/only repo/);
  });
});
