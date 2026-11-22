import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { loadCharacters } from './characters';
import { GitLock, MergeConflictError, branchStatus, createWorktree, installHooks, mergeBranch, removeWorktree, setupRepo } from './git';
import { deniedGitCommand, devSandbox } from './guard';
import { buildSystemPrompt } from './prompts';
import { crewServer, type TeamPort, type ToolCtx } from './teamTools';
import type { SessionManager, SessionSetup } from './sessionManager';
import type { Store } from './store';
import type { Character, Project, Session, Ticket, TicketDraft } from '../shared/types';

const PORT_BASE = 4100;
const PORT_STEP = 10;
const MAX_SLOTS = 50;
const LEAD_NO_EDIT = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const ACTIVE: Ticket['status'][] = ['in_progress', 'in_review', 'blocked'];

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'ticket';

type EditablePatch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee'>>;

/**
 * The team orchestrator: plan runs, approval, the scheduler, worktrees and local merge.
 * Events: 'ticket' (Ticket), 'ticketDeleted' (id), 'project' (Project).
 */
export class Team extends EventEmitter implements TeamPort {
  private locks = new Map<number, GitLock>();
  private ticks = new Map<number, Promise<void>>();

  constructor(public store: Store, private mgr: SessionManager, private o: { home: string; charactersDir: string }) {
    super();
  }

  characters(): Character[] {
    return loadCharacters(this.o.charactersDir).characters;
  }

  /** Makes the project a repo with a first commit, records its branch and installs the guard hooks. */
  async setupProject(projectId: number): Promise<{ project: Project; hookNote?: string }> {
    const p = this.project(projectId);
    return this.lock(projectId).run(async () => {
      const branch = await setupRepo(p.path);
      const hooks = await installHooks(p.path);
      const project = this.store.updateProject(projectId, { defaultBranch: branch });
      this.emit('project', project);
      return { project, hookNote: hooks.note };
    });
  }

  startPlan(projectId: number, lead: string, spec: string): Session {
    if (!this.project(projectId).defaultBranch) throw new Error('Set up git for this project first.');
    return this.mgr.start({
      projectId, character: lead, role: 'lead', title: `Plan: ${spec.trim().split('\n')[0].slice(0, 50)}`,
      prompt: `Plan this work for the team:\n\n${spec.trim()}`,
    });
  }

  /** The lead's plan. It replaces any earlier plan the user hasn't approved yet. */
  proposePlan(projectId: number, _leadSessionId: number, drafts: TicketDraft[]): Ticket[] {
    for (const t of this.store.listTickets(projectId)) {
      if (t.status === 'planned') {
        this.store.deleteTicket(t.id);
        this.emit('ticketDeleted', t.id);
      }
    }
    const made = this.store.createTickets(projectId, drafts);
    for (const t of made) this.emit('ticket', t);
    return made;
  }

  approvePlan(projectId: number): Ticket[] {
    const approved = this.store.listTickets(projectId).filter((t) => t.status === 'planned').map((t) => this.setStatus(t.id, 'approved'));
    void this.tick(projectId);
    return approved;
  }

  discardPlan(projectId: number): void {
    for (const t of this.store.listTickets(projectId)) if (t.status === 'planned') this.deleteTicket(t.id);
  }

  editTicket(id: number, patch: EditablePatch): Ticket {
    this.planned(id);
    const t = this.store.updateTicket(id, patch);
    this.emit('ticket', t);
    return t;
  }

  deleteTicket(id: number): void {
    const t = this.planned(id);
    this.store.deleteTicket(id);
    for (const o of this.store.listTickets(t.projectId)) this.emit('ticket', o);
    this.emit('ticketDeleted', id);
  }

  setMaxConcurrent(projectId: number, n: number): Project {
    const project = this.store.updateProject(projectId, { maxConcurrent: Math.min(8, Math.max(1, Math.round(n))) });
    this.emit('project', project);
    void this.tick(projectId);
    return project;
  }

  /** Called by a dev through update_ticket. in_review requires committed work on the ticket branch. */
  async setTicketStatus(ticketId: number, status: 'in_review' | 'blocked', notes: string, _by: string): Promise<Ticket> {
    const t = this.ticket(ticketId);
    if (status === 'in_review') {
      const p = this.project(t.projectId);
      if (!t.worktree || !p.defaultBranch) throw new Error('this ticket has no worktree');
      const st = await branchStatus(t.worktree, p.defaultBranch);
      if (st.dirty) throw new Error('commit your work first (uncommitted changes)');
      if (st.ahead === 0) throw new Error('commit your work first (no commits on your branch)');
    }
    const updated = this.store.updateTicket(ticketId, { status, notes });
    this.emit('ticket', updated);
    void this.tick(t.projectId);
    return updated;
  }

  /** Stage 2 local merge (no PRs yet): merge the branch in the project folder, then clean up and unblock. */
  async merge(ticketId: number): Promise<Ticket> {
    const t = this.ticket(ticketId);
    if (t.status !== 'in_review') throw new Error('Only tickets waiting for review can be merged.');
    const p = this.project(t.projectId);
    const merged = await this.lock(p.id).run(async () => {
      try {
        await mergeBranch(p.path, t.branch!, p.defaultBranch!);
      } catch (e) {
        if (e instanceof MergeConflictError) throw this.sendBackForConflict(t, p, e.files);
        throw e;
      }
      // The merge is done: record it before any cleanup, so a cleanup error can never undo it.
      const done = this.store.updateTicket(t.id, { status: 'merged', worktree: null, port: null });
      this.emit('ticket', done);
      const s = this.store.sessionForTicket(t.id);
      try {
        if (s) this.mgr.close(s.id);
        await removeWorktree(p.path, t.worktree!, t.branch!);
        // ponytail: best effort; the closing agent process may still be writing here. Leftovers are harmless scratch files.
        fs.rmSync(path.join(this.o.home, 'tmp', String(p.id), String(t.id)), { recursive: true, force: true, maxRetries: 3 });
      } catch (e) {
        console.error(`cleanup after merging #${t.id} failed:`, (e as Error).message);
      }
      return done;
    });
    void this.tick(p.id);
    return merged;
  }

  /** Spec §9: a ticket that conflicts with main goes back to its dev to rebase, then comes back for review. */
  private sendBackForConflict(t: Ticket, p: Project, files: string[]): Error {
    const list = files.join(', ');
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_progress', notes: `Sent back: conflicts with ${p.defaultBranch} in ${list}.` }));
    const s = this.store.sessionForTicket(t.id);
    if (s) {
      this.mgr.deliver(s.id, 'Crewroom', `${p.defaultBranch} changed and your branch now conflicts with it in ${list}. ` +
        `Rebase your branch on ${p.defaultBranch} (git rebase ${p.defaultBranch}), resolve the conflicts keeping both features working, ` +
        'run your checks again, commit, then call update_ticket with in_review.', { wake: true });
    }
    return new Error(`${list} conflict${files.length === 1 ? 's' : ''} with ${p.defaultBranch}, so the merge was undone. #${t.id} was sent back to ${t.assignee} to update the branch; it comes back to you when ready.`);
  }

  /** The scheduler: starts approved tickets whose dependencies are merged, up to the project's limit. */
  tick(projectId: number): Promise<void> {
    const next = (this.ticks.get(projectId) ?? Promise.resolve()).then(() => this.dispatch(projectId));
    this.ticks.set(projectId, next.catch(() => undefined));
    return next;
  }

  /** On startup: in-progress tickets keep their worktree; one whose folder is gone becomes blocked. */
  recover(): void {
    for (const p of this.store.listProjects()) {
      for (const t of this.store.listTickets(p.id)) {
        if (t.status === 'in_progress' && (!t.worktree || !fs.existsSync(t.worktree))) {
          this.emit('ticket', this.store.updateTicket(t.id, { status: 'blocked', notes: 'worktree missing: the ticket folder was deleted' }));
        }
      }
    }
  }

  rosterText(projectId: number): string {
    return this.roster(projectId).map((r) => `- ${r.name}: ${r.ticket} (${r.status})`).join('\n');
  }

  sessionSetup(s: Session): SessionSetup {
    const p = this.project(s.projectId);
    const ch = this.characters().find((c) => c.name === s.character);
    if (!ch) throw new Error(`character not runnable: ${s.character}`);
    const devs = this.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    const ticket = s.ticketId != null ? this.store.getTicket(s.ticketId) : undefined;
    const ctx: ToolCtx = { team: this, sessionId: s.id, character: s.character, role: s.role, projectId: p.id, ticketId: ticket?.id ?? null };
    const roster = this.roster(p.id).filter((r) => r.name !== s.character || !ticket || r.ticket !== `#${ticket.id} "${ticket.title}"`);
    const prompt = buildSystemPrompt({ character: ch, role: s.role, project: p, ticket, devs, roster });
    const mcpServers = { crew: crewServer(ctx) };
    if (s.role === 'lead') {
      return { cwd: p.path, systemPromptAppend: prompt, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers };
    }
    if (ticket?.worktree) {
      // A scratch folder outside the worktree, so quick checks never end up in the commit.
      const tmpDir = path.join(this.o.home, 'tmp', String(p.id), String(ticket.id));
      fs.mkdirSync(tmpDir, { recursive: true });
      const env: Record<string, string> = { PORT: String(ticket.port), CREWROOM_AGENT_BRANCH: ticket.branch!, TMPDIR: tmpDir };
      for (let i = 1; i <= 9; i++) env[`SWARM_PORT_${i}`] = String(ticket.port! + i);
      return {
        cwd: ticket.worktree,
        systemPromptAppend: prompt,
        permissionMode: 'acceptEdits',
        sandbox: devSandbox({ worktree: ticket.worktree, tmpDir, gitDir: path.join(p.path, '.git') }),
        additionalDirectories: [tmpDir],
        preCheck: (tool, input) => (tool === 'Bash' ? deniedGitCommand(String(input.command ?? '')) : null),
        env,
        mcpServers,
      };
    }
    // A plain chat session (no ticket): Stage 1 behaviour, no crew tools.
    return { cwd: s.cwd ?? p.path, systemPromptAppend: ch.personality };
  }

  private async dispatch(projectId: number): Promise<void> {
    const p = this.store.getProject(projectId);
    if (!p?.defaultBranch) return;
    let tickets = this.store.listTickets(projectId);
    const merged = new Set(tickets.filter((t) => t.status === 'merged').map((t) => t.id));
    for (const t of tickets.filter((x) => x.status === 'approved')) {
      tickets = this.store.listTickets(projectId);
      if (tickets.filter((x) => x.status === 'in_progress').length >= p.maxConcurrent) return;
      if (!t.dependsOn.every((dep) => merged.has(dep))) continue;
      await this.startTicket(p, t, tickets);
    }
  }

  private async startTicket(p: Project, t: Ticket, tickets: Ticket[]): Promise<void> {
    const used = new Set(tickets.filter((x) => x.port != null && ACTIVE.includes(x.status)).map((x) => (x.port! - PORT_BASE) / PORT_STEP));
    let slot = 0;
    while (used.has(slot) && slot < MAX_SLOTS) slot++;
    const port = PORT_BASE + slot * PORT_STEP;
    const branch = `swarm/${t.id}-${slug(t.title)}`;
    const worktree = path.join(this.o.home, 'worktrees', String(p.id), String(t.id));
    try {
      await this.lock(p.id).run(() => createWorktree(p.path, worktree, branch, p.defaultBranch!));
    } catch (e) {
      this.emit('ticket', this.store.updateTicket(t.id, { status: 'blocked', notes: `Could not create the worktree: ${(e as Error).message}` }));
      return;
    }
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_progress', branch, worktree, port }));
    try {
      this.mgr.start({
        projectId: p.id, character: t.assignee, role: 'dev', ticketId: t.id, cwd: worktree, title: `#${t.id} ${t.title}`,
        prompt: `Start ticket #${t.id}: ${t.title}`,
      });
    } catch (e) {
      this.emit('ticket', this.store.updateTicket(t.id, { status: 'blocked', notes: `Could not start ${t.assignee}: ${(e as Error).message}` }));
    }
  }

  private roster(projectId: number) {
    return this.store
      .listTickets(projectId)
      .filter((t) => ACTIVE.includes(t.status))
      .map((t) => ({ name: t.assignee, ticket: `#${t.id} "${t.title}"`, status: t.status }));
  }

  private setStatus(id: number, status: Ticket['status']): Ticket {
    const t = this.store.updateTicket(id, { status });
    this.emit('ticket', t);
    return t;
  }

  private planned(id: number): Ticket {
    const t = this.ticket(id);
    if (t.status !== 'planned') throw new Error('You can change only planned tickets (before the plan is approved).');
    return t;
  }

  private ticket(id: number): Ticket {
    const t = this.store.getTicket(id);
    if (!t) throw new Error(`No ticket #${id}.`);
    return t;
  }

  private project(id: number): Project {
    const p = this.store.getProject(id);
    if (!p) throw new Error(`No project #${id}.`);
    return p;
  }

  private lock(projectId: number): GitLock {
    let l = this.locks.get(projectId);
    if (!l) this.locks.set(projectId, (l = new GitLock()));
    return l;
  }
}
