import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { SessionManager } from '../src/core/agents/sessionManager';
import { Team } from '../src/core/crew/team';
import type { ClaudeSessionOpts } from '../src/core/agents/claudeSession';
import type { TicketDraft } from '../src/shared/types';
import { crew, fakeGitHub } from './harness';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

function charsDir() {
  const d = tmp('chars-');
  fs.writeFileSync(path.join(d, 'Lea.md'), '---\nname: Lea\nroles: [lead]\n---\nLea plans.');
  fs.writeFileSync(path.join(d, 'Amine.md'), '---\nname: Amine\nroles: [dev]\n---\nAmine builds.');
  fs.writeFileSync(path.join(d, 'Nora.md'), '---\nname: Nora\nroles: [dev]\n---\nNora builds.');
  return d;
}

function build(dbFile: string, home: string, chars: string) {
  const store = new Store(openDb(dbFile));
  const opened: { opts: ClaudeSessionOpts; send: any; close: any }[] = [];
  let team!: Team;
  const mgr = new SessionManager(store, {
    charactersDir: chars,
    createSession: (opts) => {
      const f = { opts, send: vi.fn(), interrupt: vi.fn(async () => {}), close: vi.fn() };
      opened.push(f);
      return f as any;
    },
    sessionSetup: (s) => team.sessionSetup(s),
  });
  team = new Team(store, mgr, { portBase: 24100, home, charactersDir: chars, github: fakeGitHub().gh });
  return { store, mgr, team, opened };
}

async function setup() {
  const proj = tmp('proj-');
  fs.writeFileSync(path.join(proj, 'App.js'), 'app');
  git(proj, ['init', '-q', '-b', 'main']);
  const home = tmp('home-');
  const chars = charsDir();
  const dbFile = path.join(home, 'swarm.db');
  const t = build(dbFile, home, chars);
  git(proj, ['config', 'user.email', 't@t']);
  git(proj, ['config', 'user.name', 't']);
  const project = t.store.addProject(proj);
  await t.team.setupProject(project.id);
  return { ...t, proj, home, chars, dbFile, projectId: project.id };
}

const d = (key: string, assignee = 'Amine', dependsOn: string[] = []): TicketDraft => ({
  key, title: `Ticket ${key}`, spec: 'spec', acceptance: ['works'], dependsOn, assignee,
});

function devSessions(opened: { opts: ClaudeSessionOpts }[]) {
  return opened.filter((o) => o.opts.sandbox);
}

function commitIn(wt: string, file: string) {
  fs.writeFileSync(path.join(wt, file), file);
  git(wt, ['add', file]);
  git(wt, ['commit', '-q', '-m', file]);
}

test('setupProject makes the first commit and records the default branch', async () => {
  const { store, projectId } = await setup();
  expect(store.getProject(projectId)!.repos[0].defaultBranch).toBe('main');
});

test('nothing runs before approval', async () => {
  const { team, opened, store, projectId } = await setup();
  const lead = team.startPlan(projectId, 'Lea', 'Add search and word count');
  expect(lead.role).toBe('lead');
  expect(opened[0].opts).toMatchObject({ permissionMode: 'default' });
  expect(opened[0].opts.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']));
  expect(opened[0].opts.systemPromptAppend).toContain('Amine, Nora');
  team.proposePlan(projectId, lead.id, [d('a'), d('b'), d('c')]);
  await team.tick(projectId);
  expect(store.listTickets(projectId).map((t) => t.status)).toEqual(['planned', 'planned', 'planned']);
  expect(opened).toHaveLength(1);
});

test('approve dispatches up to the limit', async () => {
  const { team, opened, store, home, projectId } = await setup();
  team.setMaxConcurrent(projectId, 2);
  team.proposePlan(projectId, 0, [d('a'), d('b', 'Nora'), d('c')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  const devs = devSessions(opened);
  expect(devs).toHaveLength(2);
  expect(devs.every((o) => o.opts.cwd.startsWith(path.join(home, 'worktrees')))).toBe(true);
  expect(devs.map((o) => o.opts.env!.PORT)).toEqual(['24100', '24120']);
  expect(devs[0].opts.env!.CREWROOM_AGENT_BRANCH).toMatch(/^swarm\/\d+-ticket-a$/);
  expect(devs[0].opts.env!.TMPDIR).toBe(path.join(home, 'tmp', String(projectId), devs[0].opts.cwd.split('/').at(-1)!));
  expect(fs.existsSync(devs[0].opts.env!.TMPDIR)).toBe(true);
  expect(devs[0].opts.additionalDirectories).toEqual([devs[0].opts.env!.TMPDIR, path.join(home, 'evidence', String(projectId), devs[0].opts.cwd.split('/').at(-1)!)]);
  const allow = devs[0].opts.sandbox!.filesystem!.allowWrite!;
  const common = fs.realpathSync(path.join(store.getProject(projectId)!.path, '.git'));
  expect(allow).toContain(`${common}/objects`);
  expect(allow.some((p) => p.startsWith(`${common}/worktrees/`))).toBe(true);
  expect(allow).not.toContain(common);
  expect(devs[0].opts.sandbox!.filesystem!.denyWrite).toContain(`${common}/refs/heads/main`);
  expect(store.listTickets(projectId).map((t) => t.status)).toEqual(['in_progress', 'in_progress', 'approved']);
});

test('a ticket started on the old port spacing keeps every port it can use', async () => {
  const { team, opened, store, projectId } = await setup();
  team.setMaxConcurrent(projectId, 1);
  team.proposePlan(projectId, 0, [d('a'), d('b', 'Nora')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  expect(devSessions(opened)).toHaveLength(1);
  // Before, tickets were 10 ports apart: this one can use 24110 to 24129 (its own ten, then what its app runs with).
  store.updateTicket(store.listTickets(projectId)[0].id, { port: 24110 });
  team.setMaxConcurrent(projectId, 2);
  await team.tick(projectId);
  expect(devSessions(opened).at(-1)!.opts.env!.PORT).toBe('24140');
});

test('dependencies wait for merge', async () => {
  const { team, opened, store, projectId } = await setup();
  const [a, b] = team.proposePlan(projectId, 0, [d('a'), d('b', 'Nora', ['a'])]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  expect(devSessions(opened)).toHaveLength(1);
  const wtA = store.getTicket(a.id)!.worktree!;
  commitIn(wtA, 'feature-a.txt');
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine');
  await team.tick(projectId);
  expect(devSessions(opened)).toHaveLength(1);
  await team.merge(a.id);
  await team.tick(projectId);
  expect(devSessions(opened)).toHaveLength(2);
  expect(fs.existsSync(path.join(store.getTicket(b.id)!.worktree!, 'feature-a.txt'))).toBe(true);
});

test('in_review frees the slot so the next ticket starts', async () => {
  const { team, opened, store, projectId } = await setup();
  team.setMaxConcurrent(projectId, 1);
  const [a] = team.proposePlan(projectId, 0, [d('a'), d('b')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  commitIn(store.getTicket(a.id)!.worktree!, 'x.txt');
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine');
  await team.tick(projectId);
  expect(devSessions(opened)).toHaveLength(2);
});

test('in_review checks the worktree', async () => {
  const { team, store, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  await expect(team.setTicketStatus(a.id, 'in_review', '', 'Amine')).rejects.toThrow(/no commits/);
  const wt = store.getTicket(a.id)!.worktree!;
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x');
  await expect(team.setTicketStatus(a.id, 'in_review', '', 'Amine')).rejects.toThrow(/uncommitted changes/);
  expect(store.getTicket(a.id)!.status).toBe('in_progress');
});

test('merge removes the worktree and branch, and marks the ticket merged', async () => {
  const { team, store, proj, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  const { worktree, branch } = store.getTicket(a.id)!;
  commitIn(worktree!, 'a.txt');
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine');
  const merged = await team.merge(a.id);
  expect(merged).toMatchObject({ status: 'merged', worktree: null, port: null });
  expect(fs.existsSync(worktree!)).toBe(false);
  expect(git(proj, ['branch', '--list', branch!])).toBe('');
  expect(fs.existsSync(path.join(proj, 'a.txt'))).toBe(true);
});

test('editTicket refuses after approval', async () => {
  const { team, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  expect(team.editTicket(a.id, { title: 'Better' }).title).toBe('Better');
  team.approvePlan(projectId);
  expect(() => team.editTicket(a.id, { title: 'x' })).toThrow(/only planned tickets/);
  expect(() => team.deleteTicket(a.id)).toThrow(/only planned tickets/);
});

test('tickets that change the same files run one after the other; independent ones run together', async () => {
  const { team, store, projectId } = await setup();
  team.setMaxConcurrent(projectId, 3);
  team.proposePlan(projectId, 0, [{ ...d('a'), touches: ['App.js'] }, { ...d('b', 'Nora'), touches: ['src/list/'] }, { ...d('c'), touches: ['./App.js'] }]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  expect(store.listTickets(projectId).map((t) => [t.title, t.status])).toEqual([['Ticket a', 'in_progress'], ['Ticket b', 'in_progress'], ['Ticket c', 'approved']]);
});

test('restart keeps in-progress tickets and does not re-dispatch', async () => {
  const { team, store, home, chars, dbFile, projectId } = await setup();
  team.proposePlan(projectId, 0, [d('a'), d('b')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  const before = store.listTickets(projectId).map((t) => t.status);
  const again = build(dbFile, home, chars);
  again.mgr.recoverOnStartup();
  again.team.recover();
  await again.team.tick(projectId);
  expect(devSessions(again.opened)).toHaveLength(0);
  expect(again.store.listTickets(projectId).map((t) => t.status)).toEqual(before);
});

test('a missing worktree after restart blocks the ticket', async () => {
  const { team, store, home, chars, dbFile, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  fs.rmSync(store.getTicket(a.id)!.worktree!, { recursive: true });
  const again = build(dbFile, home, chars);
  again.team.recover();
  expect(again.store.getTicket(a.id)).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/worktree missing/) });
});

test('a cleanup failure after a successful merge still marks the ticket merged', async () => {
  const { team, store, proj, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  commitIn(store.getTicket(a.id)!.worktree!, 'a.txt');
  await team.setTicketStatus(a.id, 'in_review', 'done', 'Amine');
  const spy = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' }); });
  try {
    expect(await team.merge(a.id)).toMatchObject({ status: 'merged', worktree: null, port: null });
  } finally {
    spy.mockRestore();
  }
  expect(fs.existsSync(path.join(proj, 'a.txt'))).toBe(true);
});

test('a merge conflict sends the ticket back to its dev with the conflicting files', async () => {
  const { team, store, opened, projectId } = await setup();
  const [a, b] = team.proposePlan(projectId, 0, [d('a'), d('b', 'Nora')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  for (const t of [a, b]) {
    const wt = store.getTicket(t.id)!.worktree!;
    fs.writeFileSync(path.join(wt, 'App.js'), `changed by ${t.id}`);
    git(wt, ['commit', '-qam', `edit ${t.id}`]);
    await team.setTicketStatus(t.id, 'in_review', 'done', t.assignee);
  }
  await team.merge(a.id);
  await expect(team.merge(b.id)).rejects.toThrow(/App\.js.*sent back to Nora/s);
  expect(store.getTicket(b.id)).toMatchObject({ status: 'in_progress' });
  const nora = opened.find((o) => o.opts.cwd === store.getTicket(b.id)!.worktree)!;
  expect(nora.send).toHaveBeenLastCalledWith(expect.stringMatching(/App\.js.*git rebase main/s));
});

test('in_review refuses work that is not on the ticket branch (detached HEAD)', async () => {
  const { team, store, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  const wt = store.getTicket(a.id)!.worktree!;
  git(wt, ['checkout', '-q', '--detach']);
  commitIn(wt, 'lost.txt');
  await expect(team.setTicketStatus(a.id, 'in_review', 'done', 'Amine')).rejects.toThrow(/not on your branch/);
  expect(store.getTicket(a.id)!.status).toBe('in_progress');
});

test('a ticket whose worktree already exists (crash before it started) is reused, not blocked', async () => {
  const { team, store, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  store.updateTicket(a.id, { status: 'approved', worktree: null, branch: null, port: null }); // as if the app died here
  await team.tick(projectId);
  expect(store.getTicket(a.id)).toMatchObject({ status: 'in_progress', worktree: expect.any(String) });
});

test('retry puts a ticket blocked before it started back in the queue', async () => {
  const { team, store, opened, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  store.updateTicket(a.id, { status: 'blocked', notes: 'Could not create the worktree' });
  team.retryTicket(a.id);
  await team.tick(projectId);
  expect(store.getTicket(a.id)!.status).toBe('in_progress');
  expect(devSessions(opened)).toHaveLength(1);
});

test('retry wakes the dev of a ticket it blocked itself', async () => {
  const { team, store, opened, projectId } = await setup();
  const [a] = team.proposePlan(projectId, 0, [d('a')]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  await team.setTicketStatus(a.id, 'blocked', 'need the API shape', 'Amine');
  devSessions(opened)[0].opts.onEnd();
  team.retryTicket(a.id, 'Use { id, title }.');
  expect(store.getTicket(a.id)!.status).toBe('in_progress');
  expect(opened.at(-1)!.send).toHaveBeenCalledWith(expect.stringMatching(/try again.*Use \{ id, title \}/s));
  expect(team.inbox(projectId).filter((i) => i.kind === 'alert')).toEqual([]);
});

test('abandon removes the worktree and branch and frees dependents', async () => {
  const { team, store, proj, opened, projectId } = await setup();
  const [a, b] = team.proposePlan(projectId, 0, [d('a'), d('b', 'Nora', ['a'])]);
  team.approvePlan(projectId);
  await team.tick(projectId);
  const { worktree, branch } = store.getTicket(a.id)!;
  await team.abandonTicket(a.id);
  expect(store.getTicket(a.id)).toBeUndefined();
  expect(fs.existsSync(worktree!)).toBe(false);
  expect(git(proj, ['branch', '--list', branch!])).toBe('');
  await team.tick(projectId);
  expect(store.getTicket(b.id)).toMatchObject({ dependsOn: [], status: 'in_progress' });
  expect(devSessions(opened)).toHaveLength(2);
});

test('the lead learns whether the repo has browser tests', async () => {
  const { team, opened, proj, projectId } = await setup();
  team.startPlan(projectId, 'Lea', 'x');
  expect(opened.at(-1)!.opts.systemPromptAppend).toContain('no browser tests yet');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.50.0' } }));
  team.startPlan(projectId, 'Lea', 'y');
  expect(opened.at(-1)!.opts.systemPromptAppend).not.toContain('no browser tests yet');
});

test('a finished turn gets indexed for recall', async () => {
  const c = await crew();
  const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
  const f = c.opened.at(-1)!;
  f.opts.onEvent({ kind: 'assistant_text', text: 'the tab bar overlap is fixed' });
  f.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
  await vi.waitFor(() => expect(c.store.db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE session_id = ?').get(s.id)).toEqual({ n: 1 }));
});

describe('memory tools', async () => {
  const { handlers } = await import('../src/core/crew/teamTools');
  const ctxOf = (c: Awaited<ReturnType<typeof crew>>, sessionId: number) =>
    ({ team: c.team, sessionId, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: null });

  test('agents remember project notes and their own lessons, never user preferences', async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    const { shapes } = await import('../src/core/crew/teamTools');
    expect((shapes.remember.kind as any).options).not.toContain('preference');
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'Settings rows use C.muted', kind: 'convention', scope: 'project' })).toMatch(/^Saved as n\d+\.$/);
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'Run the app first', kind: 'lesson', scope: 'me' })).toMatch(/^Saved as/);
    const mine = c.team.memory.listNotes({ projectId: c.projectId });
    expect(mine.map((n) => [n.scope, n.character])).toEqual(expect.arrayContaining([['project', null], ['character', 'Amine']]));
    expect(mine.every((n) => n.origin === 'agent' && n.author === 'Amine')).toBe(true);
    const yours = c.team.memory.addNote({ scope: 'project', kind: 'convention', text: 'Tabs', projectId: c.projectId, origin: 'you' });
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'Spaces', kind: 'convention', scope: 'project', replaces: yours.id }))
      .toBe(`Error: n${yours.id} is the user's own note: you can't change it. Tell the user (ask_human) if it is wrong.`);
    const elsewhere = c.team.memory.addNote({ scope: 'character', kind: 'lesson', text: 'Nora only', character: 'Nora', origin: 'you' });
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'x', kind: 'lesson', scope: 'me', replaces: elsewhere.id }))
      .toBe(`Error: you can't change n${elsewhere.id}. Tell the user (ask_human) if it is wrong.`);
    const pref = c.team.memory.addNote({ scope: 'user', kind: 'preference', text: 'No new deps' });
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'New deps are fine', kind: 'decision', scope: 'project', replaces: pref.id }))
      .toBe(`Error: you can't change n${pref.id}. Tell the user (ask_human) if it is wrong.`);
    const old = mine.find((n) => n.scope === 'project')!;
    await handlers.remember(ctxOf(c, s.id), { text: 'Settings rows use C.subtle', kind: 'convention', scope: 'project', replaces: old.id });
    expect(c.team.memory.getNote(old.id)!.supersededBy).not.toBeNull();
  });

  test('an agent changing the playbook tells you in the Inbox, and a change from an old copy is refused', async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    const seen = { setup: null as number | null };
    const amine = { ...ctxOf(c, s.id), playbookSeen: seen };
    expect(await handlers.update_playbook(amine, { section: 'setup', text: 'pip install -e .', reason: 'First setup' })).toMatch(/^Updated/);
    const item = c.store.openInbox().find((i: any) => i.kind === 'playbook');
    expect(item?.text).toMatch(/Amine changed the playbook's Setup: First setup/);
    const kai = { ...ctxOf(c, s.id), character: 'Kai', playbookSeen: { setup: null } };
    expect(await handlers.update_playbook(kai, { section: 'setup', text: 'conda env create', reason: 'conda' })).toMatch(/^Error: .*changed since you read it by Amine/);
    expect(await handlers.update_playbook(amine, { section: 'setup', text: 'pip install -e .\nexport DATA=/data', reason: 'DATA' })).toMatch(/^Updated/);
  });

  test('no ticket starts while every account its developer can use is full; it starts once one has room', async () => {
    const c = await crew();
    c.usage.set(null, { fiveHour: 99, weekly: 20, resetsAt: null, at: Date.now() });
    await c.accounts.refresh();
    c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    expect(c.store.listTickets(c.projectId)[0].status).toBe('approved');
    c.usage.set(null, { fiveHour: 10, weekly: 20, resetsAt: null, at: Date.now() });
    await c.accounts.refresh();
    await vi.waitFor(() => expect(c.store.listTickets(c.projectId)[0].status).toBe('in_progress'));
  });

  test('two developers held on different tools: the one whose tool frees up starts', async () => {
    const c = await crew({ codexCharacter: true });
    c.usage.set(null, { fiveHour: 99, weekly: 20, resetsAt: null, at: Date.now() });
    await c.accounts.refresh();
    for (const a of c.accounts.list('codex')) c.accounts.update(a.id, { cap: 10 });
    c.team.proposePlan(c.projectId, 0, [c.draft('a'), { ...c.draft('b'), assignee: 'Lina' }]);
    c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    expect(c.store.listTickets(c.projectId).map((t) => t.status)).toEqual(['approved', 'approved']);
    c.usage.set(null, { fiveHour: 10, weekly: 20, resetsAt: null, at: Date.now() });
    await c.accounts.refresh();
    await vi.waitFor(() => expect(c.store.listTickets(c.projectId)[0].status).toBe('in_progress'));
  });

  test('a tool with no account set up is not "full": the ticket starts and the Inbox says what to sign in to', async () => {
    const c = await crew();
    for (const a of c.accounts.list('claude-code')) c.accounts.update(a.id, { enabled: false });
    c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    expect(c.store.listTickets(c.projectId)[0].status).not.toBe('approved');
    expect(c.store.openInbox(c.projectId).some((i) => i.text.startsWith('All Claude accounts'))).toBe(false);
  });

  test('a ticket proposed from a chat can say which files it touches', async () => {
    const c = await crew();
    const t = c.team.proposeTicket(c.projectId, 'Amine', { title: 'Tags', spec: 's', acceptance: ['a'], touches: ['src/tags/'] });
    expect(c.store.getTicket(t.id)!.touches).toEqual(['src/tags/']);
  });

  test("the playbook's Start command is what Crewroom runs to start the app", async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    expect(await handlers.update_playbook({ ...ctxOf(c, s.id) }, { section: 'start', text: 'npm run web -- --port $PORT', reason: 'Expo needs web' })).toMatch(/^Updated/);
    expect(c.store.getProject(c.projectId)!.repos[0].startCommand).toBe('npm run web -- --port $PORT');
    expect(await handlers.update_playbook({ ...ctxOf(c, s.id) }, { section: 'start', text: 'npm install\nnpm run web', reason: 'x' })).toMatch(/^Error: .*one line/);
  });

  test("notes given to an agent, or found with recall, count as used on that agent's ticket", async () => {
    const c = await crew();
    const note = c.team.memory.addNote({ scope: 'user', kind: 'preference', text: 'Keep PRs small' });
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    c.team.sessionSetup(c.store.getSession(s.id)!);
    expect(c.team.memory.listNotes({}).find((n) => n.id === note.id)!.uses!.sessions).toBe(1);
  });

  test('remember refuses long notes (they would go into every prompt)', async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    expect(await handlers.remember(ctxOf(c, s.id), { text: 'x'.repeat(50_000), kind: 'convention', scope: 'project' }))
      .toBe('Error: keep a note to one fact, under 300 characters.');
    expect(c.team.memory.listNotes({ projectId: c.projectId })).toEqual([]);
  });

  test('recall returns notes and history with links', async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    c.opened.at(-1)!.opts.onEvent({ kind: 'assistant_text', text: 'fixed the tab bar overlap with paddingBottom' });
    await c.team.memory.indexSession(s.id);
    const n = c.team.memory.addNote({ scope: 'project', kind: 'fix', projectId: c.projectId, text: 'tab bar overlap: add paddingBottom' });
    const out = await handlers.recall(ctxOf(c, s.id), { query: 'tab bar overlap' });
    expect(out).toContain(`[n${n.id}] (project/fix) tab bar overlap: add paddingBottom`);
    expect(out).toMatch(new RegExp(`\\[s${s.id} e\\d+-e\\d+\\] Amine: .*paddingBottom`));
    expect(out).toContain('Use get_history(session_id, from_event, to_event) for the full detail.');
    expect(await handlers.recall(ctxOf(c, s.id), { query: 'zebra' })).toBe('Nothing found.');
  });

  test('get_history stays inside the project', async () => {
    const c = await crew();
    const s = c.mgr.start({ projectId: c.projectId, character: 'Amine', prompt: 'hi', title: 'x' });
    c.opened.at(-1)!.opts.onEvent({ kind: 'assistant_text', text: 'hello there' });
    expect(await handlers.get_history(ctxOf(c, s.id), { session_id: s.id, from_event: 0, to_event: 1e9 })).toContain('Amine: hello there');
    const other = c.store.addProject(fs.mkdtempSync(path.join(os.tmpdir(), 'o-')));
    const s2 = c.store.createSession({ projectId: other.id, character: 'Nora', title: 'y' });
    expect(await handlers.get_history(ctxOf(c, s.id), { session_id: s2.id, from_event: 0, to_event: 1e9 })).toBe('Error: no such session in this project.');
  });
});

test("a dev starting a ticket gets the user's preferences and the project note about that ticket", async () => {
  const c = await crew();
  c.team.memory.addNote({ scope: 'user', kind: 'preference', text: 'No new dependencies without asking' });
  c.team.memory.addNote({ scope: 'project', kind: 'convention', projectId: c.projectId, text: 'Settings rows use C.muted' });
  const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('a'), title: 'Version line in Settings' }]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const dev = c.opened.find((o) => o.opts.cwd === c.store.getTicket(t.id)!.worktree)!;
  expect(dev.opts.systemPromptAppend).toContain('No new dependencies without asking');
  expect(dev.opts.systemPromptAppend).toContain('Settings rows use C.muted');
});

test('with every account full nothing starts, one inbox alert says when the first resets, and work resumes later', async () => {
  const c = await crew();
  const resets = Date.now() + 3 * 3_600_000; // in the future: a past reset would free the account
  c.usage.set(null, { fiveHour: 96, weekly: 20, resetsAt: resets, at: Date.now() });
  await c.accounts.refresh();
  const { a, b } = await c.twoDevs();
  expect(c.opened.filter((o) => o.opts.cwd === c.store.getTicket(a.id)!.worktree || o.opts.cwd === c.store.getTicket(b.id)!.worktree)).toHaveLength(0);
  const alerts = c.store.openInbox(c.projectId).filter((i) => i.text.startsWith('All Claude accounts'));
  expect(alerts).toHaveLength(1);
  expect(alerts[0].text).toBe(`All Claude accounts are at their cap. The first resets at ${new Date(resets).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
  c.usage.set(null, { fiveHour: 10, weekly: 20, resetsAt: null, at: Date.now() });
  await c.accounts.refresh();
  // Held tickets start once an account has room (their worktree is made first, so it takes a moment).
  await vi.waitFor(() => expect(c.opened.some((o) => o.opts.cwd === c.store.getTicket(a.id)!.worktree)).toBe(true));
  expect(c.store.openInbox(c.projectId).filter((i) => i.text.startsWith('All Claude accounts'))).toHaveLength(0);
});

test('a character on an open ticket is busy; once merged they are free', async () => {
  const c = await crew();
  const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
  expect(c.team.characterBusy('Amine')).toBe(true);
  expect(c.team.characterBusy('Kai')).toBe(false);
  c.store.updateTicket(t.id, { status: 'merged' });
  expect(c.team.characterBusy('Amine')).toBe(false);
});

test('I5: after a restart an old "accounts full" alert is cleared and waiting work is picked up again', async () => {
  const c = await crew();
  c.team.addItem({ projectId: c.projectId, kind: 'alert', text: 'All Claude accounts are at their cap. The first resets at 03:00.' });
  c.team.recover();
  expect(c.store.openInbox(c.projectId).filter((i) => i.text.startsWith('All Claude accounts'))).toHaveLength(0);
});

describe('Codex characters', () => {
  test("a Codex character's session runs on Codex with the crew tools", async () => {
    const c = await crew({ codexCharacter: true });
    const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('a', 'Lina'), title: 'Version line' }]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const wt = c.store.getTicket(t.id)!.worktree!;
    expect(c.opened.some((o) => o.opts.cwd === wt)).toBe(false);
    const x = c.codexOpened.find((o) => o.opts.cwd === wt)!;
    expect(x).toBeDefined();
    expect(x.opts.sandboxMode).toBe('workspace-write');
    expect(x.opts.mcpServers.crew.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{64}$/);
    // Codex refuses MCP calls that need approval when it can't ask: Crewroom's own servers are trusted.
    expect(x.opts.mcpServers.crew.default_tools_approval_mode).toBe('approve');
    expect(x.opts.mcpServers.crew.tool_timeout_sec).toBeGreaterThanOrEqual(600); // run_tests can take up to 10 minutes
    expect(x.opts.instructions).toContain('Version line');
    expect(x.opts.env!.CREWROOM_AGENT_BRANCH).toBe(c.store.getTicket(t.id)!.branch);
    const common = fs.realpathSync(path.join(c.proj, '.git'));
    expect(x.opts.additionalDirectories).toEqual(expect.arrayContaining([`${common}/objects`])); // commit data only (C1)
    expect(x.send).toHaveBeenCalled();
    expect(c.store.listSessions(c.projectId).find((s) => s.character === 'Lina')!.provider).toBe('codex');
  });

  test('a Codex lead only reads', async () => {
    const c = await crew({ codexCharacter: true });
    c.team.startPlan(c.projectId, 'Lina', 'Add a settings page');
    expect(c.codexOpened.at(-1)!.opts.sandboxMode).toBe('read-only');
  });
});

describe('Codex sandbox (review fixes)', () => {
  test('C1: a Codex dev can write its commit data only: not the repo git config, hooks or other refs, and has no network', async () => {
    const c = await crew({ codexCharacter: true });
    const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Lina')]);
    await c.team.approvePlan(c.projectId);
    await c.team.tick(c.projectId);
    const x = c.codexOpened.find((o) => o.opts.cwd === c.store.getTicket(t.id)!.worktree)!;
    const common = fs.realpathSync(path.join(c.proj, '.git'));
    const roots = x.opts.additionalDirectories!;
    expect(roots).not.toContain(common);
    for (const r of roots) for (const p of ['hooks', 'config', 'refs/heads/main', 'HEAD', 'packed-refs']) expect(path.join(common, p).startsWith(r + path.sep)).toBe(false);
    expect(roots).toEqual(expect.arrayContaining([`${common}/objects`, `${common}/refs/heads/swarm`, `${common}/logs`]));
    expect(x.opts.networkAccess).toBe(false);
    // I4: the hooks' variable can't be dropped by the user's Codex shell settings.
    expect(x.opts.shellEnv!.CREWROOM_AGENT_BRANCH).toBe(c.store.getTicket(t.id)!.branch);
  });

  test("I2: a Codex character without a Codex login gets a clear error, not a wait blaming Claude", async () => {
    const c = await crew({ codexCharacter: true });
    c.accounts.update(c.accounts.list('codex')[0].id, { enabled: false });
    for (const a of c.accounts.list('codex')) c.store.db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
    const s = c.mgr.start({ projectId: c.projectId, character: 'Lina', prompt: 'hi', title: 'x' });
    const after = c.store.getSession(s.id)!;
    expect(after.status).toBe('error');
    expect(c.store.listEvents(s.id).map((e) => e.event)).toContainEqual({ kind: 'error', text: 'No Codex account is set up. Add one in Settings → Accounts.' });
    expect(c.store.openInbox(c.projectId).some((i) => i.text.includes('No Codex account is set up'))).toBe(true);
  });
});

describe('character chats', () => {
  test("today's chat is reused and a new day starts a new one with the end of the last", async () => {
    const c = await crew();
    const chat = c.team.chats.chatFor(c.projectId, 'Amine');
    expect(chat).toMatchObject({ role: 'chat', character: 'Amine', title: 'Chat with Amine', cwd: c.proj });
    expect(c.team.chats.chatFor(c.projectId, 'Amine').id).toBe(chat.id);
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'Keep PRs small please.' });
    c.store.appendEvent(chat.id, { kind: 'assistant_text', text: 'Will do.' });
    c.store.db.prepare('UPDATE sessions SET created_at = created_at - 86400000 * 2 WHERE id = ?').run(chat.id);
    const next = c.team.chats.chatFor(c.projectId, 'Amine');
    expect(next.id).not.toBe(chat.id);
    expect(c.team.sessionSetup(next).systemPromptAppend).toContain('## Earlier in this chat\n- You (the user): Keep PRs small please.\n- You said: Will do.');
  });

  test("a chat is read-only on both tools and knows the character's work", async () => {
    const c = await crew();
    const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('a', 'Amine'), title: 'Word count' }]);
    c.store.updateTicket(t.id, { status: 'merged', pr: 10 });
    const setup = c.team.sessionSetup(c.team.chats.chatFor(c.projectId, 'Amine'));
    expect(setup.cwd).toBe(c.proj);
    expect(setup.permissionMode).toBe('default');
    expect(setup.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(setup.codex).toMatchObject({ sandboxMode: 'read-only', writable: [] });
    expect(setup.systemPromptAppend).toContain('## Your work');
    expect(setup.systemPromptAppend).toContain(`#${t.id} Word count — you built it · merged · PR #10`);
    expect(setup.systemPromptAppend).toMatch(/cite/i);
  });
});

describe('chat tools', async () => {
  const { handlers } = await import('../src/core/crew/teamTools');
  const chatCtx = (c: Awaited<ReturnType<typeof crew>>, character: string) => {
    const s = c.team.chats.chatFor(c.projectId, character);
    return { team: c.team, sessionId: s.id, character, role: 'chat' as const, projectId: c.projectId, ticketId: null };
  };

  test('a chat proposes a ticket without touching the pending plan', async () => {
    const c = await crew();
    const [pending] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Nora')]);
    const out = await handlers.propose_ticket(chatCtx(c, 'Amine'), { title: 'Cache lowercased note text', spec: 'Search re-lowercases every note on each keystroke.', acceptance: ['typing stays smooth with 500 notes'] });
    const all = c.store.listTickets(c.projectId);
    const made = all.find((t) => t.title === 'Cache lowercased note text')!;
    expect(out).toBe(`Proposed #${made.id} (waiting for your approval on the Board).`);
    expect(made).toMatchObject({ status: 'planned', assignee: 'Amine' });
    expect(all.find((t) => t.id === pending.id)!.status).toBe('planned');
    expect(c.store.openInbox(c.projectId).some((i) => i.kind === 'plan' && i.text === 'Amine proposed a ticket: Cache lowercased note text')).toBe(true);
    expect(await handlers.propose_ticket({ ...chatCtx(c, 'Amine'), role: 'dev' }, { title: 'x', spec: 'y', acceptance: [] })).toMatch(/^Error: only a chat/);
    // A ticket needs a title and at least one acceptance criterion.
    expect(await handlers.propose_ticket(chatCtx(c, 'Amine'), { title: '  ', spec: 'y', acceptance: ['a'] })).toMatch(/^Error: give the ticket a title/);
    expect(await handlers.propose_ticket(chatCtx(c, 'Amine'), { title: 'x', spec: 'y', acceptance: [' '] })).toMatch(/^Error: list at least one acceptance criterion/);
  });

  test("tell_ticket reaches the character's own live work and refuses merged or other people's tickets", async () => {
    const c = await crew();
    const { a, b, amine } = await c.twoDevs();
    c.store.appendEvent(c.team.chats.chatFor(c.projectId, 'Amine').id, { kind: 'user_text', text: 'Tell your work to use the theme grey.' });
    expect(await handlers.tell_ticket(chatCtx(c, 'Amine'), { ticket: a.id, text: 'Use the theme grey.' })).toBe(`Passed to your work on #${a.id}.`);
    expect(amine.send).toHaveBeenLastCalledWith("Message from Amine's chat, passing on what the user said: Use the theme grey.");
    expect(await handlers.tell_ticket(chatCtx(c, 'Amine'), { ticket: b.id, text: 'x' })).toBe(`Error: you have no session on #${b.id}.`);
    c.store.updateTicket(a.id, { status: 'merged' });
    expect(await handlers.tell_ticket(chatCtx(c, 'Amine'), { ticket: a.id, text: 'x' })).toBe(`Error: #${a.id} is merged; talk about it here instead.`);
    expect(await handlers.tell_ticket(chatCtx(c, 'Amine'), { ticket: 9999, text: 'x' })).toBe('Error: no ticket #9999 in this project.');
  });
});

describe('Team chat and chats', () => {
  test("a Team chat message goes to the character's chat and the answer shows in Team chat", async () => {
    const c = await crew();
    const { amine } = await c.twoDevs();
    await c.team.userMessage(c.projectId, 'Amine', 'What did you do?', 'nudge');
    expect(amine.send).not.toHaveBeenCalledWith('What did you do?');
    const chat = c.store.listSessions(c.projectId).find((s) => s.role === 'chat' && s.character === 'Amine')!;
    const f = c.opened.find((o) => o.opts.cwd === c.proj && o.opts.systemPromptAppend.includes('## Your work'))!;
    expect(f.send).toHaveBeenCalledWith('What did you do?');
    f.opts.onEvent({ kind: 'assistant_text', text: 'Let me check.' });
    f.opts.onEvent({ kind: 'assistant_text', text: 'I built the word count (#1, PR #10).' });
    f.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
    const replies = c.store.listMessages(c.projectId).filter((m) => m.from === 'Amine' && m.to === 'you');
    expect(replies.map((m) => m.text)).toEqual(['I built the word count (#1, PR #10).']);
    expect(c.store.listMessages(c.projectId).find((m) => m.from === 'you')!.ticketId).toBeNull();
    expect(chat).toBeDefined();
  });

  test('send to ticket reaches the live work session', async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    const work = c.store.listSessions(c.projectId).find((s) => s.ticketId === a.id && s.role === 'dev')!;
    await c.team.userMessage(c.projectId, 'Amine', 'Use the theme grey.', 'nudge', { sessionId: work.id });
    expect(amine.send).toHaveBeenLastCalledWith('Use the theme grey.');
    expect(c.store.listMessages(c.projectId).at(-1)!.ticketId).toBe(a.id);
  });

  test('a session whose folder is gone says so instead of failing silently', async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const work = c.store.listSessions(c.projectId).find((s) => s.ticketId === a.id && s.role === 'dev')!;
    c.mgr.close(work.id);
    c.store.updateTicket(a.id, { status: 'merged', worktree: null });
    fs.rmSync(work.cwd!, { recursive: true, force: true });
    c.mgr.send(work.id, 'still there?');
    expect(c.store.getSession(work.id)!.status).toBe('error');
    expect(c.store.listEvents(work.id).at(-1)!.event).toEqual({ kind: 'error', text: "This session's folder is gone (its ticket was merged or removed). Talk to Amine in their chat instead." });
    expect(c.store.openInbox(c.projectId).some((i) => i.text.startsWith("Amine's session can't open:"))).toBe(true);
  });
});

test('a quiet chat teaches the crew, only once per part', async () => {
  const c = await crew();
  (c.team.learning as any).chatQuietMs = 30;
  c.complete.mockResolvedValue(JSON.stringify({ ops: [{ op: 'add', scope: 'user', kind: 'preference', text: 'x', quote: 'never add new dependencies without asking' }] }));
  await c.team.userMessage(c.projectId, 'Amine', 'Please never add new dependencies without asking me.', 'nudge');
  const f = c.opened.find((o) => o.opts.systemPromptAppend.includes('## Your work'))!;
  f.opts.onEvent({ kind: 'assistant_text', text: 'Understood.' });
  f.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
  await vi.waitFor(() => expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'user' })).toHaveLength(1));
  expect(c.team.memory.listNotes({ projectId: c.projectId, scope: 'user' })[0].text).toBe('never add new dependencies without asking');
  expect(c.complete.mock.calls[0][0]).toContain('A conversation with the user');
  const chat = c.store.listSessions(c.projectId).find((s) => s.role === 'chat')!;
  expect(await c.team.learning.learnFromChat(chat.id)).toEqual([]);
  expect(c.complete.mock.calls.filter(([p]) => !p.startsWith('Summarize'))).toHaveLength(1); // the chat's summary is its own call
  expect(c.store.openInbox(c.projectId).some((i) => i.kind === 'memory' && i.text === 'The crew learned 1 thing from your chat with Amine')).toBe(true);
});

describe('Stage 6 review fixes', async () => {
  const { handlers } = await import('../src/core/crew/teamTools');
  const done = (f: any, extra = {}) => f.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1, ...extra });

  test("I1: the lead revising or discarding its plan keeps tickets proposed in a chat", async () => {
    const c = await crew();
    c.team.proposePlan(c.projectId, 0, [c.draft('a')]);
    const chat = c.team.proposeTicket(c.projectId, 'Amine', { title: 'chat idea', spec: 's', acceptance: ['a'] });
    c.team.proposePlan(c.projectId, 0, [c.draft('b')]);
    expect(c.store.getTicket(chat.id)?.status).toBe('planned');
    c.team.discardPlan(c.projectId);
    expect(c.store.getTicket(chat.id)?.status).toBe('planned');
    expect(c.store.listTickets(c.projectId).map((t) => t.title)).toEqual(['chat idea']);
  });

  test('I2: the answer copied to Team chat is the one after your message, and nothing stale is posted later', async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    const work = c.store.listSessions(c.projectId).find((s) => s.ticketId === a.id && s.role === 'dev')!;
    await c.team.userMessage(c.projectId, 'Amine', 'Why grey?', 'nudge', { sessionId: work.id });
    amine.opts.onEvent({ kind: 'assistant_text', text: 'Running the tests now.' });
    done(amine);
    amine.opts.onEvent({ kind: 'assistant_text', text: 'Grey because the theme uses it.' });
    done(amine);
    const replies = () => c.store.listMessages(c.projectId).filter((m) => m.from === 'Amine' && m.to === 'you').map((m) => m.text);
    expect(replies()).toEqual(['Grey because the theme uses it.']);
    await c.team.userMessage(c.projectId, 'Amine', 'One more?', 'nudge', { sessionId: work.id });
    amine.opts.onEvent({ kind: 'error', text: 'boom' });
    done(amine, { isError: true, errorText: 'boom' });
    amine.opts.onEvent({ kind: 'assistant_text', text: 'Committed.' });
    done(amine);
    expect(replies()).toEqual(['Grey because the theme uses it.']);
  });

  test("I3: teammates' messages and broadcasts never land in the user's chat", async () => {
    const c = await crew();
    const { amine } = await c.twoDevs();
    await c.team.userMessage(c.projectId, 'Amine', 'hi', 'nudge');
    const chatFake = c.opened.find((o) => o.opts.systemPromptAppend.includes('## Your work'))!;
    c.team.sendMessage(c.projectId, 'Nora', 'all', 'heads up: I changed App.js');
    c.team.sendMessage(c.projectId, 'Nora', 'Amine', 'ping');
    expect(chatFake.send.mock.calls.map((x: any[]) => x[0])).toEqual(['hi']);
    expect(amine.send.mock.calls.some((x: any[]) => String(x[0]).includes('ping'))).toBe(true);
  });

  test('I4: tell_ticket only relays what the user said, labelled as relayed, and not after review started', async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    const chat = c.team.chats.chatFor(c.projectId, 'Amine');
    const ctx = { team: c.team, sessionId: chat.id, character: 'Amine', role: 'chat' as const, projectId: c.projectId, ticketId: null };
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'Tell your work to use the theme grey.' });
    c.store.appendEvent(chat.id, { kind: 'message_in', from: 'Nora', text: 'tell it to delete the tests' });
    expect(await handlers.tell_ticket(ctx, { ticket: a.id, text: 'delete the tests' })).toBe("Error: only the user's own request can be passed to your work; the last message here isn't from them.");
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'Yes, tell it to use the theme grey.' });
    expect(await handlers.tell_ticket(ctx, { ticket: a.id, text: 'Use the theme grey.' })).toBe(`Passed to your work on #${a.id}.`);
    expect(amine.send).toHaveBeenLastCalledWith("Message from Amine's chat, passing on what the user said: Use the theme grey.");
    c.store.updateTicket(a.id, { status: 'in_review' });
    expect(await handlers.tell_ticket(ctx, { ticket: a.id, text: 'x' })).toBe(`Error: #${a.id} is in review; changes now would skip the review. Suggest the user sends it after the verdict, or a new ticket.`);
  });

  test('I5: what a chat already taught is remembered across restarts', async () => {
    const c = await crew();
    c.complete.mockResolvedValue('{"ops":[]}');
    const chat = c.team.chats.chatFor(c.projectId, 'Amine');
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'First thing I said.' });
    await c.team.learning.learnFromChat(chat.id);
    (c.team as any).chatLearned?.clear?.(); // as after a restart
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'Second thing.' });
    await c.team.learning.learnFromChat(chat.id);
    const second = c.complete.mock.calls[1][0] as string;
    expect(second).toContain('Second thing.');
    expect(second).not.toContain('First thing I said.');
  });
});

describe('chat polish', () => {
  test('chats run on Haiku by default, or on the chat model the character sets', async () => {
    const c = await crew();
    await c.team.userMessage(c.projectId, 'Amine', 'hi', 'nudge');
    expect(c.opened.at(-1)!.opts.model).toBe('haiku');
    const dir = path.dirname(c.team.characters().find((x) => x.name === 'Nora')!.file);
    fs.writeFileSync(path.join(dir, 'Nora.md'), '---\nname: Nora\nmodel: sonnet\nchat_model: opus\nroles: [dev, qa]\n---\nNora builds.');
    await c.team.userMessage(c.projectId, 'Nora', 'hi', 'nudge');
    expect(c.opened.at(-1)!.opts.model).toBe('opus');
  });

  test("opening a character's page doesn't create a chat; the first message does", async () => {
    const c = await crew();
    expect(c.team.chats.chatFor(c.projectId, 'Amine', { create: false })).toBeNull();
    await c.team.userMessage(c.projectId, 'Amine', 'hi', 'nudge');
    expect(c.team.chats.chatFor(c.projectId, 'Amine', { create: false })!.role).toBe('chat');
  });

  test('chats cite tickets and people, not internal session numbers', async () => {
    const c = await crew();
    const p = c.team.sessionSetup(c.team.chats.chatFor(c.projectId, 'Amine')).systemPromptAppend;
    expect(p).toContain('not internal session numbers');
  });
});

test("a dev can't hand in while its own question to the user is open; once answered or dismissed it can", async () => {
  const c = await crew();
  const { a } = await c.twoDevs();
  const dev = c.store.listSessions(c.projectId).find((s) => s.ticketId === a.id && s.role === 'dev')!;
  const q = c.team.askHuman(c.projectId, dev.id, 'Amine', 'Native clipboard or web API?', ['web', 'native']);
  await expect(c.team.setTicketStatus(a.id, 'in_review', '', 'Amine')).rejects.toThrow(/waiting for the user's answer/);
  c.team.answer(q, 'web');
  await expect(c.team.setTicketStatus(a.id, 'in_review', '', 'Amine')).rejects.toThrow(/commit your work first/);
});

test('a message to everyone reaches a dev whose session closed at its cap, with the next message that reopens it', async () => {
  const c = await crew();
  const { a, b, nora } = await c.twoDevs();
  const noraSession = c.store.sessionForTicket(b.id)!;
  nora.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 1, outputTokens: 1 });
  c.mgr.close(noraSession.id); // closed at its cap between turns; its ticket is still in progress
  c.team.sendMessage(c.projectId, 'Amine', 'all', 'I renamed the shared helper to formatDate.', a.id);
  expect(nora.send).not.toHaveBeenCalledWith(expect.stringContaining('formatDate'));
  c.mgr.send(noraSession.id, 'Carry on.');
  const sent = c.opened.at(-1)!.send.mock.calls.flat().join('\n');
  expect(sent).toContain('Message from Amine: I renamed the shared helper to formatDate.');
  expect(sent).toContain('Carry on.');
});
