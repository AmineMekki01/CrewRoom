import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { loadCharacters } from './characters';
import { GitLock, MergeConflictError, addedDiff, addedSinceMerge, branchStatus, createDetachedWorktree, createWorktree, diffSize, fetchBranch, installHooks, mergeBranch, removeWorktree, setupRepo, shareNodeModules } from '../workspace/git';
import { Playbook, SECTIONS } from '../memory/playbook';
import { isMobileProject } from '../workspace/native';
import { covers, ruleFor, type RuleDraft } from '../safety/rules';
import { scanDiff } from '../safety/secretScan';
import { basePackages, checkPackages, newPackages, type FetchJson } from '../safety/deps';
import { IosRunner } from '../workspace/simulator';
import { addTurns, turnsBySession } from './cost';
import { BUSY, waitsFor } from '../../shared/parallel';
import { crewroomSecrets } from '../safety/secrets';
import { MAX_AGENTS, busyCount, busyEverywhere, home } from './home';
import { packagesNote } from '../../shared/review';
import { Memory } from '../memory/memory';
import { Meetings } from './meeting';
import { changedFiles, findOverlaps } from './overlap';
import type { CrewMcpHttp } from './crewMcpHttp';
import type { Complete } from '../memory/noteWriter';
import { Learning } from '../memory/learning';
import { Chats } from './chats';
import { Guards } from '../guards/guards';
import { BROADCAST, USER } from '../../shared/crew';
import { SessionSetups, agentCache } from '../agents/sessionSetup';
import { Pipeline, QA_PORT_OFFSET, REVIEW_PORT_OFFSET, qaWorktree, reviewWorktree, type DevDone, type Finding, type VerdictInput } from './pipeline';
import { type TeamPort, type ToolCtx } from './teamTools';
import { codeHost, type GitHub } from '../workspace/github';
import { AppRunner, checkScripts, detectDevCommand, freeOwnPort, runSandboxed } from '../workspace/apps';
import { findBrowser, type Browser } from '../workspace/browser';
import { evidenceDir, listProof, sweepProof } from '../workspace/evidence';
import type { SessionManager, SessionSetup } from '../agents/sessionManager';
import type { Store } from '../data/store';
import { appRepoOf, commentsOf, copyOf, prsOf, repoOf, reposOf, wantsProof } from '../../shared/repos';
import { MAX_RUNS_WITH, checkAppEnv, fillAppEnv, runsWith } from '../../shared/stack';
import type { Repo, RepoDraft, RepoSettings } from '../../shared/types';
import type { Decision, PackageCheck, PermissionRule, Safety, Testing, TicketSpend, HomeSummary } from '../../shared/types';
import type { Character, Feature, InboxItem, Meeting, MeetingOutcome, MemoryNote, Provider, Message, NoteKind, RecallResult, PermissionRequest, Project, Proposal, Session, StoredEvent, Ticket, TicketDraft } from '../../shared/types';

const PORT_BASE = 4100;
/** Ports per ticket: ten for its own app, tests and agents, then the repos its app runs with. */
const PORT_STEP = 20;
const STACK_PORT_OFFSET = 10;
const MAX_SLOTS = 50;
// Tickets holding a port and worktree.
const ACTIVE: Ticket['status'][] = ['in_progress', 'changes_needed', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge', 'blocked'];
/** Tickets with a branch whose work isn't merged yet. */
const OPEN_WORK: Ticket['status'][] = ['in_progress', 'changes_needed', 'blocked', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge'];
const ACCOUNTS_FULL = /^All (Claude|Codex) accounts are at their cap/;

const issueBody = (t: Ticket) =>
  `${t.spec}\n\n## Acceptance criteria\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}\n\n---\nTracked by Crewroom (ticket #${t.id}).`;

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'ticket';

type EditablePatch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee' | 'needsDesign' | 'needsNative' | 'repoId'>> & { /** The repos it changes, in merge order. */ repoIds?: number[] };

/**
 * The team orchestrator: plan runs, approval, the scheduler, worktrees and local merge.
 * Events: 'ticket' (Ticket), 'ticketDeleted' (id), 'project' (Project), 'message' (Message),
 * 'alert' ({ projectId, text, sessionIds }), 'inbox' (InboxItem, new or resolved), 'proposal' (Proposal).
 */
export class Team extends EventEmitter implements TeamPort {
  private locks = new Map<number, GitLock>();
  private ticks = new Map<number, Promise<void>>();
  /** The last thing each session said, to quote when a reviewer or QA stops without a verdict. */
  private lastSaid = new Map<number, string>();
  /** Reviewer app runs, as "<ticket>:<round>" (spec §21: the reviewer runs it; a restart asks for a new run). */
  readonly reviewerRan = new Set<string>();
  readonly ios: IosRunner;
  // ponytail: Improve runs live in memory; after an app restart their sessions resume from history without the run context.
  runs = new Map<number, {
    question: string; lead: string; helpers: string[]; sessionIds: number[];
    /** Helpers who sent the lead their ideas, and helper sessions that finished a turn. */
    sent: Set<string>; done: Set<number>;
  }>();

  readonly github: GitHub;
  readonly apps: AppRunner;

  readonly pipeline: Pipeline;
  readonly learning: Learning;
  readonly chats: Chats;
  private readonly guards: Guards;
  private readonly setups: SessionSetups;

  /** Playwright MCP's browser; each session gets its own profile (spec §14). ponytail: found once per app run, restart after installing one. */
  readonly browser: Browser | null;
  /** Long-term memory (spec §10, §22). */
  readonly memory: Memory;
  /** Meetings (spec §26). */
  readonly meetings: Meetings;
  /** How the crew works on each project, kept by the crew. */
  readonly playbook: Playbook;

  constructor(public store: Store, readonly mgr: SessionManager, private o: { home: string; charactersDir: string; github?: GitHub; apps?: AppRunner; browser?: Browser | null; memory?: Memory; complete?: Complete; crewMcp?: CrewMcpHttp; /** First ticket port (tests use their own range). */ portBase?: number; /** The iPhone Simulator for QA's phone checks. */ ios?: IosRunner; /** npm lookups for new packages (tests use a fake). */ npm?: FetchJson; /** Between agents resumed after a restart. */ resumeGapMs?: number }) {
    super();
    this.ios = o.ios ?? new IosRunner({ home: o.home });
    this.github = o.github ?? codeHost();
    this.apps = o.apps ?? new AppRunner(path.join(o.home, 'apps.json'));
    this.browser = o.browser === undefined ? findBrowser() : o.browser;
    this.pipeline = new Pipeline(this, { home: o.home });
    this.learning = new Learning(this, o.complete);
    this.chats = new Chats(this, path.join(o.home, 'chief'));
    this.guards = new Guards(this);
    this.setups = new SessionSetups(this, { home: o.home, crewMcp: o.crewMcp });
    this.memory = o.memory ?? new Memory(store.db, null);
    // The playbook's Start command is what start_app runs (kept on the repo for the places that read it).
    this.playbook = new Playbook(store.db, (_projectId, command, repoId) => this.emit('project', this.store.updateRepo(repoId, { startCommand: command })));
    this.meetings = new Meetings(this);
    this.meetings.on('auto-ended', (m: Meeting) => {
      this.addItem({ projectId: m.projectId, kind: 'meeting', meetingId: m.id, text: `"${m.title}" wrapped up after 3 hours with no messages. ${m.host} wrote the outcome: keep what you want from it.` });
    });
    this.meetings.on('summary', (x: { meeting: Meeting; text: string }) => {
      this.emit('message', this.store.addMessage({ projectId: x.meeting.projectId, from: x.meeting.host, to: USER, text: x.text }));
    });
    mgr.on('event', (se: StoredEvent) => {
      if (se.event.kind === 'turn_done') this.memory.queueIndex(se.sessionId);
      this.watch(se);
    });
    // Spec §23: one alert per project while sessions wait for an account with room; cleared when work resumes.
    mgr.on('accounts-full', (x: { projectId: number; resetsAt: number | null; tool?: Provider }) => {
      const head = `All ${x.tool === 'codex' ? 'Codex' : 'Claude'} accounts are at their cap`;
      if (this.store.openInbox(x.projectId).some((i) => i.text.startsWith(head))) return;
      const at = x.resetsAt ? ` The first resets at ${new Date(x.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '';
      this.addItem({ projectId: x.projectId, kind: 'alert', text: `${head}.${at}` });
    });
    mgr.on('session-gone', (x: { projectId: number; sessionId: number; character: string; text: string }) => {
      const s = this.store.getSession(x.sessionId);
      this.addItem({ projectId: x.projectId, kind: 'alert', sessionIds: [x.sessionId], ticketId: s?.ticketId ?? null, text: `${x.character}'s session can't open: ${x.text}` });
    });
    mgr.on('accounts-missing', (x: { projectId: number; sessionId: number; text: string }) => {
      const s = this.store.getSession(x.sessionId);
      this.addItem({ projectId: x.projectId, kind: 'alert', sessionIds: [x.sessionId], ticketId: s?.ticketId ?? null, text: `${s?.character ?? 'An agent'} can't start: ${x.text}` });
    });
    mgr.on('accounts-free', (x: { projectId: number }) => {
      for (const i of this.store.openInbox(x.projectId)) if (ACCOUNTS_FULL.test(i.text)) this.dismiss(i.id);
      void this.tick(x.projectId); // tickets held back while accounts were full can start
    });
    mgr.on('room-for-held', (x: { projectId: number }) => {
      if (!this.store.listSessions(x.projectId).some((s) => s.status === 'waiting')) {
        for (const i of this.store.openInbox(x.projectId)) if (ACCOUNTS_FULL.test(i.text)) this.dismiss(i.id);
      }
      void this.tick(x.projectId);
    });
    mgr.on('permission', (r: PermissionRequest) => {
      const s = this.store.getSession(r.sessionId);
      if (!s) return;
      const i = (r.input ?? {}) as Record<string, unknown>;
      const rule = ruleFor(r.toolName, i);
      // Covered by one of the user's "Always" answers: allowed without asking (the decision is in the session's log).
      if (rule && this.store.listRules(s.projectId).some((x) => covers(x, rule))) { this.mgr.resolvePermission(r.requestId, 'allow', 'rule'); return; }
      // Hands-off: any website is fine (secrets and files outside the project stay blocked by the sandbox).
      if (rule?.kind === 'host' && (s.role === 'dev' || s.role === 'qa') && this.project(s.projectId).safety === 'handsoff') { this.mgr.resolvePermission(r.requestId, 'allow', 'level'); return; }
      if (rule) this.askedRules.set(r.requestId, { projectId: s.projectId, rule });
      const what = String(i.command ?? i.file_path ?? i.path ?? i.url ?? '').split('\n')[0].slice(0, 160);
      const text = rule?.kind === 'host' ? `${s.character} wants to reach ${rule.value}` : `${s.character} wants to use ${r.toolName}${what ? `: ${what}` : ''}`;
      this.addItem({ projectId: s.projectId, kind: 'permission', sessionIds: [s.id], ticketId: s.ticketId, requestId: r.requestId, text,
        options: rule ? [`Always allow: ${rule.label}`] : undefined });
    });
    // The user wrote to a paused agent: that is their answer, so its stuck item is done.
    mgr.on('released', (sessionId: number) => {
      this.guards.forgetStuck(sessionId, { release: false });
      this.resolveWhere((i) => i.kind === 'stuck' && i.sessionIds.includes(sessionId));
    });
    mgr.on('permissionResolved', (requestId: string) => { this.askedRules.delete(requestId); this.resolveWhere((i) => i.requestId === requestId); });
    this.clearStalePermissions(); // at startup no agent waits yet: cards from before are dead
  }

  /** Permission cards no agent waits on (left from before Crewroom restarted): nothing can answer them now. */
  clearStalePermissions(): void {
    const waiting = new Set(this.mgr.pendingPermissions().map((p) => p.requestId));
    this.resolveWhere((i) => i.kind === 'permission' && !waiting.has(i.requestId ?? ''));
  }

  /** Open inbox items for a project, newest first. */
  inbox(projectId: number): InboxItem[] {
    return this.store.openInbox(projectId);
  }

  /** Home: every project at a glance, with what waits on the user in each. */
  home(now = Date.now()): HomeSummary {
    return home(this.store, this.maxAgents(), now);
  }

  /** "Agents at once, all projects": tickets with an agent at work, counted over every project. */
  maxAgents(): number {
    return Number(this.store.getSetting('max_agents')) || MAX_AGENTS;
  }

  setMaxAgents(n: number): number {
    const max = Math.min(24, Math.max(1, Math.round(n) || 1));
    this.store.setSetting('max_agents', String(max));
    for (const p of this.store.listProjects()) void this.tick(p.id, false); // a higher cap lets waiting tickets start
    return max;
  }

  /** ask_human: a question for the user's inbox. Non-blocking: the answer arrives later as a message. */
  askHuman(projectId: number, sessionId: number, from: string, text: string, options?: string[]): number {
    const s = this.store.getSession(sessionId);
    return this.addItem({ projectId, kind: 'question', sessionIds: [sessionId], ticketId: s?.ticketId ?? null, text: `${from} asks: ${text}`, options }).id;
  }

  /** The user's answer to a question: resolves it and wakes the asker with the answer. */
  answer(itemId: number, answer: string): void {
    const item = this.store.getInbox(itemId);
    if (!item || item.resolvedAt) return;
    this.emit('inbox', this.store.resolveInbox(itemId, answer));
    if (item.kind === 'stuck') return this.guards.unstick(item, answer);
    const s = this.store.getSession(item.sessionIds[0]);
    if (!s) return;
    const question = item.text.replace(/^\w+ asks: /, '');
    this.emit('message', this.store.addMessage({ projectId: item.projectId, ticketId: item.ticketId, from: USER, to: s.character, text: answer }));
    this.mgr.deliver(s.id, USER, `Answer to your question "${question}": ${answer}`, { wake: true });
  }

  dismiss(itemId: number): void {
    const item = this.store.getInbox(itemId);
    if (!item || item.resolvedAt) return;
    this.emit('inbox', this.store.resolveInbox(itemId));
    // A dev waits for its answer before handing in: tell it there won't be one.
    const s = item.kind === 'question' ? this.store.getSession(item.sessionIds[0]) : undefined;
    if (s) this.mgr.deliver(s.id, USER, "I didn't answer your question: go with the option you recommended, and say so in what you hand in.", { wake: true });
  }

  /** Requests waiting for the user that an "Always" answer could cover, by request id. */
  private askedRules = new Map<string, { projectId: number; rule: RuleDraft }>();

  /** "Always for this project": allow this request, keep the rule, and allow the waiting requests it covers. */
  allowAlways(requestId: string): void {
    const asked = this.askedRules.get(requestId);
    if (!asked) { this.mgr.resolvePermission(requestId, 'allow'); return; }
    this.store.addRule(asked.projectId, asked.rule.kind, asked.rule.value);
    for (const [rid, x] of [...this.askedRules]) {
      if (x.projectId !== asked.projectId || !covers(asked.rule, x.rule)) continue;
      this.askedRules.delete(rid);
      this.mgr.resolvePermission(rid, 'allow');
    }
  }

  setSafety(projectId: number, safety: Safety): Project {
    const project = this.store.updateProject(projectId, { safety });
    this.emit('project', project);
    return project;
  }

  /** The last answers to permission requests: what, who, and whether you, a rule or the level decided. */
  recentDecisions(projectId: number, limit = 20): Decision[] {
    return this.store.permissionAnswers(projectId, limit).map((r) => {
      const e = JSON.parse(r.payload) as { toolName: string; input: Record<string, unknown>; decision: 'allow' | 'deny'; by?: 'rule' | 'level' };
      const i = e.input ?? {};
      const what = ruleFor(e.toolName, i)?.label ?? `${e.toolName}: ${String(i.command ?? i.file_path ?? i.path ?? i.url ?? '').split('\n')[0].slice(0, 120)}`;
      const decision = e.decision === 'deny' ? 'denied by you' : e.by === 'rule' ? 'allowed by your rule' : e.by === 'level' ? 'allowed (Hands-off)' : 'allowed by you';
      return { at: r.at, character: r.character, what, decision };
    });
  }

  rules(projectId: number): PermissionRule[] {
    return this.store.listRules(projectId);
  }

  removeRule(id: number): void {
    this.store.removeRule(id);
  }

  /** Resume agents paused by the loop guard. */
  resume(itemId: number): void {
    const item = this.store.getInbox(itemId);
    if (!item || item.resolvedAt) return;
    this.emit('inbox', this.store.resolveInbox(itemId));
    for (const id of item.sessionIds) {
      this.mgr.send(id, 'Continue. Make the decision you need yourself and get back to the work; message teammates only when necessary.');
    }
  }

  /**
   * Sends a message from an agent (or the user, as 'you') to a character, 'all' or 'you'.
   * Direct messages wake an idle recipient only when it has active work; 'all' reaches live sessions only.
   */
  sendMessage(projectId: number, from: string, to: string, text: string, ticketId?: number): Message {
    const names = this.characters().map((c) => c.name);
    if (to !== USER && to !== BROADCAST && !names.includes(to)) throw new Error(`no character named ${to}. Team: ${names.join(', ')}.`);
    const key = this.guards.checkPair(projectId, from, to);
    const run = this.runs.get(projectId);
    if (run && to === run.lead && run.helpers.includes(from)) run.sent.add(from);
    const m = this.store.addMessage({ projectId, ticketId, from, to, text });
    // Count before delivering: the message that trips the loop guard is kept in the chat but not delivered.
    if (key && this.guards.countChatter(projectId, key, from, to, ticketId)) {
      const held = this.store.getMessage(m.id)!;
      this.emit('message', held);
      return held;
    }
    const delivered: number[] = [];
    if (to === BROADCAST) {
      for (const s of this.store.listSessions(projectId)) {
        if (s.character === from || s.role === 'chat' || s.role === 'meeting') continue;
        // Not running but still on a ticket (closed at its cap between turns): it gets it when it next runs.
        const live = this.mgr.isLive(s.id);
        if (!live && !this.hasActiveWork(s)) continue;
        this.mgr.deliver(s.id, from, text, { wake: false, later: !live });
        delivered.push(s.id);
      }
    } else if (to !== USER) {
      const s = this.sessionOf(projectId, to, ticketId);
      if (s) {
        const wake = this.hasActiveWork(s);
        if (wake || this.mgr.isLive(s.id)) {
          this.mgr.deliver(s.id, from, text, { wake });
          delivered.push(s.id);
        }
      }
    }
    if (delivered.length && to !== BROADCAST) this.store.markRead([m.id]);
    const stored = this.store.getMessage(m.id)!;
    this.emit('message', stored);
    return stored;
  }

  /**
   * The user writing to an agent from the team chat. Nudge: delivered at its next step (waking it if idle).
   * Redirect: interrupt now, then send.
   */
  /**
   * The user writing to a character from Team chat (spec §25): to their chat, or with `target` to one of their work
   * sessions on purpose. Their answer to it comes back into Team chat.
   */
  async userMessage(projectId: number, to: string, text: string, mode: 'nudge' | 'redirect', target?: { sessionId: number }): Promise<Message> {
    const s = target ? this.store.getSession(target.sessionId) : this.chats.chatFor(projectId, to);
    if (!s || s.projectId !== projectId || s.character !== to) throw new Error(`${to} has no such session in this project.`);
    this.awaitingReply.set(s.id, { skip: s.status === 'running' ? 1 : 0, at: Date.now() });
    const m = this.store.addMessage({ projectId, ticketId: s.ticketId, from: USER, to, text });
    this.store.markRead([m.id]);
    const stored = this.store.getMessage(m.id)!;
    this.emit('message', stored);
    if (mode === 'redirect') await this.mgr.stop(s.id);
    this.mgr.send(s.id, text);
    return stored;
  }

  /** Unread direct messages for a character; reading marks them read. */
  readMessages(projectId: number, name: string): Message[] {
    const unread = this.store.unreadFor(projectId, name);
    this.store.markRead(unread.map((m) => m.id));
    return unread;
  }

  characters(): Character[] {
    return loadCharacters(this.o.charactersDir).characters;
  }

  /** Makes each of the project's repos ready: a first commit if it has none, its branch and GitHub repo recorded, the guard hooks installed. */
  async setupProject(projectId: number): Promise<{ project: Project; hookNote?: string }> {
    const notes: string[] = [];
    for (const repo of this.project(projectId).repos) {
      const note = await this.setupOneRepo(projectId, repo);
      if (note) notes.push(note);
    }
    return { project: this.project(projectId), hookNote: notes.join(' ') || undefined };
  }

  private setupOneRepo(projectId: number, repo: Repo): Promise<string | undefined> {
    return this.lock(projectId).run(async () => {
      const branch = await setupRepo(repo.path);
      const hooks = await installHooks(repo.path);
      const at = await this.github.repoOf(repo.path);
      this.emit('project', this.store.updateRepo(repo.id, { defaultBranch: branch, githubRepo: at?.repo ?? null, host: at?.host ?? null }));
      this.adoptStartCommand(projectId, repo);
      return hooks.note;
    });
  }

  /** Adds a repo to a project and makes it ready like the others. */
  async addRepo(projectId: number, r: RepoDraft): Promise<Project> {
    const p = this.store.addRepo(projectId, r);
    await this.setupOneRepo(projectId, p.repos.find((x) => x.path === r.path)!);
    return this.project(projectId);
  }

  /** What the user sets on a repo. Agents have no way to call this: Crewroom runs the setup script and the checks itself. */
  updateRepo(repoId: number, patch: RepoSettings): Project {
    const lines = (xs: string[]) => xs.map((x) => x.trim()).filter(Boolean);
    const copyFiles = patch.copyFiles && lines(patch.copyFiles);
    for (const f of copyFiles ?? []) {
      if (path.isAbsolute(f) || f.split(/[\\/]/).includes('..')) throw new Error(`"${f}": files to copy are paths inside the repo (like .env.local or config/dev.json).`);
    }
    const before = this.store.listProjects().find((x) => x.repos.some((r) => r.id === repoId));
    const repos = before?.repos ?? [];
    const appEnv = patch.appEnv && lines(patch.appEnv);
    if (appEnv) checkAppEnv(appEnv, repos);
    for (const id of patch.runsWith ?? []) {
      if (id === repoId) throw new Error('A repo can\'t run with itself.');
      if (!repos.some((r) => r.id === id)) throw new Error('That repo is not in this project.');
    }
    if ((patch.runsWith?.length ?? 0) > MAX_RUNS_WITH) throw new Error(`An app runs with up to ${MAX_RUNS_WITH} other repos.`);
    const p = this.store.updateRepo(repoId, {
      ...(appEnv ? { appEnv } : {}), ...(patch.runsWith ? { runsWith: patch.runsWith } : {}),
      ...(patch.name != null ? { name: patch.name.trim() } : {}), ...(patch.kind ? { kind: patch.kind } : {}),
      ...(copyFiles ? { copyFiles } : {}), ...(patch.checks ? { checks: lines(patch.checks) } : {}),
      ...(patch.setupCommand !== undefined ? { setupCommand: patch.setupCommand?.trim() || null } : {}),
      ...(patch.mergingDeploys != null ? { mergingDeploys: patch.mergingDeploys } : {}),
    });
    this.emit('project', p);
    return p;
  }

  /**
   * @internal Makes a fresh copy of a repo (a ticket's worktree, the reviewer's or QA's copy) ready: the ignored
   * files the user listed are copied from their checkout, then the repo's setup script runs in the app sandbox.
   * Throws with the script's output when it fails.
   */
  async prepareCopy(t: Ticket, repo: Repo, dir: string): Promise<void> {
    for (const f of repo.copyFiles) {
      const from = path.join(repo.path, f);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(dir, f), { recursive: true });
    }
    if (!repo.setupCommand) return;
    const cache = agentCache(this.o.home);
    const r = await runSandboxed({
      cwd: dir, command: repo.setupCommand, timeoutMs: 10 * 60_000,
      writable: [path.join(this.o.home, 'tmp', String(t.projectId)), cache], hidden: crewroomSecrets(this.o.home),
      env: { npm_config_cache: path.join(cache, 'npm'), PLAYWRIGHT_BROWSERS_PATH: path.join(cache, 'ms-playwright') },
    });
    if (r.code !== 0 || r.timedOut) {
      throw new Error(`the setup script failed (${r.timedOut ? 'stopped after 10 minutes' : `exit ${r.code}`}): ${repo.setupCommand}\n${r.output.trim().split('\n').slice(-30).join('\n')}\nFix the script in Project settings (Repos), then retry.`);
    }
  }

  removeRepo(repoId: number): Project {
    const p = this.store.removeRepo(repoId);
    this.emit('project', p);
    this.emit('playbook', p.id);
    return p;
  }

  /** Improve: the lead and up to 3 helpers explore the app and propose ranked features for the user to pick. */
  startImprove(projectId: number, lead: string, helpers: string[], question: string): { lead: Session; helpers: Session[] } {
    if (helpers.length > 3) throw new Error('Pick up to 3 helpers.');
    this.project(projectId);
    const run = { question: question.trim(), lead, helpers, sessionIds: [] as number[], sent: new Set<string>(), done: new Set<number>() };
    this.runs.set(projectId, run);
    const title = `Improve: ${run.question.split('\n')[0].slice(0, 45)}`;
    const leadSession = this.mgr.start({ projectId, character: lead, role: 'ideator', title, prompt: `The user asks: ${run.question}` });
    run.sessionIds.push(leadSession.id);
    const helperSessions = helpers.map((h) => {
      const s = this.mgr.start({ projectId, character: h, role: 'helper', title, prompt: `Help ${lead} answer this question from the user: ${run.question}` });
      run.sessionIds.push(s.id);
      return s;
    });
    return { lead: leadSession, helpers: helperSessions };
  }

  /** The ideation lead's ranked proposal: stored for the user to pick from; the run's helpers are done. */
  proposeFeatures(projectId: number, sessionId: number, features: Feature[]): Proposal {
    const run = this.runs.get(projectId);
    if (run) {
      const waiting = run.sessionIds
        .map((id) => this.store.getSession(id)!)
        .filter((s) => s.role === 'helper' && !run.sent.has(s.character) && !run.done.has(s.id))
        .filter((s) => this.mgr.isLive(s.id) || s.status === 'running' || s.status === 'waiting') // crashed or closed: not coming
        .map((s) => s.character);
      if (waiting.length) {
        throw new Error(`${waiting.join(' and ')} ${waiting.length === 1 ? 'is' : 'are'} still exploring. Their ideas will arrive as messages: wait for them, then propose.`);
      }
    }
    const lead = this.store.getSession(sessionId)?.character ?? run?.lead ?? 'The lead';
    const p = this.store.addProposal({ projectId, question: run?.question ?? '', lead, features });
    for (const id of run?.sessionIds ?? []) if (id !== sessionId) this.mgr.close(id);
    this.runs.delete(projectId);
    this.emit('proposal', p);
    this.addItem({ projectId, kind: 'proposal', sessionIds: [sessionId],
      text: `${lead} proposed ${features.length} feature${features.length === 1 ? '' : 's'}. Pick the ones to build.` });
    return p;
  }

  listProposals(projectId: number): Proposal[] {
    return this.store.listProposals(projectId).filter((p) => p.status === 'open');
  }

  /** The picked features become the spec of a normal plan run with the same lead. */
  acceptProposal(proposalId: number, picked: number[], note?: string): Session {
    const p = this.store.getProposal(proposalId);
    if (!p || p.status !== 'open') throw new Error('This proposal is no longer open.');
    const chosen = picked.map((i) => p.features[i]).filter(Boolean);
    if (!chosen.length) throw new Error('Pick at least one feature.');
    const spec = [
      p.question ? `The user asked: ${p.question}\nThey picked these features to build:` : 'Build these features:',
      ...chosen.map((f, i) => `\n${i + 1}. ${f.title}\nProblem: ${f.problem}\nApproach: ${f.approach}\nEffort: ${f.effort}. Risks: ${f.risks}`),
      ...(note?.trim() ? [`\nNote from the user: ${note.trim()}`] : []),
    ].join('\n');
    this.emit('proposal', this.store.closeProposal(proposalId, 'accepted', picked));
    this.resolveWhere((i) => i.projectId === p.projectId && i.kind === 'proposal');
    return this.startPlan(p.projectId, p.lead, spec);
  }

  dismissProposal(proposalId: number): void {
    const p = this.store.getProposal(proposalId);
    if (!p || p.status !== 'open') return;
    this.emit('proposal', this.store.closeProposal(proposalId, 'dismissed'));
    this.resolveWhere((i) => i.projectId === p.projectId && i.kind === 'proposal');
  }

  startPlan(projectId: number, lead: string, spec: string): Session {
    if (this.project(projectId).repos.some((r) => !r.defaultBranch)) throw new Error('Set up git for this project first.');
    return this.mgr.start({
      projectId, character: lead, role: 'lead', title: `Plan: ${spec.trim().split('\n')[0].slice(0, 50)}`,
      prompt: `Plan this work for the team:\n\n${spec.trim()}`,
    });
  }

  /** The lead's plan. It replaces any earlier plan the user hasn't approved yet. */
  proposePlan(projectId: number, leadSessionId: number, drafts: TicketDraft[]): Ticket[] {
    // A new plan replaces the lead's previous one, never tickets proposed in a chat (spec §25). A plan that is
    // refused (an unknown dependency or repo) replaces nothing.
    const previous = this.store.listTickets(projectId).filter((t) => t.status === 'planned' && t.origin === 'plan');
    const made = this.store.createTickets(projectId, drafts);
    for (const t of previous) {
      this.store.deleteTicket(t.id);
      this.emit('ticketDeleted', t.id);
    }
    for (const t of made) this.emit('ticket', t);
    this.resolveWhere((i) => i.projectId === projectId && i.kind === 'plan');
    const lead = this.store.getSession(leadSessionId)?.character ?? 'The lead';
    this.addItem({ projectId, kind: 'plan', sessionIds: leadSessionId ? [leadSessionId] : [],
      text: `${lead} proposed ${made.length} ticket${made.length === 1 ? '' : 's'}. Review and approve the plan.` });
    return made;
  }

  /**
   * Approves the planned tickets, assigns each a reviewer and QA, and (GitHub projects) opens an issue per ticket
   * before dispatching. An issue failure doesn't hold the work up: the inbox says so.
   */
  async approvePlan(projectId: number): Promise<Ticket[]> {
    const planned = this.store.listTickets(projectId).filter((t) => t.status === 'planned');
    for (const t of planned) {
      this.store.updateTicket(t.id, { reviewer: this.pick('reviewer', t), qa: this.pick('qa', t) });
    }
    const approved = planned.map((t) => this.setStatus(t.id, 'approved'));
    this.resolveWhere((i) => i.projectId === projectId && i.kind === 'plan');
    const p = this.project(projectId);
    try {
      for (const t of approved) {
        const repo = repoOf(p, t);
        if (!repo.githubRepo) continue;
        const issue = await this.github.createIssue(repo.path, t.title, issueBody(t));
        this.emit('ticket', this.store.updateTicket(t.id, { issue }));
      }
    } catch (e) {
      this.addItem({ projectId, kind: 'alert', text: `Couldn't create GitHub issues: ${(e as Error).message}. The tickets run anyway.` });
    }
    void this.tick(projectId);
    return approved.map((t) => this.store.getTicket(t.id)!);
  }

  /**
   * At startup: projects set up before they could be (Stage 2) get their GitHub repo and app command detected. A
   * repo or command already stored is kept.
   */
  async refreshProjects(): Promise<void> {
    for (const p of this.store.listProjects()) for (const repo of p.repos) {
      if (!repo.defaultBranch || (repo.githubRepo && repo.startCommand)) continue;
      const at = repo.githubRepo ? null : await this.github.repoOf(repo.path);
      const githubRepo = repo.githubRepo ?? at?.repo ?? null;
      if (githubRepo !== repo.githubRepo) this.emit('project', this.store.updateRepo(repo.id, { githubRepo, host: at?.host ?? null }));
      if (!repo.startCommand) this.adoptStartCommand(p.id, repo);
      if (githubRepo && !repo.githubRepo) {
        // Tickets that were waiting for a local merge now go through the PR flow instead of getting stuck.
        for (const t of this.store.listTickets(p.id)) if (repoOf(p, t).id === repo.id && t.status === 'in_review' && !t.pr) await this.pipeline.devDone(t.id, { what: t.notes || t.title, howTested: '(built before the PR flow)' });
      }
    }
  }

  /** @internal Reviewer or QA for a ticket approved before those roles existed. */
  assignReviewers(t: Ticket): Ticket {
    if (t.reviewer && t.qa) return t;
    return this.store.updateTicket(t.id, { reviewer: t.reviewer ?? this.pick('reviewer', t), qa: t.qa ?? this.pick('qa', t) });
  }

  /** A start command found in a repo's files becomes its playbook page's Start command, unless it has one. */
  private adoptStartCommand(projectId: number, repo: Repo): void {
    const found = detectDevCommand(repo.path);
    if (!found || this.playbook.history(projectId, 'start', repo.id).length) return;
    try { this.playbook.update(projectId, 'start', found, 'Crewroom', 'Found in the project files', undefined, repo.id); this.emit('playbook', projectId); } catch { /* not a usable start command */ }
  }

  /**
   * A reviewer or QA for a ticket: someone with that role who didn't build it, with the fewest active tickets in that
   * role; ties by name. Null when nobody fits.
   */
  private pick(role: 'reviewer' | 'qa', t: Ticket): string | null {
    const load = (name: string) => this.store.listTickets(t.projectId)
      .filter((x) => x.status !== 'merged' && (role === 'reviewer' ? x.reviewer : x.qa) === name).length;
    const fits = this.characters().filter((c) => !c.unsupported && c.roles.includes(role) && c.name !== t.assignee).map((c) => c.name);
    return fits.sort((a, b) => load(a) - load(b) || a.localeCompare(b))[0] ?? null;
  }

  discardPlan(projectId: number): void {
    for (const t of this.store.listTickets(projectId)) if (t.status === 'planned' && t.origin === 'plan') this.deleteTicket(t.id);
    this.resolveWhere((i) => i.projectId === projectId && i.kind === 'plan');
  }

  editTicket(id: number, patch: EditablePatch): Ticket {
    const was = this.planned(id);
    const { repoId, repoIds, ...rest } = patch;
    const ids = repoIds ?? (repoId != null ? [repoId] : null);
    if (ids) {
      const now = this.store.setTicketRepos(id, ids);
      // Its files are named from the repo's folder in one repo, and start with the repo's name across several.
      const name = (rid: number | null) => this.project(was.projectId).repos.find((r) => r.id === rid)!.name;
      if (was.parts.length < 2 && now.parts.length > 1) this.store.updateTicket(id, { touches: was.touches?.map((f) => `${name(was.repoId)}/${f}`) });
      if (was.parts.length > 1 && now.parts.length < 2) this.store.updateTicket(id, { touches: was.touches?.filter((f) => f.startsWith(`${name(now.repoId)}/`)).map((f) => f.slice(name(now.repoId).length + 1)) });
    }
    const t = this.store.updateTicket(id, rest);
    this.emit('ticket', t);
    return t;
  }

  deleteTicket(id: number): void {
    const t = this.planned(id);
    this.store.deleteTicket(id);
    for (const o of this.store.listTickets(t.projectId)) this.emit('ticket', o);
    this.emit('ticketDeleted', id);
  }

  /** How QA tests the project: the web build, or also natively (phone apps only). */
  setTesting(projectId: number, testing: Testing): Project {
    const repos = this.project(projectId).repos;
    const repo = repos.find((r) => isMobileProject(r.path)) ?? repos[0];
    if (testing !== 'web' && !isMobileProject(repo.path)) throw new Error('Native testing is only for phone apps (React Native or Expo).');
    if (testing === 'android') throw new Error('Android phone checks are not yet available: use Web only or Web + iPhone for now.');
    const project = this.store.updateRepo(repo.id, { testing });
    this.emit('project', project);
    return project;
  }

  setMaxConcurrent(projectId: number, n: number): Project {
    const project = this.store.updateProject(projectId, { maxConcurrent: Math.min(8, Math.max(1, Math.round(n))) });
    this.emit('project', project);
    void this.tick(projectId);
    return project;
  }

  /** Called by a dev through update_ticket. in_review requires committed work on the ticket branch. */
  async setTicketStatus(ticketId: number, status: 'in_review' | 'blocked', notes: string, _by: string, done?: DevDone): Promise<Ticket> {
    const t = this.ticket(ticketId);
    if (t.status === status) return t; // repeated call: nothing new to tell the user
    if (status === 'in_review') {
      // A question the dev asked can change what it builds: review starts on the answered version, not before.
      const asked = this.store.openInbox(t.projectId).find((i) => i.kind === 'question' && i.ticketId === t.id &&
        i.sessionIds.some((id) => this.store.getSession(id)?.role === 'dev'));
      if (asked) throw new Error("you're waiting for the user's answer to your question: finish what doesn't depend on it, then end your turn. The answer wakes you; hand in after it.");
      const p = this.project(t.projectId);
      const repos = reposOf(p, t);
      // The repo whose rules decide the flow (PRs or a local merge) and whether a screenshot is asked for.
      const repo = appRepoOf(p, t);
      if (!t.worktree || repos.some((r) => !r.defaultBranch)) throw new Error('this ticket has no worktree');
      const dirOf = (r: Repo) => copyOf(t, t.worktree!, r);
      // A ticket across repos is told which repo a refusal is about, and its files are named from its folder.
      const said = (r: Repo, why: string) => (repos.length > 1 ? `${r.name}: ${why}` : why);
      const changed: Repo[] = [];
      if (repos.length > 1 && repo.githubRepo) await sweepProof(t.worktree, evidenceDir(this.o.home, t, 'dev'));
      for (const r of repos) {
        // Screenshots saved with a file name land in the worktree: move them to the proof folder before checking it's clean.
        if (repo.githubRepo) await sweepProof(dirOf(r), evidenceDir(this.o.home, t, 'dev'));
        const st = await branchStatus(dirOf(r), r.defaultBranch!, t.branch ?? undefined);
        if (st.midOperation) throw new Error(said(r, 'finish or abort the rebase or merge in progress first'));
        if (!st.onBranch) throw new Error(said(r, `your work is not on your branch ${t.branch}: check it out (git switch ${t.branch}) and bring your commits onto it`));
        if (st.dirty) throw new Error(said(r, 'commit your work first (uncommitted changes)'));
        // A repo whose PR already merged is out of the hand-in: nothing more is pushed there.
        const part = t.parts.find((x) => x.repoId === r.id);
        if (repos.length > 1 && part?.mergedAt) {
          if (await addedSinceMerge(r.path, t.id, t.branch!)) throw new Error(said(r, `PR #${part.pr} is already merged, so your new commits there would not ship. Take them out of your branch in ${r.name}/ (keep the change in a repo that is left, if it can live there). If ${r.name} really needs another change, hand in without it and say so in your notes: it needs its own ticket.`));
          continue;
        }
        if (st.ahead > 0) changed.push(r);
      }
      if (!changed.length) throw new Error('commit your work first (no commits on your branch)');
      // Never push a secret: the change's added lines are scanned first (the value is never repeated, here or to the user).
      const hits = (await Promise.all(changed.map(async (r) => scanDiff(await addedDiff(dirOf(r), r.defaultBranch!)).map((h) => ({ ...h, file: repos.length > 1 ? `${r.name}/${h.file}` : h.file }))))).flat();
      if (hits.length) {
        const where = hits.slice(0, 5).map((h) => `${h.file}:${h.line} (${h.kind})`).join(', ');
        this.addItem({ projectId: t.projectId, kind: 'alert', ticketId: t.id, sessionIds: [],
          text: `${t.assignee}'s change on #${t.id} looks like it has a secret: ${where}. Nothing was pushed; ${t.assignee} was told to remove it.` });
        throw new Error(`your change adds what looks like a secret: ${where}. Nothing was pushed. Remove it from the code and from your commits (read it from an environment variable or a .env file, which git ignores), then hand in again. If it's a harmless test value, add the comment "secret-scan: ignore" on that line.`);
      }
      // Kept once the work is accepted for review (a refused hand-in leaves nothing behind).
      const keep = async () => {
        const sizes = await Promise.all(changed.map((r) => diffSize(dirOf(r), r.defaultBranch!))).catch((e) => { console.error(`size of #${t.id} failed:`, e); return null; });
        const size = sizes && sizes.reduce((a, b) => ({ files: a.files + b.files, added: a.added + b.added, removed: a.removed + b.removed }));
        const packages = await this.checkNewPackages(t, changed).catch((e) => { console.error(`package check of #${t.id} failed:`, e); return null; });
        this.store.updateTicket(t.id, { size, packages, ...(done ? { handin: done } : {}) });
      };
      if (repo.githubRepo) {
        if (!done?.what?.trim() || !done.howTested?.trim()) throw new Error('say what changed (what) and how you tested it (how_tested), in a few lines each.');
        // Teammates' comments on the PR: each one gets the dev's answer, posted once the work is pushed.
        const asked = commentsOf(t);
        const missing = asked.filter((c) => !done!.replies?.some((r) => r.comment === c.n && r.reply?.trim()));
        if (missing.length) throw new Error(`answer every comment left on the PR: ${missing.length === asked.length ? 'none has a reply' : `no reply for ${missing.map((c) => c.n).join(', ')}`}. Pass replies to update_ticket: one { comment: <its number>, reply: <what you changed, or why you didn't> } each.`);
        // Spec §21: the dev proves it works, when proof is possible (an app command and a browser).
        if (wantsProof(repo) && this.browser) {
          if (t.appRound < t.round) throw new Error('Run the app first (start_app) and try your change in the browser.');
          if (!listProof(evidenceDir(this.o.home, t, 'dev')).some((x) => x.kind === 'image')) {
            throw new Error('Attach proof: take at least one screenshot of the feature working with browser_take_screenshot (no filename); for UI changes also record a short video (browser_start_video / browser_stop_video).');
          }
        }
        done.checks = await this.checkHandIn(t, changed, done);
        await keep();
        return this.pipeline.devDone(ticketId, done);
      }
      const checks = await this.checkHandIn(t, changed, done);
      if (checks) done = { what: '', howTested: '', ...done, checks };
      await keep();
    }
    const updated = this.store.updateTicket(ticketId, { status, notes });
    this.emit('ticket', updated);
    const s = this.store.sessionForTicket(ticketId);
    this.resolveTicketItems(ticketId);
    if (status === 'blocked') this.alertBlocked(updated);
    else this.addItem({ projectId: t.projectId, kind: 'review', sessionIds: s ? [s.id] : [], ticketId,
      text: [`#${t.id} "${t.title}" is ready to merge. Built by ${t.assignee}.`, updated.handin?.checks, packagesNote(updated.packages, this.project(t.projectId).safety)].filter(Boolean).join(' · ') });
    void this.tick(t.projectId);
    return updated;
  }

  /** Stage 2 local merge (no PRs yet): merge the branch in the project folder, then clean up and unblock. */
  async merge(ticketId: number): Promise<Ticket> {
    const t = this.ticket(ticketId);
    const p = this.project(t.projectId);
    const repo = repoOf(p, t);
    if (repo.githubRepo) return this.pipeline.merge(ticketId);
    if (t.status !== 'in_review') throw new Error('Only tickets waiting for review can be merged.');
    const merged = await this.lock(p.id).run(async () => {
      try {
        await mergeBranch(repo.path, t.branch!, repo.defaultBranch!);
      } catch (e) {
        if (e instanceof MergeConflictError) throw this.sendBackForConflict(t, p, e.files);
        throw e;
      }
      // The merge is done: record it before any cleanup, so a cleanup error can never undo it.
      const done = this.store.updateTicket(t.id, { status: 'merged', worktree: null, port: null });
      this.emit('ticket', done);
      this.resolveTicketItems(t.id);
      this.learning.afterMerge(t);
      const s = this.store.sessionForTicket(t.id);
      try {
        if (s) this.mgr.close(s.id);
        await removeWorktree(repo.path, t.worktree!, t.branch!);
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

  /**
   * Sessions the user just wrote to: the answer goes to Team chat too. `skip` = turns to let pass first (the session
   * was mid-turn: that turn ends before it reads the message). Dropped on an error or after 30 minutes.
   */
  /** Sessions whose next answer goes to Team chat (and to the chief, when it asked). Read by chats.ts. */
  awaitingReply = new Map<number, { skip: number; at: number; replyTo?: number }>();
  private replyText = new Map<number, string>();

  private overlapCache = new Map<number, { at: number; value: { ticketId: number; with: number; files: string[] }[] }>();

  /** Spec §25: open tickets whose branches change the same files (cached for a minute per project). */
  async overlaps(projectId: number, o: { fresh?: boolean } = {}): Promise<{ ticketId: number; with: number; files: string[] }[]> {
    const cached = this.overlapCache.get(projectId);
    if (!o.fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
    const p = this.project(projectId);
    const open = this.store.listTickets(projectId).filter((t) => t.branch && OPEN_WORK.includes(t.status));
    const changes = await Promise.all(open.flatMap((t) => reposOf(p, t).map(async (r) => ({ ticketId: t.id, repoId: r.id, files: await changedFiles(r.path, r.defaultBranch ?? 'main', t.branch!) }))));
    // The same path in two repos is two files: only tickets of one repo are compared.
    const value = p.repos.flatMap((r) => findOverlaps(changes.filter((c) => c.repoId === r.id)));
    this.overlapCache.set(projectId, { at: Date.now(), value });
    return value;
  }

  /**
   * Spec §26: what the user keeps from a meeting's outcome. Each item is applied once (recorded in `applied`):
   * planned tickets, a plan from the meeting, decisions as project notes, help requests into live work.
   */
  applyMeeting(meetingId: number, choice: { tickets: number[]; plan: boolean; decisions: boolean; help: number[] }): Meeting {
    const m = this.store.getMeeting(meetingId);
    if (!m?.outcome) throw new Error('This meeting has no outcome yet.');
    const o = m.outcome;
    const applied = new Set(m.applied);
    const failed: string[] = [];
    // Each item on its own: saved as soon as it's done, so a later failure never makes a retry repeat it.
    const once = (key: string, fn: () => void) => {
      if (applied.has(key)) return;
      try {
        fn();
        applied.add(key);
        this.store.updateMeeting(m.id, { applied: [...applied] });
      } catch (e) {
        failed.push(`${key}: ${(e as Error).message}`);
      }
    };
    for (const i of choice.tickets) {
      const a = o.actions[i];
      if (a) once(`ticket:${i}`, () => this.proposeTicket(m.projectId, m.host, { title: a.title, spec: `${a.detail}\n\n(From the meeting "${m.title}".)`, acceptance: [a.detail.split('\n')[0]], assignee: a.assignee }, 'meeting'));
    }
    if (choice.decisions) {
      once('decisions', () => { for (const d of o.decisions) this.memory.addNote({ scope: 'project', kind: 'decision', projectId: m.projectId, text: d.slice(0, 300), origin: 'meeting' }); });
    }
    for (const i of choice.help) {
      const a = o.actions[i];
      if (!a) continue;
      once(`help:${i}`, () => {
        const t = a.ticket != null ? this.store.getTicket(a.ticket) : undefined;
        // Only work that isn't in review or QA yet: a change now would skip the review (same rule as tell_ticket).
        const work = t && t.projectId === m.projectId && ['in_progress', 'changes_needed', 'blocked'].includes(t.status)
          ? this.store.listSessions(m.projectId).find((s) => s.ticketId === t.id && s.role === 'dev') : undefined;
        // Into the live work when there is some; otherwise it becomes a planned ticket for the helper.
        if (work) this.mgr.deliver(work.id, `the meeting "${m.title}"`, a.detail, { wake: true });
        else this.proposeTicket(m.projectId, m.host, { title: a.title, spec: a.detail, acceptance: [a.detail.split('\n')[0]], assignee: a.helper }, 'meeting');
      });
    }
    if (choice.plan) {
      once('plan', () => {
        const lead = this.characters().find((c) => c.name === m.host && c.roles.includes('lead'))?.name
          ?? this.characters().find((c) => c.roles.includes('lead') && !c.unsupported)?.name ?? m.host;
        const work = o.actions.filter((a) => a.kind === 'ticket').map((a) => `- ${a.title}: ${a.detail}`).join('\n');
        this.startPlan(m.projectId, lead, [`From the meeting "${m.title}":`, o.summary,
          o.decisions.length ? `Decisions:\n${o.decisions.map((d) => `- ${d}`).join('\n')}` : '', work ? `Work discussed:\n${work}` : ''].filter(Boolean).join('\n\n'));
      });
    }
    const done = this.store.updateMeeting(m.id, { applied: [...applied] });
    this.meetings.emit('meeting', done);
    if (failed.length) throw new Error(`Some items couldn't be kept (the rest were): ${failed.join('; ')}`);
    return done;
  }

  /** Spec §26: the host's end_meeting; only the host of that meeting, from its meeting session. */
  endMeeting(ctx: ToolCtx, outcome: MeetingOutcome): void {
    const s = this.store.getSession(ctx.sessionId);
    const m = s?.meetingId != null ? this.store.getMeeting(s.meetingId) : undefined;
    if (!m) throw new Error('this session is not in a meeting.');
    if (m.host !== ctx.character) throw new Error(`only the host (${m.host}) ends the meeting.`);
    if (m.status === 'ended') throw new Error('the meeting already ended.');
    this.meetings.end(m.id, outcome);
  }

  /** Spec §25: from a chat, one planned ticket next to any pending plan (nothing planned is replaced). */
  proposeTicket(projectId: number, from: string, d: { title: string; spec: string; acceptance: string[]; assignee?: string; touches?: string[]; repo?: string }, origin: 'chat' | 'meeting' = 'chat'): Ticket {
    if (!d.title?.trim()) throw new Error('give the ticket a title.');
    const acceptance = (d.acceptance ?? []).map((a) => a.trim()).filter(Boolean);
    if (!acceptance.length) throw new Error('list at least one acceptance criterion: how the user will know it works.');
    const devs = this.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    if (!devs.length) throw new Error('there is no dev to build it. Ask the user to add a character with the dev role.');
    const assignee = d.assignee && devs.includes(d.assignee) ? d.assignee : devs.includes(from) ? from : devs[0];
    // A meeting's outcome names no repo: its ticket lands in the first one, and the user can move it before approving.
    const repo = d.repo ?? (origin === 'meeting' ? this.project(projectId).repos[0].name : undefined);
    const [t] = this.store.createTickets(projectId, [{ key: origin, title: d.title.trim(), spec: d.spec.trim(), acceptance, dependsOn: [], assignee, touches: d.touches, repo }], origin);
    this.emit('ticket', t);
    this.addItem({ projectId, kind: 'plan', text: `${from} proposed a ticket: ${t.title}` });
    return t;
  }

  /**
   * An agent fixes the playbook. A section someone else changed since this session read it is refused with its new
   * text, so the agent merges. The user hears about every change in the Inbox (it goes into every later prompt).
   */
  updatePlaybook(ctx: ToolCtx, section: string, text: string, reason: string, repoName?: string): void {
    // One repo: its page is the whole playbook. Several: the repo named, else the repo of the agent's ticket, else the project page.
    const p = this.project(ctx.projectId);
    const several = p.repos.length > 1;
    const named = repoName ? p.repos.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase()) : undefined;
    if (several && repoName && !named) throw new Error(`no repo "${repoName}" in this project: ${p.repos.map((r) => r.name).join(' or ')}`);
    const ticket = ctx.ticketId != null ? this.store.getTicket(ctx.ticketId) : undefined;
    const repo = !several ? p.repos[0] : named ?? (ticket ? repoOf(p, ticket) : null);
    const key = !several ? section : `${repo ? repo.id : 'page'}:${section}`;
    const seen = ctx.playbookSeen;
    const rev = this.playbook.update(ctx.projectId, section, text, ctx.character, reason, seen ? (seen[key] ?? null) : undefined, repo?.id ?? null);
    if (seen) seen[key] = rev.id;
    if (rev.author !== ctx.character) return; // unchanged text: nothing new
    this.emit('playbook', ctx.projectId);
    const title = SECTIONS.find((s) => s.id === section)?.title ?? section;
    const where = !several ? "the playbook's" : repo ? `the ${repo.name} playbook's` : "the project playbook's";
    this.addItem({ projectId: ctx.projectId, kind: 'playbook', sessionIds: [ctx.sessionId], ticketId: ctx.ticketId, text: `${ctx.character} changed ${where} ${title}: ${reason.trim()}` });
  }

  /** Spec §23: a character on a ticket that isn't merged, or with a running session, can't be deleted. */
  characterBusy(name: string): boolean {
    return this.store.listProjects().some((p) =>
      this.store.listTickets(p.id).some((t) => t.status !== 'merged' && (t.assignee === name || t.reviewer === name || t.qa === name)) ||
      this.store.listSessions(p.id).some((s) => s.character === name && (s.status === 'running' || s.status === 'waiting')));
  }

  /** An agent's own note (spec §22): never at user scope; it may only correct notes it can see that aren't the user's. */
  remember(ctx: ToolCtx, i: { text: string; kind: Exclude<NoteKind, 'preference'>; scope: 'project' | 'me'; replaces?: number }): MemoryNote {
    // Notes go into every later prompt: one fact, short (same limit as the note writer).
    if (!i.text.trim() || i.text.trim().length > 300) throw new Error('keep a note to one fact, under 300 characters.');
    if (i.replaces != null) {
      const old = this.memory.getNote(i.replaces);
      if (!old || old.scope === 'user' || !this.memory.visible(old.id, ctx.projectId, ctx.character)) {
        throw new Error(`you can't change n${i.replaces}. Tell the user (ask_human) if it is wrong.`);
      }
      if (this.memory.yours(old.id)) throw new Error(`n${old.id} is the user's own note: you can't change it. Tell the user (ask_human) if it is wrong.`);
    }
    const events = this.store.listEvents(ctx.sessionId);
    const n = { scope: i.scope === 'me' ? 'character' as const : 'project' as const, kind: i.kind, text: i.text, projectId: ctx.projectId,
      character: ctx.character, ticketId: ctx.ticketId, sources: events.length ? [events[events.length - 1].id] : [], origin: 'agent' as const, author: ctx.character };
    const note = i.replaces != null ? this.memory.replaceNote(i.replaces, n) : this.memory.addNote(n);
    void this.memory.embedPending().catch(() => undefined);
    return note;
  }

  async recall(ctx: ToolCtx, query: string): Promise<RecallResult> {
    const r = await this.memory.search(query, { projectId: ctx.projectId, character: ctx.character });
    this.memory.recordUse(r.notes.map((n) => n.id), { sessionId: ctx.sessionId, ticketId: ctx.ticketId, how: 'recall' });
    return r;
  }

  history(ctx: ToolCtx, sessionId: number, from: number, to: number): string | null {
    const s = this.store.getSession(sessionId);
    return s && s.projectId === ctx.projectId ? this.memory.history(sessionId, from, to) : null;
  }

  /** Spec §9: a ticket that conflicts with main goes back to its dev to rebase, then comes back for review. */
  private sendBackForConflict(t: Ticket, p: Project, files: string[]): Error {
    const list = files.join(', ');
    const main = repoOf(p, t).defaultBranch;
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_progress', notes: `Sent back: conflicts with ${main} in ${list}.` }));
    this.resolveTicketItems(t.id);
    const s = this.store.sessionForTicket(t.id);
    if (s) {
      this.mgr.deliver(s.id, 'Crewroom', `${main} changed and your branch now conflicts with it in ${list}. ` +
        `Rebase your branch on ${main} (git rebase ${main}), resolve the conflicts keeping both features working, ` +
        'run your checks again, commit, then call update_ticket with in_review.', { wake: true });
    }
    return new Error(`${list} conflict${files.length === 1 ? 's' : ''} with ${main}, so the merge was undone. #${t.id} was sent back to ${t.assignee} to update the branch; it comes back to you when ready.`);
  }

  /**
   * A blocked ticket, tried again: a dev that blocked itself is woken with your note; a ticket that never started
   * goes back in the queue.
   */
  retryTicket(ticketId: number, note?: string): Ticket {
    const t = this.ticket(ticketId);
    if (t.status !== 'blocked') throw new Error('Only blocked tickets can be retried.');
    this.resolveTicketItems(t.id);
    const s = this.store.sessionForTicket(t.id);
    if (s && t.worktree && fs.existsSync(t.worktree)) {
      const updated = this.store.updateTicket(t.id, { status: 'in_progress', notes: '', failures: 0 });
      this.emit('ticket', updated);
      this.mgr.deliver(s.id, USER, `Please try again on your ticket.${note?.trim() ? ` ${note.trim()}` : ''} If something is still missing, block it again and say exactly what.`, { wake: true });
      return updated;
    }
    const updated = this.store.updateTicket(t.id, { status: 'approved', notes: '', worktree: null, branch: null, port: null, failures: 0 });
    this.emit('ticket', updated);
    void this.tick(t.projectId);
    return updated;
  }

  /** Gives up on a started ticket: ends its session, removes its worktree and branch, and frees its dependents. */
  async abandonTicket(ticketId: number): Promise<void> {
    const t = this.ticket(ticketId);
    if (t.status === 'planned' || t.status === 'merged') throw new Error('Delete planned tickets from the plan; merged tickets are done.');
    const p = this.project(t.projectId);
    await this.pipeline.teardown(t, p);
    this.resolveTicketItems(t.id);
    for (const x of prsOf(p, t)) if (!x.mergedAt) await this.github.closePr(x.repo.path, x.pr, 'Abandoned in Crewroom.').catch((e) => console.error('close PR:', e));
    if (t.issue) await this.github.closeIssue(repoOf(p, t).path, t.issue, 'Abandoned in Crewroom.').catch((e) => console.error('close issue:', e));
    this.store.deleteTicket(t.id);
    this.emit('ticketDeleted', t.id);
    for (const o of this.store.listTickets(p.id)) this.emit('ticket', o);
    void this.tick(p.id);
  }

  /** The scheduler: starts approved tickets whose dependencies are merged, up to the project's limit. */
  tick(projectId: number, others = true): Promise<void> {
    const next = (this.ticks.get(projectId) ?? Promise.resolve()).then(() => this.dispatch(projectId)).then(() => {
      // A ticket that left here may have freed room under the cap across projects: the others look again.
      if (!others) return;
      for (const p of this.store.listProjects()) {
        if (p.id !== projectId && this.store.listTickets(p.id).some((t) => t.status === 'approved')) void this.tick(p.id, false);
      }
    });
    this.ticks.set(projectId, next.catch(() => undefined));
    return next;
  }

  /** On startup: in-progress tickets keep their worktree; one whose folder is gone becomes blocked. */
  recover(): void {
    // Spec §23: "accounts full" alerts from before the restart are stale; waiting work is queued again below.
    for (const p of this.store.listProjects()) {
      for (const i of this.store.openInbox(p.id)) if (ACCOUNTS_FULL.test(i.text)) this.dismiss(i.id);
    }
    this.mgr.resumeWaiting();
    for (const p of this.store.listProjects()) {
      for (const t of this.store.listTickets(p.id)) {
        if (t.status === 'in_progress' && (!t.worktree || !fs.existsSync(t.worktree))) {
          this.blockTicket(t.id, 'worktree missing: the ticket folder was deleted');
        }
      }
    }
    // Permission requests die with the app; their items are stale after a restart.
    for (const i of this.store.openInbox()) if (i.kind === 'permission') this.store.resolveInbox(i.id);
  }

  /**
   * Agents that were working when Crewroom closed (quit, crash, the Mac turned off) continue in their own conversation,
   * a few seconds apart, when their step is still theirs. One Inbox note per project lists them, with Pause all.
   */
  resumeInterrupted(ids: number[]): void {
    if (this.store.getSetting('resumeOnOpen') === 'false') return;
    const STEP: Record<string, Ticket['status'][]> = { dev: ['in_progress', 'changes_needed'], reviewer: ['in_review'], qa: ['in_qa'], designer: ['in_design', 'in_design_check'] };
    const picked = ids.map((id) => this.store.getSession(id)).filter((s): s is Session => {
      if (!s || this.mgr.isParked(s.id)) return false; // waiting for an account: resumed when one has room
      if (s.role === 'lead') return true;
      const t = s.ticketId != null ? this.store.getTicket(s.ticketId) : undefined;
      // Still this agent's step, and this is its latest session on the ticket.
      return !!t && !!STEP[s.role]?.includes(t.status) && this.store.sessionForTicket(t.id, s.role)?.id === s.id;
    });
    const gap = this.o.resumeGapMs ?? 5000;
    picked.forEach((s, i) => setTimeout(() => {
      const text = s.role === 'lead'
        ? "Crewroom was closed while you were working. Pick up where you left off, and don't redo finished steps (if you already proposed the plan, you're done)."
        : "Crewroom was closed while you were working. Pick up where you left off: check git status and what you already did, and don't redo finished steps. Your app and the simulator were stopped: start them again if you need them.";
      try { this.mgr.deliver(s.id, 'Crewroom', text, { wake: true }); } catch (e) { console.error(`resuming session ${s.id} failed:`, e); }
    }, i * gap));
    for (const projectId of new Set(picked.map((s) => s.projectId))) {
      const mine = picked.filter((s) => s.projectId === projectId);
      const who = mine.map((s) => (s.ticketId != null ? `${s.character} on #${s.ticketId}` : `${s.character} (planning)`)).join(', ');
      this.addItem({ projectId, kind: 'resumed', sessionIds: mine.map((s) => s.id), ticketId: null,
        text: `Resumed ${mine.length} ${mine.length === 1 ? 'agent' : 'agents'} that ${mine.length === 1 ? 'was' : 'were'} working when Crewroom closed: ${who}.` });
    }
  }

  /** "Pause all" on the resumed note: stop those agents' turns (their work stays; write to them to continue). */
  async pauseResumed(itemId: number): Promise<void> {
    const item = this.store.getInbox(itemId);
    if (!item || item.resolvedAt) return;
    this.emit('inbox', this.store.resolveInbox(itemId));
    await Promise.all(item.sessionIds.map((id) => this.mgr.stop(id)));
  }

  /** @internal used by the pipeline */
  blockTicket(id: number, notes: string): void {
    this.guards.dropStuck(id);
    const t = this.store.updateTicket(id, { status: 'blocked', notes });
    this.emit('ticket', t);
    this.alertBlocked(t);
  }

  private alertBlocked(t: Ticket): void {
    const s = this.store.sessionForTicket(t.id);
    this.addItem({ projectId: t.projectId, kind: 'alert', sessionIds: s ? [s.id] : [], ticketId: t.id,
      text: `#${t.id} "${t.title}" is blocked: ${t.notes}` });
  }

  /** @internal used by the pipeline. A ticket's state changed: its open review and alert items no longer apply. */
  resolveTicketItems(ticketId: number): void {
    this.resolveWhere((i) => i.ticketId === ticketId && (i.kind === 'review' || i.kind === 'alert'));
    this.guards.dropStuck(ticketId);
  }

  /** @internal used by the pipeline */
  addItem(i: Parameters<Store['addInbox']>[0]): InboxItem {
    // The chief's home is hidden: its alerts and permission asks show in the chief's chat, not in an inbox nobody sees.
    if (this.chats.isHome(i.projectId)) return this.store.resolveInbox(this.store.addInbox(i).id);
    const item = this.store.addInbox(i);
    this.emit('inbox', item);
    return item;
  }

  resolveWhere(match: (i: InboxItem) => boolean): void {
    for (const i of this.store.openInbox()) if (match(i)) this.emit('inbox', this.store.resolveInbox(i.id));
  }

  submitVerdict(ctx: ToolCtx, v: VerdictInput): Promise<Ticket> {
    if (ctx.ticketId == null || (ctx.role !== 'reviewer' && ctx.role !== 'qa')) return Promise.reject(new Error('You have no ticket to review.'));
    return this.pipeline.verdict(ctx.ticketId, { sessionId: ctx.sessionId, character: ctx.character, role: ctx.role }, v);
  }

  /** Runs the caller's app: a dev from its worktree on the ticket's port, QA from its copy on port + 5. */
  async startApp(ctx: ToolCtx): Promise<{ url: string; also: { name: string; url: string }[] }> {
    const { key, cwd, folder, port, p, repo } = this.appFor(ctx);
    if (!repo.startCommand) throw new Error("the playbook has no Start command. Work out the one line that starts the app on $PORT and write it with update_playbook (section start); if you can't, ask the user (ask_human).");
    const t = this.store.getTicket(ctx.ticketId!)!;
    const stack = await this.startStack(t, p, repo, port, folder, { fresh: true });
    const { url } = await this.apps.start(key, { cwd, command: repo.startCommand, port, env: stack.env, sandbox: this.appSandbox(p.id, cwd), ownRoots: this.ticketFolders(ctx) });
    if (ctx.role === 'dev') this.store.updateTicket(t.id, { appRound: t.round }); // the dev ran its change in this round
    if (ctx.role === 'reviewer') this.reviewerRan.add(`${t.id}:${t.round}`);
    return { url, also: stack.also };
  }

  /** An app runs agent-editable code: sandboxed to its own copy and the ticket's scratch folders. */
  private appSandbox(projectId: number, cwd: string) {
    const npmCache = path.join(agentCache(this.o.home), 'npm');
    return { writable: [cwd, path.join(this.o.home, 'tmp', String(projectId)), npmCache], npmCache, hidden: crewroomSecrets(this.o.home) };
  }

  /** Where a ticket keeps its clean copy of a repo its app runs with. */
  private withDir(t: Ticket, r: Repo): string {
    return path.join(this.o.home, 'worktrees', String(t.projectId), `${t.id}-with-${r.name}`);
  }

  /**
   * What runs next to `repo`: the repos it runs with. Next to the app of a ticket across repos, also the ticket's
   * other repos that can be started (and what they run with), so the whole change runs together.
   */
  private alongside(t: Ticket, p: Project, repo: Repo): Repo[] {
    const own = repo.id === appRepoOf(p, t).id ? reposOf(p, t).filter((r) => r.startCommand) : [];
    const all = [...own, ...runsWith(p, repo), ...own.flatMap((r) => runsWith(p, r))].filter((r) => r.id !== repo.id);
    return [...new Map(all.map((r) => [r.id, r])).values()].slice(0, MAX_RUNS_WITH);
  }

  /** Which folder a repo started with a ticket's app runs from (a ticket's own repos run from the caller's copy). */
  private ranFrom = new Map<string, string>();

  /**
   * The repos `repo`'s app needs running, on ports of the ticket that are away from its own ten (the dev, the reviewer
   * and QA share them). A repo the ticket itself changes runs from the caller's copy of it (`folder`), started again
   * when `fresh`; any other is started once per ticket from a clean copy of its default branch. Returns what the app
   * is told (its "Env for the app", with where each repo runs filled in) and what else is running.
   */
  private async startStack(t: Ticket, p: Project, repo: Repo, ownPort: number, folder: string, o: { fresh?: boolean } = {}): Promise<{ env: Record<string, string>; also: { name: string; url: string; own: boolean }[] }> {
    const own = reposOf(p, t).filter((r) => r.id !== repo.id); // the ticket's own repos run from its change
    const others = this.alongside(t, p, repo);
    const at = (port: number) => ({ port, url: `http://localhost:${port}` });
    // A repo keeps one port for the whole ticket, whichever repo it is started next to.
    // ponytail: by its place in the project, so only a project's first ten repos can be started with an app.
    const portOf = (r: Repo) => {
      const i = p.repos.findIndex((x) => x.id === r.id);
      if (i >= PORT_STEP - STACK_PORT_OFFSET) throw new Error(`${r.name} can't be started with ${repo.name}: only a project's first ${PORT_STEP - STACK_PORT_OFFSET} repos can.`);
      return t.port! + STACK_PORT_OFFSET + i;
    };
    const where = new Map([[repo.name, at(ownPort)], ...others.map((r) => [r.name, at(portOf(r))] as const)]);
    const env = fillAppEnv(repo, where);
    for (const r of others) {
      const key = `${t.id}-with-${r.id}`;
      if (own.includes(r)) {
        const dir = copyOf(t, folder, r);
        if (this.apps.running(key) && this.ranFrom.get(key) === dir && !o.fresh) continue;
        if (!r.startCommand) throw new Error(`${repo.name} runs with ${r.name}, and ${r.name} has no Start command: write it with update_playbook (section start, repo "${r.name}").`);
        await this.apps.start(key, { cwd: dir, command: r.startCommand, port: where.get(r.name)!.port, env: fillAppEnv(r, where), sandbox: this.appSandbox(p.id, dir),
          // One left running from any of the ticket's folders (the dev's, before Crewroom restarted) is stopped, not in the way.
          ownRoots: [t.worktree!, qaWorktree(this.o.home, t), reviewWorktree(this.o.home, t)] });
        this.ranFrom.set(key, dir);
        continue;
      }
      if (this.apps.running(key)) continue;
      if (!r.startCommand) throw new Error(`${repo.name} runs with ${r.name}, and ${r.name} has no Start command: write it with update_playbook (section start, repo "${r.name}").`);
      const dir = this.withDir(t, r);
      if (!fs.existsSync(dir)) {
        await this.lock(p.id).run(async () => {
          let base = r.defaultBranch!;
          if (r.githubRepo) await fetchBranch(r.path, base).then(() => { base = `origin/${base}`; }, () => undefined);
          await createDetachedWorktree(r.path, dir, base);
        });
        await shareNodeModules(r.path, dir);
        await this.prepareCopy(t, r, dir);
      }
      await this.apps.start(key, { cwd: dir, command: r.startCommand, port: where.get(r.name)!.port, env: fillAppEnv(r, where), sandbox: this.appSandbox(p.id, dir), ownRoots: [dir] });
    }
    return { env, also: others.map((r) => ({ name: r.name, url: where.get(r.name)!.url, own: own.includes(r) })) };
  }

  /** @internal Stops what a ticket's apps ran with and removes those copies (the ticket is merged or given up). */
  async stopStack(t: Ticket, p: Project): Promise<void> {
    for (const r of p.repos) {
      this.apps.stop(`${t.id}-with-${r.id}`);
      this.ranFrom.delete(`${t.id}-with-${r.id}`);
      if (fs.existsSync(this.withDir(t, r))) await removeWorktree(r.path, this.withDir(t, r), '');
    }
  }

  /** New packages in the change, looked up on npm (anything odd shows on Ready to merge). */
  private async checkNewPackages(t: Ticket, repos: Repo[]): Promise<PackageCheck[] | null> {
    const all = await Promise.all(repos.map((r) => this.newPackagesIn(copyOf(t, t.worktree!, r), r.defaultBranch!)));
    return all.every((x) => x == null) ? null : all.flatMap((x) => x ?? []);
  }

  private async newPackagesIn(dir: string, base: string): Promise<PackageCheck[] | null> {
    const names = await newPackages(dir, base);
    if (!names.length) return null;
    const found = await checkPackages(names, await basePackages(dir, base), this.o.npm);
    return found; // what's odd shows on Ready to merge, where the user decides
  }

  /** Whether the caller gets the phone tools: QA, on a ticket marked for a phone check, in a project tested on iPhone. */
  nativeFor(ctx: ToolCtx): boolean {
    if (ctx.role !== 'qa' || ctx.ticketId == null) return false;
    const t = this.store.getTicket(ctx.ticketId);
    return !!t?.needsNative && appRepoOf(this.project(t.projectId), t).testing === 'ios';
  }

  private phone(ctx: ToolCtx) {
    if (!this.nativeFor(ctx)) throw new Error('phone checks are only for QA on a ticket marked for one, in a project tested on iPhone.');
    const { key, cwd, port } = this.appFor(ctx);
    return { key, cwd, port, proofDir: evidenceDir(this.o.home, this.store.getTicket(ctx.ticketId!)!, 'qa') };
  }

  /** Opens QA's running app (start_app) in the iPhone Simulator. */
  async startNative(ctx: ToolCtx): Promise<string> {
    const a = this.phone(ctx);
    if (!this.apps.running(a.key)) throw new Error('start your app first (start_app): the phone loads it from your server.');
    return this.ios.open(a.key, { port: a.port, projectDir: a.cwd, proofDir: a.proofDir });
  }

  runFlow(ctx: ToolCtx, flow: string): Promise<string> {
    const a = this.phone(ctx);
    return this.ios.flow(a.key, flow, a.proofDir);
  }

  nativeScreenshot(ctx: ToolCtx, name?: string): Promise<string> {
    const a = this.phone(ctx);
    return this.ios.screenshot(a.key, a.proofDir, name);
  }

  phoneAppearance(ctx: ToolCtx, mode: 'light' | 'dark'): Promise<string> {
    return this.ios.appearance(this.phone(ctx).key, mode);
  }

  stopNative(ctx: ToolCtx): void {
    if (ctx.ticketId != null) this.ios.release(`${ctx.ticketId}-qa`);
  }

  /** Folders with a run_tests going (one at a time each). */
  private testing = new Set<string>();

  /** A ticket's own folders: the dev worktree and the reviewer's and QA's copies. */
  private ticketFolders(ctx: ToolCtx): string[] {
    const t = this.store.getTicket(ctx.ticketId!)!;
    return [t.worktree!, qaWorktree(this.o.home, t), reviewWorktree(this.o.home, t)];
  }

  /** Spec §28: a package.json script, run by Crewroom in the caller's folder under the app sandbox (ports, browsers). */
  async runTests(ctx: ToolCtx, script: string, installBrowsers = false, repoName?: string): Promise<string> {
    if (!['dev', 'reviewer', 'qa'].includes(ctx.role)) throw new Error('only devs, reviewers and QA run tests.');
    const { key, cwd, folder, port, repo } = this.appFor(ctx, repoName);
    if (this.testing.has(key)) throw new Error('a run is already going in your folder; wait for its result.');
    this.testing.add(key);
    // The tests need the port, so the app stops for the run; one that was running is started again after it.
    const wasRunning = this.apps.running(key);
    try {
      const out = await this.runTestsIn(ctx, key, repo, folder, cwd, port, script, installBrowsers);
      if (!wasRunning) return out;
      const again = await this.startApp(ctx).then(({ url }) => `Your app was stopped for the run and started again at ${url}.`,
        (e) => `Your app was stopped for the run and didn't start again: ${(e as Error).message.split('\n')[0]} Call start_app.`);
      return `${out}\n\n${again}`;
    } finally {
      this.testing.delete(key);
    }
  }

  private async runTestsIn(ctx: ToolCtx, key: string, repo: Repo, folder: string, cwd: string, port: number, script: string, installBrowsers: boolean): Promise<string> {
    let scripts: Record<string, string> = {};
    try { scripts = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts ?? {}; } catch { /* no package.json */ }
    if (!/^[\w:.-]+$/.test(script) || !Object.hasOwn(scripts, script)) throw new Error(`no script "${script}" in package.json. Scripts: ${Object.keys(scripts).join(', ') || '(none)'}`);
    const r = await this.runScript({ projectId: ctx.projectId, ticketId: ctx.ticketId!, key, repo, folder, cwd, port, roots: this.ticketFolders(ctx), script, installBrowsers, timeoutMs: 10 * 60_000 });
    return `${r.head}\n\n${r.output.split('\n').slice(-150).join('\n')}`;
  }

  /** One package.json script under the app sandbox, on the folder's port (its app is stopped for the run). */
  private async runScript(o: { projectId: number; ticketId: number; key: string; /** The repo the script is in, and the caller's folder for the ticket. */ repo: Repo; folder: string; cwd: string; port: number; roots: string[]; script: string; /** A command of the repo's own, run as it is (script is then its name). */ command?: string; installBrowsers?: boolean; timeoutMs: number }) {
    this.apps.stop(o.key); // the tests start their own server on this port
    const busy = await freeOwnPort(o.port, o.roots);
    const cache = agentCache(this.o.home);
    const run = o.command ?? `npm run ${o.script}`;
    // Tests that call another repo get it running, and are told where it is, exactly as the app is.
    const t = this.store.getTicket(o.ticketId)!;
    const p = this.project(o.projectId);
    const stack = await this.startStack(t, p, o.repo, o.port, o.folder);
    const r = await runSandboxed({
      cwd: o.cwd, command: o.installBrowsers ? `npx playwright install chromium && ${run}` : run, timeoutMs: o.timeoutMs,
      writable: [path.join(this.o.home, 'tmp', String(o.projectId)), cache], hidden: crewroomSecrets(this.o.home),
      env: { ...stack.env, PORT: String(o.port), npm_config_cache: path.join(cache, 'npm'), PLAYWRIGHT_BROWSERS_PATH: path.join(cache, 'ms-playwright') },
    });
    const head = `${run} → ${r.timedOut ? `stopped after ${Math.round(o.timeoutMs / 60_000)} minutes` : `exit ${r.code}`}${busy.others.length ? ` (port ${o.port} is used by another program: tests that need it can fail)` : ''}`;
    return { ...r, head };
  }

  /**
   * Crewroom's own check before review: the project's typecheck, build and test scripts in the dev's folder. A failure
   * sends the work straight back with its output, so a reviewer never spends a turn on work that doesn't build.
   * Returns what to show the reviewer and the user, or undefined when the project has none of these scripts.
   */
  private async checkHandIn(t: Ticket, repos: Repo[], done?: DevDone): Promise<string | undefined> {
    const key = `${t.id}-dev`;
    if (this.testing.has(key)) throw new Error('a run_tests run is still going in your folder: wait for its result, then hand in.');
    this.testing.add(key);
    // ponytail: one budget for all checks, under Codex's 11-minute tool limit; a slow suite belongs in run_tests.
    const deadline = Date.now() + 9 * 60_000;
    try {
      // Each repo the ticket changed is checked on its own; with several, what is said names the repo.
      const found: string[] = [];
      for (const repo of repos) {
        const said = await this.checkRepo(t, repo, key, deadline, done);
        if (said) found.push(t.parts.length > 1 ? `${repo.name}: ${said}` : said);
      }
      return found.length ? found.join(' · ') : undefined;
    } finally {
      this.testing.delete(key);
    }
  }

  private async checkRepo(t: Ticket, repo: Repo, key: string, deadline: number, done?: DevDone): Promise<string | undefined> {
    const dir = copyOf(t, t.worktree!, repo);
    const where = t.parts.length > 1 ? ` in ${repo.name}` : '';
    // The repo's own checks when the user set some (run as written); else the package.json scripts.
    const own = repo.checks;
    const all = own.length ? own : checkScripts(dir);
    const shown = (s: string) => (own.length ? s : `npm run ${s}`);
    const skipped = (done?.skipChecks ?? []).filter((x) => all.includes(x.script) && x.why?.trim());
    const scripts = all.filter((s) => !skipped.some((x) => x.script === s));
    for (const script of scripts) {
      const r = await this.runScript({ projectId: t.projectId, ticketId: t.id, key, repo, folder: t.worktree!, cwd: dir, port: t.port!, roots: [t.worktree!, qaWorktree(this.o.home, t), reviewWorktree(this.o.home, t)], script, ...(own.length ? { command: script } : {}), timeoutMs: Math.max(1000, deadline - Date.now()) });
      if (r.code === 0 && !r.timedOut) continue;
      throw new Error(`before review Crewroom runs ${all.map(shown).join(', ')}${where}, and ${shown(script)} failed (${r.timedOut ? 'out of time' : `exit ${r.code}`}). Nothing was handed in. Fix it, commit, and hand in again. If it fails without your change too (check on ${repo.defaultBranch}), hand in with skip_checks: [{ script: ${JSON.stringify(script)}, why }] and the user will see why.\n\n${r.output.split('\n').slice(-60).join('\n')}`);
    }
    const parts = scripts.length ? [`${scripts.length > 1 ? `${scripts.slice(0, -1).join(', ')} and ${scripts.at(-1)}` : scripts[0]} passed`] : [];
    parts.push(...skipped.map((x) => `⚠ ${x.script} skipped: ${x.why.trim()}`));
    return parts.length ? parts.join(' · ') : undefined;
  }

  stopApp(ctx: ToolCtx): void {
    const { key, folder } = this.appFor(ctx);
    this.stopWith(key, folder);
  }

  /** @internal Stops the dev's, the reviewer's or QA's app of a ticket. */
  stopAppOf(t: Ticket, role: 'dev' | 'review' | 'qa'): void {
    const folder = role === 'qa' ? qaWorktree(this.o.home, t) : role === 'review' ? reviewWorktree(this.o.home, t) : t.worktree;
    this.stopWith(`${t.id}-${role}`, folder ?? '');
  }

  /** Stops an app and the ticket's other repos that were started from the same folder (what runs from main stays for the next caller). */
  private stopWith(key: string, folder: string): void {
    this.apps.stop(key);
    for (const [k, dir] of this.ranFrom) {
      if (!dir.startsWith(`${folder}/`)) continue;
      this.apps.stop(k);
      this.ranFrom.delete(k);
    }
  }

  appLogs(ctx: ToolCtx, repoName?: string): string {
    if (!repoName) return this.apps.logs(this.appFor(ctx).key);
    const { p, repo } = this.appFor(ctx);
    const with_ = this.alongside(this.store.getTicket(ctx.ticketId!)!, p, repo);
    const other = with_.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase());
    if (!other) throw new Error(`no repo "${repoName}" is running with your app${with_.length ? ` (${with_.map((r) => r.name).join(', ')})` : ''}.`);
    return this.apps.logs(`${ctx.ticketId}-with-${other.id}`);
  }

  /**
   * What the caller runs: its ticket's app (or, for a test run in a ticket across repos, the repo it names), from its
   * own folder for the ticket and on its own port.
   */
  private appFor(ctx: ToolCtx, repoName?: string) {
    const t = ctx.ticketId != null ? this.store.getTicket(ctx.ticketId) : undefined;
    if (!t?.worktree || t.port == null) throw new Error('You have no ticket with a worktree to run.');
    const p = this.project(t.projectId);
    const mine = reposOf(p, t);
    const repo = repoName?.trim() ? mine.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase()) : appRepoOf(p, t);
    if (!repo) throw new Error(`no repo "${repoName}" in your ticket: ${mine.map((r) => r.name).join(' or ')}.`);
    const [role, folder, port] = ctx.role === 'qa' ? ['qa', qaWorktree(this.o.home, t), t.port + QA_PORT_OFFSET] as const
      : ctx.role === 'reviewer' ? ['review', reviewWorktree(this.o.home, t), t.port + REVIEW_PORT_OFFSET] as const
      : ['dev', t.worktree, t.port] as const;
    return { key: `${t.id}-${role}`, folder, cwd: copyOf(t, folder, repo), port, p, repo };
  }

  rosterText(projectId: number): string {
    return this.roster(projectId).map((r) => `- ${r.name}: ${r.ticket} (${r.status})`).join('\n');
  }

  /** What a session runs with: folder, sandbox, prompt and tools for its role (see sessionSetup.ts). */
  sessionSetup(s: Session): SessionSetup {
    return this.setups.forSession(s);
  }

  // The crew tools' port (teamTools.ts) reaches chats and search through these.
  askFromChief(ctx: ToolCtx, projectId: number, character: string, question: string): string { return this.chats.askFromChief(ctx, projectId, character, question); }
  tellTicket(ctx: ToolCtx, ticketId: number, text: string): void { this.chats.tellTicket(ctx, ticketId, text); }
  searchAll(query: string, o: { projectId?: number; from?: number; to?: number }) { return this.memory.searchAll(query, o); }
  page(sessionId: number, fromEvent?: number) { return this.memory.page(sessionId, fromEvent); }

  /** The session a message to `name` goes to: the one on the same ticket, else their most recent one here. */
  sessionOf(projectId: number, name: string, ticketId?: number): Session | undefined {
    // Never a chat: only the user talks there (spec §25), so teammates and the loop guard reach work sessions.
    const mine = this.store.listSessions(projectId).filter((s) => s.character === name && s.role !== 'chat' && s.role !== 'meeting');
    // On a ticket, the session for its current stage: someone who both designs and builds gets messages in their dev work.
    const status = ticketId != null ? this.store.getTicket(ticketId)?.status : undefined;
    const designing = status === 'in_design' || status === 'in_design_check';
    const onTicket = mine.filter((s) => ticketId != null && s.ticketId === ticketId);
    return onTicket.find((s) => (s.role === 'designer') === designing) ?? onTicket[0] ?? mine.find((s) => s.ticketId != null && this.hasActiveWork(s)) ?? mine[0];
  }

  private hasActiveWork(s: Session): boolean {
    if (this.runs.get(s.projectId)?.sessionIds.includes(s.id)) return true; // part of a live Improve run
    return s.ticketId != null && BUSY.includes(this.store.getTicket(s.ticketId)?.status as Ticket['status']);
  }

  /** A reviewer or QA ended its turn while its ticket still waits on it: tell the user what it said. */
  private checkVerdictGiven(s: Session): void {
    const t = this.store.getTicket(s.ticketId!);
    const waiting = { reviewer: ['in_review'], qa: ['in_qa'], designer: ['in_design', 'in_design_check'] }[s.role as 'reviewer'] ?? [];
    if (!t || !waiting.includes(t.status)) return;
    const what = t.status === 'in_design' ? 'a design brief' : 'a verdict';
    const said = (this.lastSaid.get(s.id) ?? '').trim().slice(0, 600);
    this.addItem({ projectId: t.projectId, kind: 'alert', ticketId: t.id, sessionIds: [s.id],
      text: `${s.character} stopped without ${what} on #${t.id}${said ? `: "${said}"` : '.'} Open the session to answer, or message them.` });
  }

  /** Titles of features proposed before and not picked, so ideation doesn't repeat them blindly. */
  notPicked(projectId: number): string[] {
    return this.store
      .listProposals(projectId)
      .filter((p) => p.status !== 'open')
      .flatMap((p) => p.features.filter((_, i) => !(p.picked ?? []).includes(i)).map((f) => f.title));
  }

  /** What each ticket of a project cost so far, by ticket id: everyone's sessions on it, at API prices. */
  ticketCosts(projectId: number): Record<number, TicketSpend> {
    const turns = turnsBySession(this.store.turnRows({ projectId }));
    const paid = new Set((this.store.db.prepare('SELECT id FROM accounts WHERE api_key IS NOT NULL').all() as { id: number }[]).map((r) => r.id));
    const out: Record<number, TicketSpend> = {};
    for (const s of this.store.listSessions(projectId)) {
      const list = turns.get(s.id);
      if (s.ticketId == null || !list) continue;
      const spend = addTurns(list);
      const tokensOnly = s.provider === 'codex';
      const t = (out[s.ticketId] ??= { usd: 0, inputTokens: 0, outputTokens: 0, billed: false, tokensOnly: false, by: [] });
      t.usd = Math.round((t.usd + spend.usd) * 1e4) / 1e4;
      t.inputTokens += spend.inputTokens;
      t.outputTokens += spend.outputTokens;
      t.billed ||= s.provider === 'opencode' || list.some((x) => !x.restart && x.accountId != null && paid.has(x.accountId));
      t.tokensOnly ||= tokensOnly;
      // One line per person and role (a reviewer's rounds add up).
      const who = t.by.find((x) => x.character === s.character && x.role === s.role);
      if (who) {
        who.usd = Math.round((who.usd + spend.usd) * 1e4) / 1e4;
        who.inputTokens += spend.inputTokens;
        who.outputTokens += spend.outputTokens;
        who.tokensOnly ||= tokensOnly;
      } else t.by.push({ character: s.character, role: s.role, ...spend, tokensOnly });
    }
    // In the order the work happens: design, build, review, QA.
    const order = ['designer', 'dev', 'reviewer', 'qa'];
    for (const t of Object.values(out)) t.by.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
    return out;
  }

  private watch(se: StoredEvent): void {
    const e = se.event;
    if (e.kind === 'tool_call') this.guards.checkStuck(se.sessionId, e.name, (e.input ?? {}) as Record<string, unknown>);
    if (e.kind === 'assistant_text') this.lastSaid.set(se.sessionId, e.text);
    const waiting = this.awaitingReply.get(se.sessionId);
    if (waiting && (e.kind === 'error' || (e.kind === 'turn_done' && e.isError) || Date.now() - waiting.at > 30 * 60_000)) {
      this.awaitingReply.delete(se.sessionId); // no answer is coming: never post a later, unrelated turn
      this.replyText.delete(se.sessionId);
      const asker = waiting.replyTo != null ? this.store.getSession(se.sessionId)?.character : undefined;
      if (asker) this.mgr.deliver(waiting.replyTo!, 'Crewroom', `${asker} couldn't answer your question (their chat stopped with an error or took over 30 minutes).`, { wake: true });
    } else if (waiting && e.kind === 'assistant_text') {
      this.replyText.set(se.sessionId, e.text);
    } else if (waiting && e.kind === 'turn_done') {
      const text = this.replyText.get(se.sessionId);
      this.replyText.delete(se.sessionId);
      if (waiting.skip > 0) waiting.skip--;
      else {
        // The answer to the user's message: its last words of that turn, in Team chat too (spec §25).
        this.awaitingReply.delete(se.sessionId);
        const s = this.store.getSession(se.sessionId);
        const chief = waiting.replyTo != null ? this.store.getSession(waiting.replyTo)?.character : undefined;
        if (s && text) this.emit('message', this.store.addMessage({ projectId: s.projectId, ticketId: s.ticketId, from: s.character, to: chief ?? USER, text }));
        // The chief asked (spec 2026-12-02): the answer goes back to it too.
        if (s && chief) this.mgr.deliver(waiting.replyTo!, s.character, text || '(answered nothing)', { wake: true });
      }
    }
    if (e.kind === 'turn_done') {
      const s = this.store.getSession(se.sessionId);
      if (s?.role === 'chat' || s?.role === 'chief') {
        this.learning.chatTurnEnded(s.id);
      }
      if (s?.role === 'helper') this.runs.get(s.projectId)?.done.add(s.id);
      // A stopped turn was ended on purpose (the verdict is in and the session closed, or you stopped it): not a miss.
      if ((s?.role === 'reviewer' || s?.role === 'qa' || s?.role === 'designer') && s.ticketId != null && !e.stopped) this.checkVerdictGiven(s);
      return;
    }
    this.guards.progress(se);
  }

  private async dispatch(projectId: number): Promise<void> {
    const p = this.store.getProject(projectId);
    if (!p) return;
    let tickets = this.store.listTickets(projectId);
    const merged = new Set(tickets.filter((t) => t.status === 'merged').map((t) => t.id));
    for (const t of tickets.filter((x) => x.status === 'approved')) {
      if (reposOf(p, t).some((r) => !r.defaultBranch)) continue; // a repo of it isn't set up for git yet
      tickets = this.store.listTickets(projectId);
      // Without GitHub, in_review means "waiting for the user's merge", not agent work.
      if (busyCount(p, tickets) >= p.maxConcurrent) return;
      if (busyEverywhere(this.store) >= this.maxAgents()) return; // the cap across projects (Home shows it)
      if (!t.dependsOn.every((dep) => merged.has(dep))) continue;
      // Two tickets changing the same files at once end in a merge conflict: the later one waits.
      if (waitsFor(t, tickets, p.repos)) continue;
      // Every account the developer could use is full: starting now would only hold a slot while waiting.
      const who = t.needsDesign && !t.designBrief ? (this.designerFor(t) ?? t.assignee) : t.assignee;
      if (!this.mgr.roomFor(who)) { this.mgr.holdForRoom(projectId, who); continue; }
      await this.startTicket(p, t, tickets);
    }
  }

  private async startTicket(p: Project, t: Ticket, tickets: Ticket[]): Promise<void> {
    // Spec §27: work users will see gets the designer's brief first (when there is a designer).
    if (t.needsDesign && !t.designBrief) {
      const designer = this.designerFor(t);
      if (designer) { this.startDesign(p, t, designer); return; }
    }
    // A ticket started when tickets were ten ports apart sits across two of today's slots: both stay taken.
    const used = new Set(tickets.filter((x) => x.port != null && ACTIVE.includes(x.status))
      .flatMap((x) => [0, PORT_STEP - 1].map((n) => Math.floor((x.port! - (this.o.portBase ?? PORT_BASE) + n) / PORT_STEP))));
    let slot = 0;
    while (used.has(slot) && slot < MAX_SLOTS) slot++;
    const port = (this.o.portBase ?? PORT_BASE) + slot * PORT_STEP;
    const branch = `swarm/${t.id}-${slug(t.title)}`;
    const worktree = path.join(this.o.home, 'worktrees', String(p.id), String(t.id));
    try {
      await this.lock(p.id).run(async () => {
        // A ticket across repos gets a worktree of each, side by side in its folder, all on the same branch name.
        for (const repo of reposOf(p, t)) {
          // On GitHub, start from what is merged there: the project folder's main can be behind (pulled late, or not at all).
          let base = repo.defaultBranch!;
          if (repo.githubRepo) {
            await fetchBranch(repo.path, base).then(() => { base = `origin/${base}`; },
              (e) => console.error(`#${t.id} starts from the local ${base}: fetching it failed:`, (e as Error).message));
          }
          await createWorktree(repo.path, copyOf(t, worktree, repo), branch, base);
        }
      });
    } catch (e) {
      this.blockTicket(t.id, `Could not create the worktree: ${(e as Error).message}`);
      return;
    }
    try {
      for (const repo of reposOf(p, t)) await this.prepareCopy(t, repo, copyOf(t, worktree, repo));
    } catch (e) {
      // No dev starts on a copy that isn't ready. Retry runs the setup again.
      this.blockTicket(t.id, `Could not get the worktree ready: ${(e as Error).message}`);
      return;
    }
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_progress', branch, worktree, port }));
    try {
      this.mgr.start({
        projectId: p.id, character: t.assignee, role: 'dev', ticketId: t.id, cwd: worktree, title: `#${t.id} ${t.title}`,
        prompt: `Start ticket #${t.id}: ${t.title}`,
      });
    } catch (e) {
      this.blockTicket(t.id, `Could not start ${t.assignee}: ${(e as Error).message}`);
    }
  }

  /** @internal The ticket's designer if still available, else the designer with the fewest open design tickets; ties by name. */
  designerFor(t: Ticket): string | null {
    const designers = this.characters().filter((c) => c.roles.includes('designer') && !c.unsupported).map((c) => c.name);
    if (t.designer && designers.includes(t.designer)) return t.designer;
    const load = (n: string) => this.store.listTickets(t.projectId).filter((x) => x.designer === n && x.status !== 'merged').length;
    // Someone other than the dev when possible: a second pair of eyes, and the dev's own messages stay with their work.
    const others = designers.filter((n) => n !== t.assignee);
    return (others.length ? others : designers).sort((a, b) => load(a) - load(b) || a.localeCompare(b))[0] ?? null;
  }

  private startDesign(p: Project, t: Ticket, designer: string): void {
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_design', designer }));
    try {
      this.mgr.start({ projectId: p.id, character: designer, role: 'designer', ticketId: t.id, cwd: p.path,
        title: `Design #${t.id} ${t.title}`, prompt: `Write the design brief for ticket #${t.id}: ${t.title}` });
    } catch (e) {
      this.blockTicket(t.id, `Could not start the designer ${designer}: ${(e as Error).message}`);
    }
  }

  /** Spec §27: the designer's check of the built work. */
  submitDesignCheck(ctx: ToolCtx, v: { summary: string; findings: Finding[] }): Promise<Ticket> {
    if (ctx.role !== 'designer' || ctx.ticketId == null) return Promise.reject(new Error('only the designer of a ticket checks its design.'));
    return this.pipeline.designVerdict(ctx.ticketId, { sessionId: ctx.sessionId, character: ctx.character }, v);
  }

  /** Spec §27: the designer's brief. The ticket goes back to the queue and its dev starts from the brief. */
  submitDesignBrief(ctx: ToolCtx, brief: string): Ticket {
    const t = ctx.ticketId != null ? this.store.getTicket(ctx.ticketId) : undefined;
    if (ctx.role !== 'designer' || !t || t.status !== 'in_design') throw new Error('only the designer of a ticket in design writes its brief.');
    if (!brief.trim()) throw new Error('the brief is empty.');
    const updated = this.store.updateTicket(t.id, { designBrief: brief.trim().slice(0, 8000), status: 'approved' });
    this.emit('ticket', updated);
    this.mgr.close(ctx.sessionId);
    void this.tick(t.projectId);
    return updated;
  }

  roster(projectId: number) {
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

  project(id: number): Project {
    const p = this.store.getProject(id);
    if (!p) throw new Error(`No project #${id}.`);
    return p;
  }

  /** @internal used by the pipeline */
  lock(projectId: number): GitLock {
    let l = this.locks.get(projectId);
    if (!l) this.locks.set(projectId, (l = new GitLock()));
    return l;
  }
}
