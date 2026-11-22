import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { openDb } from '../src/core/db';
import { Store } from '../src/core/store';
import { SessionManager } from '../src/core/sessionManager';
import { Team } from '../src/core/team';
import type { ClaudeSessionOpts } from '../src/core/claudeSession';
import type { TicketDraft } from '../src/shared/types';

export const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
export const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

export interface Fake { opts: ClaudeSessionOpts; send: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }

/** A real store, session manager and team on a real git repo, with fake agent sessions. */
export async function crew() {
  const proj = tmp('proj-');
  fs.writeFileSync(path.join(proj, 'App.js'), 'app');
  git(proj, ['init', '-q', '-b', 'main']);
  git(proj, ['config', 'user.email', 't@t']);
  git(proj, ['config', 'user.name', 't']);
  const home = tmp('home-');
  const chars = tmp('chars-');
  fs.writeFileSync(path.join(chars, 'Lea.md'), '---\nname: Lea\nroles: [lead]\n---\nLea plans.');
  fs.writeFileSync(path.join(chars, 'Amine.md'), '---\nname: Amine\nroles: [dev]\n---\nAmine builds.');
  fs.writeFileSync(path.join(chars, 'Nora.md'), '---\nname: Nora\nroles: [dev]\n---\nNora builds.');
  const store = new Store(openDb(':memory:'));
  const opened: Fake[] = [];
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
  team = new Team(store, mgr, { home, charactersDir: chars });
  const project = store.addProject(proj);
  await team.setupProject(project.id);
  const projectId = project.id;
  const draft = (key: string, assignee = 'Amine', dependsOn: string[] = []): TicketDraft => ({
    key, title: `Ticket ${key}`, spec: 'spec', acceptance: ['works'], dependsOn, assignee,
  });
  /** Approves one ticket for Amine and one for Nora and starts both. */
  const twoDevs = async () => {
    const [a, b] = team.proposePlan(projectId, 0, [draft('a', 'Amine'), draft('b', 'Nora')]);
    team.approvePlan(projectId);
    await team.tick(projectId);
    const fakeFor = (ticketId: number) => opened.find((o) => o.opts.cwd === store.getTicket(ticketId)!.worktree)!;
    return { a, b, amine: fakeFor(a.id), nora: fakeFor(b.id) };
  };
  return { store, mgr, team, opened, proj, home, projectId, draft, twoDevs };
}
