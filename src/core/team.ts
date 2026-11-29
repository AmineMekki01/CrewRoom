import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chiefOf, loadCharacters } from './characters';
import { GitLock, MergeConflictError, gitDirsSync, addedDiff, branchStatus, createWorktree, diffSize, fetchBranch, installHooks, mergeBranch, removeWorktree, setupRepo } from './git';
import { deniedGitCommand, devSandbox, readOnlySandbox, reviewSandbox, toolGuard } from './guard';
import { Playbook, SECTIONS } from './playbook';
import { StuckWatch } from './stuck';
import { isMobileProject } from './native';
import { covers, ruleFor, type RuleDraft } from './rules';
import { crewroomSecrets, isSecretPath, secretDenyRead, secretReadRules } from './secrets';
import { scanDiff } from './secretScan';
import { basePackages, checkPackages, newPackages, type FetchJson } from './deps';
import { IosRunner } from './simulator';
import { addTurns, turnsBySession } from './cost';
import { BUSY, waitsFor } from '../shared/parallel';
import { packagesNote } from '../shared/review';
import { Memory } from './memory';
import { Meetings } from './meeting';
import { timeline, timelineText } from './timeline';
import { changedFiles, findOverlaps } from './overlap';
import type { CrewMcpHttp } from './crewMcpHttp';
import { applyOps, notePrompt, parseOps, type Complete, type LearnInput } from './noteWriter';
import { overview } from './overview';
import { chatSummaryPrompt, monthRange, monthSummaryPrompt, monthsToRollUp, ticketSummaryPrompt } from './summaries';
import { Pipeline, QA_PORT_OFFSET, REVIEW_PORT_OFFSET, qaWorktree, reviewWorktree, scratchDir as scratchFor, type DevDone, type Finding, type VerdictInput } from './pipeline';
import { buildSystemPrompt, readAgentsMd } from './prompts';
import { crewServer, type TeamPort, type ToolCtx } from './teamTools';
import { ghCli, type GitHub } from './github';
import { AppRunner, detectDevCommand, freeOwnPort, runSandboxed } from './apps';
import { findBrowser, playwrightServer, type Browser } from './browser';
import { evidenceDir, listProof, sweepProof, type ProofRole } from './evidence';
import type { SessionManager, SessionSetup } from './sessionManager';
import type { Store } from './store';
import type { Decision, PackageCheck, PermissionRule, Safety, Testing, TicketSpend } from '../shared/types';
import { DEV_HOSTS, PACKAGE_REGISTRIES } from './registries';

/** Websites devs and QA reach without asking, by the project's level (Hands-off answers the rest itself). */
const hostsFor = (safety: Safety) => (safety === 'careful' ? PACKAGE_REGISTRIES : [...PACKAGE_REGISTRIES, ...DEV_HOSTS]);
import type { Character, Feature, InboxItem, InboxKind, Meeting, MeetingOutcome, MemoryNote, Provider, Message, NoteKind, RecallResult, PermissionRequest, Project, Proposal, Session, StoredEvent, Ticket, TicketDraft } from '../shared/types';

const PORT_BASE = 4100;
const PORT_STEP = 10;
const MAX_SLOTS = 50;
// Claude Code's own cross-session tools reach every Claude session on the machine: crew agents talk through the crew tools only.
// The user's personal Playwright plugin asks permission on every step; crew agents use Crewroom's own browser server.
// browser_run_code_unsafe runs arbitrary code in the (unsandboxed) browser server: crew agents never get it.
const NO_CROSS_SESSION = ['SendMessage', 'ListAgents', 'mcp__plugin_playwright_playwright', 'mcp__playwright__browser_run_code_unsafe'];
const LEAD_NO_EDIT = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', ...NO_CROSS_SESSION];
// Tickets holding a port and worktree.
const ACTIVE: Ticket['status'][] = ['in_progress', 'changes_needed', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge', 'blocked'];
// Tickets counted against the concurrency limit (spec §9.4: dev, review and QA work; §27: design).
// Playwright MCP for browser testing; each session gets its own isolated profile (spec §14).
// ponytail: browser found once per app run (see Team's constructor); restart Crewroom after installing one.
const LOOP_LIMIT = 6;
const WORK_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);
const USER = 'you';
/** Tickets with a branch whose work isn't merged yet. */
const OPEN_WORK: Ticket['status'][] = ['in_progress', 'changes_needed', 'blocked', 'in_review', 'in_design_check', 'in_qa', 'ready_to_merge'];
const ACCOUNTS_FULL = /^All (Claude|Codex) accounts are at their cap/;
const BROADCAST = 'all';

/** Whether the project has a browser-test setup: @playwright/test in package.json. */
function hasPlaywrightTests(projectPath: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    return !!(pkg.dependencies?.['@playwright/test'] || pkg.devDependencies?.['@playwright/test']);
  } catch {
    return false;
  }
}

const issueBody = (t: Ticket) =>
  `${t.spec}\n\n## Acceptance criteria\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}\n\n---\nTracked by Crewroom (ticket #${t.id}).`;

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'ticket';

type EditablePatch = Partial<Pick<Ticket, 'title' | 'spec' | 'acceptance' | 'assignee' | 'needsDesign' | 'needsNative'>>;

/**
 * The team orchestrator: plan runs, approval, the scheduler, worktrees and local merge.
 * Events: 'ticket' (Ticket), 'ticketDeleted' (id), 'project' (Project), 'message' (Message),
 * 'alert' ({ projectId, text, sessionIds }), 'inbox' (InboxItem, new or resolved), 'proposal' (Proposal).
 */
export class Team extends EventEmitter implements TeamPort {
  private locks = new Map<number, GitLock>();
  private ticks = new Map<number, Promise<void>>();
  /** Loop guard: messages per pair of agents (per ticket) since either did real work. */
  private chatter = new Map<string, number>();
  private paused = new Set<string>();
  /** The last thing each session said, to quote when a reviewer or QA stops without a verdict. */
  private lastSaid = new Map<number, string>();
  /** Reviewer app runs, as "<ticket>:<round>" (spec §21: the reviewer runs it; a restart asks for a new run). */
  readonly reviewerRan = new Set<string>();
  readonly ios: IosRunner;
  /** Tool-call counts per session, and the sessions paused as stuck (with why). */
  private stuckWatch = new StuckWatch();
  private stuck = new Map<number, string>();
  // ponytail: Improve runs live in memory; after an app restart their sessions resume from history without the run context.
  private runs = new Map<number, {
    question: string; lead: string; helpers: string[]; sessionIds: number[];
    /** Helpers who sent the lead their ideas, and helper sessions that finished a turn. */
    sent: Set<string>; done: Set<number>;
  }>();

  readonly github: GitHub;
  readonly apps: AppRunner;

  readonly pipeline: Pipeline;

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
    this.github = o.github ?? ghCli();
    this.apps = o.apps ?? new AppRunner();
    this.browser = o.browser === undefined ? findBrowser() : o.browser;
    this.pipeline = new Pipeline(this, { home: o.home });
    this.memory = o.memory ?? new Memory(store.db, null);
    // The playbook's Start command is what start_app runs (kept on the project for the places that read it).
    this.playbook = new Playbook(store.db, (projectId, command) => this.emit('project', this.store.updateProject(projectId, { devCommand: command })));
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
      this.stuck.delete(sessionId);
      this.stuckWatch.reset(sessionId);
      this.resolveWhere((i) => i.kind === 'stuck' && i.sessionIds.includes(sessionId));
    });
    mgr.on('permissionResolved', (requestId: string) => { this.askedRules.delete(requestId); this.resolveWhere((i) => i.requestId === requestId); });
  }

  /** Open inbox items for a project, newest first. */
  inbox(projectId: number): InboxItem[] {
    return this.store.openInbox(projectId);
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
    if (item.kind === 'stuck') return this.unstick(item, answer);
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
    const key = this.pairKey(projectId, from, to);
    if (key && this.paused.has(key)) {
      throw new Error(`you and ${from === to ? from : [from, to].find((n) => n !== from)} are paused after ${LOOP_LIMIT} messages without progress. The user was alerted; wait for them.`);
    }
    const run = this.runs.get(projectId);
    if (run && to === run.lead && run.helpers.includes(from)) run.sent.add(from);
    const m = this.store.addMessage({ projectId, ticketId, from, to, text });
    // Count before delivering: the message that trips the loop guard is kept in the chat but not delivered.
    if (key && this.countChatter(projectId, key, from, to, ticketId)) {
      const held = this.store.getMessage(m.id)!;
      this.emit('message', held);
      return held;
    }
    const delivered: number[] = [];
    if (to === BROADCAST) {
      for (const s of this.store.listSessions(projectId)) {
        if (s.character !== from && s.role !== 'chat' && s.role !== 'meeting' && this.mgr.isLive(s.id)) {
          this.mgr.deliver(s.id, from, text, { wake: false });
          delivered.push(s.id);
        }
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
    const s = target ? this.store.getSession(target.sessionId) : this.chatFor(projectId, to);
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

  /** Makes the project a repo with a first commit, records its branch and installs the guard hooks. */
  async setupProject(projectId: number): Promise<{ project: Project; hookNote?: string }> {
    const p = this.project(projectId);
    return this.lock(projectId).run(async () => {
      const branch = await setupRepo(p.path);
      const hooks = await installHooks(p.path);
      const githubRepo = await this.github.repoOf(p.path);
      this.emit('project', this.store.updateProject(projectId, { defaultBranch: branch, githubRepo }));
      this.adoptStartCommand(projectId, p.path);
      const project = this.project(projectId);
      return { project, hookNote: hooks.note };
    });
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
    if (!this.project(projectId).defaultBranch) throw new Error('Set up git for this project first.');
    return this.mgr.start({
      projectId, character: lead, role: 'lead', title: `Plan: ${spec.trim().split('\n')[0].slice(0, 50)}`,
      prompt: `Plan this work for the team:\n\n${spec.trim()}`,
    });
  }

  /** The lead's plan. It replaces any earlier plan the user hasn't approved yet. */
  proposePlan(projectId: number, leadSessionId: number, drafts: TicketDraft[]): Ticket[] {
    for (const t of this.store.listTickets(projectId)) {
      // A new plan replaces the lead's previous one, never tickets proposed in a chat (spec §25).
      if (t.status === 'planned' && t.origin === 'plan') {
        this.store.deleteTicket(t.id);
        this.emit('ticketDeleted', t.id);
      }
    }
    const made = this.store.createTickets(projectId, drafts);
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
    if (p.githubRepo) {
      try {
        for (const t of approved) {
          const issue = await this.github.createIssue(p.path, t.title, issueBody(t));
          this.emit('ticket', this.store.updateTicket(t.id, { issue }));
        }
      } catch (e) {
        this.addItem({ projectId, kind: 'alert', text: `Couldn't create GitHub issues: ${(e as Error).message}. The tickets run anyway.` });
      }
    }
    void this.tick(projectId);
    return approved.map((t) => this.store.getTicket(t.id)!);
  }

  /**
   * At startup: projects set up before they could be (Stage 2) get their GitHub repo and app command detected. A
   * repo or command already stored is kept.
   */
  async refreshProjects(): Promise<void> {
    for (const p of this.store.listProjects()) {
      if (!p.defaultBranch || (p.githubRepo && p.devCommand)) continue;
      const githubRepo = p.githubRepo ?? (await this.github.repoOf(p.path));
      if (githubRepo !== p.githubRepo) this.emit('project', this.store.updateProject(p.id, { githubRepo }));
      if (!p.devCommand) this.adoptStartCommand(p.id, p.path);
      if (githubRepo && !p.githubRepo) {
        // Tickets that were waiting for a local merge now go through the PR flow instead of getting stuck.
        for (const t of this.store.listTickets(p.id)) if (t.status === 'in_review' && !t.pr) await this.pipeline.devDone(t.id, { what: t.notes || t.title, howTested: '(built before the PR flow)' });
      }
    }
  }

  /** Agents' own npm and Playwright browser cache: ~/.npm holds code Crewroom itself runs (npx), so agents can't write it. */
  private agentCache(): string {
    const dir = path.join(this.o.home, 'agent-cache');
    fs.mkdirSync(path.join(dir, 'npm'), { recursive: true });
    return dir;
  }

  private agentCacheEnv(): Record<string, string> {
    const dir = this.agentCache();
    return { npm_config_cache: path.join(dir, 'npm'), PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'ms-playwright') };
  }

  /** The browser server for a ticket's session, saving proof to that role's folder for the current round. */
  private browserTools(t: Ticket, role: ProofRole) {
    if (!this.browser) return null;
    const proofDir = evidenceDir(this.o.home, t, role);
    fs.mkdirSync(proofDir, { recursive: true });
    return { mcpServers: { playwright: playwrightServer(this.browser, `/tmp/crewroom-pw-${t.id}`, proofDir) }, allowedTools: ['mcp__playwright'], proofDir };
  }

  /** @internal Reviewer or QA for a ticket approved before those roles existed. */
  assignReviewers(t: Ticket): Ticket {
    if (t.reviewer && t.qa) return t;
    return this.store.updateTicket(t.id, { reviewer: t.reviewer ?? this.pick('reviewer', t), qa: t.qa ?? this.pick('qa', t) });
  }

  /** A start command found in the project's files becomes the playbook's Start command, unless it has one. */
  private adoptStartCommand(projectId: number, dir: string): void {
    const found = detectDevCommand(dir);
    if (!found || this.playbook.history(projectId, 'start').length) return;
    try { this.playbook.update(projectId, 'start', found, 'Crewroom', 'Found in the project files'); this.emit('playbook', projectId); } catch { /* not a usable start command */ }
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

  /** How QA tests the project: the web build, or also natively (phone apps only). */
  setTesting(projectId: number, testing: Testing): Project {
    const p = this.project(projectId);
    if (testing !== 'web' && !isMobileProject(p.path)) throw new Error('Native testing is only for phone apps (React Native or Expo).');
    if (testing === 'android') throw new Error('Android phone checks are not yet available: use Web only or Web + iPhone for now.');
    const project = this.store.updateProject(projectId, { testing });
    this.emit('project', project);
    return project;
  }

  setMaxConcurrent(projectId: number, n: number): Project {
    const project = this.store.updateProject(projectId, { maxConcurrent: Math.min(8, Math.max(1, Math.round(n))) });
    this.emit('project', project);
    void this.tick(projectId);
    return project;
  }

  /** A merged ticket's decisions (from the dev's hand-in) become project notes: the team and you can find them later. */
  keepDecisions(t: Ticket): void {
    for (const d of t.handin?.decisions ?? []) {
      if (d.trim()) this.memory.addNote({ scope: 'project', projectId: t.projectId, kind: 'decision', text: d, ticketId: t.id, origin: 'agent', author: t.assignee });
    }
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
      if (!t.worktree || !p.defaultBranch) throw new Error('this ticket has no worktree');
      // Screenshots saved with a file name land in the worktree: move them to the proof folder before checking it's clean.
      if (p.githubRepo) await sweepProof(t.worktree, evidenceDir(this.o.home, t, 'dev'));
      const st = await branchStatus(t.worktree, p.defaultBranch, t.branch ?? undefined);
      if (st.midOperation) throw new Error('finish or abort the rebase or merge in progress first');
      if (!st.onBranch) throw new Error(`your work is not on your branch ${t.branch}: check it out (git switch ${t.branch}) and bring your commits onto it`);
      if (st.dirty) throw new Error('commit your work first (uncommitted changes)');
      if (st.ahead === 0) throw new Error('commit your work first (no commits on your branch)');
      // Never push a secret: the change's added lines are scanned first (the value is never repeated, here or to the user).
      const hits = scanDiff(await addedDiff(t.worktree, p.defaultBranch));
      if (hits.length) {
        const where = hits.slice(0, 5).map((h) => `${h.file}:${h.line} (${h.kind})`).join(', ');
        this.addItem({ projectId: t.projectId, kind: 'alert', ticketId: t.id, sessionIds: [],
          text: `${t.assignee}'s change on #${t.id} looks like it has a secret: ${where}. Nothing was pushed; ${t.assignee} was told to remove it.` });
        throw new Error(`your change adds what looks like a secret: ${where}. Nothing was pushed. Remove it from the code and from your commits (read it from an environment variable or a .env file, which git ignores), then hand in again. If it's a harmless test value, add the comment "secret-scan: ignore" on that line.`);
      }
      // Kept once the work is accepted for review (a refused hand-in leaves nothing behind).
      const keep = async () => {
        const size = await diffSize(t.worktree!, p.defaultBranch!).catch((e) => { console.error(`size of #${t.id} failed:`, e); return null; });
        const packages = await this.checkNewPackages(t, p).catch((e) => { console.error(`package check of #${t.id} failed:`, e); return null; });
        this.store.updateTicket(t.id, { size, packages, ...(done ? { handin: done } : {}) });
      };
      if (p.githubRepo) {
        if (!done?.what?.trim() || !done.howTested?.trim()) throw new Error('say what changed (what) and how you tested it (how_tested), in a few lines each.');
        // Spec §21: the dev proves it works, when proof is possible (an app command and a browser).
        if (p.devCommand && this.browser) {
          if (t.appRound < t.round) throw new Error('Run the app first (start_app) and try your change in the browser.');
          if (!listProof(evidenceDir(this.o.home, t, 'dev')).some((x) => x.kind === 'image')) {
            throw new Error('Attach proof: take at least one screenshot of the feature working with browser_take_screenshot (no filename); for UI changes also record a short video (browser_start_video / browser_stop_video).');
          }
        }
        await keep();
        return this.pipeline.devDone(ticketId, done);
      }
      await keep();
    }
    const updated = this.store.updateTicket(ticketId, { status, notes });
    this.emit('ticket', updated);
    const s = this.store.sessionForTicket(ticketId);
    this.resolveTicketItems(ticketId);
    if (status === 'blocked') this.alertBlocked(updated);
    else this.addItem({ projectId: t.projectId, kind: 'review', sessionIds: s ? [s.id] : [], ticketId,
      text: [`#${t.id} "${t.title}" is ready to merge. Built by ${t.assignee}.`, packagesNote(updated.packages, this.project(t.projectId).safety)].filter(Boolean).join(' · ') });
    void this.tick(t.projectId);
    return updated;
  }

  /** Stage 2 local merge (no PRs yet): merge the branch in the project folder, then clean up and unblock. */
  async merge(ticketId: number): Promise<Ticket> {
    const t = this.ticket(ticketId);
    if (this.project(t.projectId).githubRepo) return this.pipeline.merge(ticketId);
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
      this.resolveTicketItems(t.id);
      this.keepDecisions(t);
      void this.learnFrom(t.id);
      void this.summarizeTicket(t.id);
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

  private learned = new Set<number>();

  /** Quiet time after which a chat is read for memory notes (spec §25). */
  chatQuietMs = 10 * 60_000;
  private chatTimers = new Map<number, ReturnType<typeof setTimeout>>();

  /**
   * Spec §25: the new part of a chat (after what was already learned) becomes memory notes. The user's chat
   * messages are their own words, so preferences may come from them (quote rule, §22). Never throws.
   */
  async learnFromChat(sessionId: number): Promise<MemoryNote[]> {
    const s = this.store.getSession(sessionId);
    if (!s || (s.role !== 'chat' && s.role !== 'chief') || !this.o.complete) return [];
    const after = s.learnedEvent; // kept in the database: a restart doesn't learn the same part twice
    const events = this.store.listEvents(sessionId).filter((e) => e.id > after);
    const userWords = events.flatMap(({ event: e }) => (e.kind === 'user_text' ? [e.text] : []));
    if (!events.length || !userWords.length) return [];
    this.store.updateSession(sessionId, { learnedEvent: events[events.length - 1].id });
    try {
      const existing = [...this.memory.keywordNotes(userWords.join(' '), s.projectId, undefined, 20),
        ...this.memory.listNotes({ scope: 'character', character: s.character }).slice(0, 5)];
      const input: LearnInput = { projectId: s.projectId, userWords, participants: [s.character],
        transcript: [{ sessionId, character: s.character, role: s.role, events }], existing: existing.filter((n, i) => existing.findIndex((x) => x.id === n.id) === i) };
      const notes = applyOps(this.memory, parseOps(await this.o.complete(notePrompt(input))), input);
      if (notes.length) {
        this.addItem({ projectId: s.projectId, kind: 'memory', sessionIds: [sessionId],
          text: `The crew learned ${notes.length} thing${notes.length === 1 ? '' : 's'} from your chat with ${s.character}` });
      }
      return notes;
    } catch (e) {
      console.error(`memory: learning from the chat with ${s.character} failed:`, (e as Error).message);
      return [];
    }
  }

  /** Chats still waiting for their quiet-time learning (app quit). */
  async learnFromChats(): Promise<void> {
    const ids = [...this.chatTimers.keys()];
    for (const id of ids) clearTimeout(this.chatTimers.get(id)!);
    this.chatTimers.clear();
    await Promise.all(ids.flatMap((id) => [this.learnFromChat(id), this.summarizeChat(id)]));
  }

  /** Spec 2026-12-02: a merged ticket's summary, written once. Never throws; no model configured = none. */
  async summarizeTicket(ticketId: number): Promise<void> {
    const t = this.store.getTicket(ticketId);
    if (!t || !this.o.complete || this.memory.getSummary(t.projectId, 'ticket', String(t.id))) return;
    try {
      const transcript = (['dev', 'reviewer', 'qa'] as const).flatMap((role) => {
        const s = this.store.sessionForTicket(t.id, role);
        return s ? [{ sessionId: s.id, character: s.character, role, events: this.store.listEvents(s.id) }] : [];
      });
      const userWords = this.store.listMessages(t.projectId).filter((m) => m.ticketId === t.id && m.from === USER).map((m) => m.text);
      const text = await this.o.complete(ticketSummaryPrompt(t, transcript, userWords));
      this.memory.putSummary({ projectId: t.projectId, kind: 'ticket', ref: String(t.id), periodStart: t.createdAt, periodEnd: t.updatedAt, text });
    } catch (e) {
      console.error(`memory: summarizing #${ticketId} failed:`, (e as Error).message);
    }
  }

  /** A chat's summary (a character's or the chief's), rewritten as the chat grows. Never throws. */
  async summarizeChat(sessionId: number): Promise<void> {
    const s = this.store.getSession(sessionId);
    if (!s || s.role !== 'chat' || !this.o.complete) return; // the chief's own chats are never its sources
    const events = this.store.listEvents(sessionId);
    if (!events.length) return;
    try {
      const text = await this.o.complete(chatSummaryPrompt(s.character, { sessionId, character: s.character, role: s.role, events }));
      this.memory.putSummary({ projectId: s.projectId, kind: 'chat', ref: String(s.id), periodStart: s.createdAt, periodEnd: events[events.length - 1].ts, text });
    } catch (e) {
      console.error(`memory: summarizing the chat with ${s.character} failed:`, (e as Error).message);
    }
  }

  /** Merged tickets from before summaries existed, one at a time (each is one cheap-model call). */
  async backfillSummaries(): Promise<void> {
    if (!this.o.complete) return;
    for (const p of this.store.listProjects()) {
      for (const t of this.store.listTickets(p.id)) if (t.status === 'merged') await this.summarizeTicket(t.id);
    }
  }

  /** Each finished month with ticket or chat summaries gets one month summary per project. Never throws. */
  async rollUpMonths(now = Date.now()): Promise<void> {
    if (!this.o.complete) return;
    for (const { projectId, ym: month } of monthsToRollUp(this.store.db, now)) {
      const [from, to] = monthRange(month);
      try {
        const text = await this.o.complete(monthSummaryPrompt(this.store.getProject(projectId)?.name ?? '', month, this.memory.summariesBetween(projectId, from, to)));
        this.memory.putSummary({ projectId, kind: 'month', ref: month, periodStart: from, periodEnd: to - 1, text });
      } catch (e) {
        console.error(`memory: summarizing ${month} failed:`, (e as Error).message);
      }
    }
  }

  /**
   * Sessions the user just wrote to: the answer goes to Team chat too. `skip` = turns to let pass first (the session
   * was mid-turn: that turn ends before it reads the message). Dropped on an error or after 30 minutes.
   */
  private awaitingReply = new Map<number, { skip: number; at: number; replyTo?: number }>();
  private replyText = new Map<number, string>();

  private overlapCache = new Map<number, { at: number; value: { ticketId: number; with: number; files: string[] }[] }>();

  /** Spec §25: open tickets whose branches change the same files (cached for a minute per project). */
  async overlaps(projectId: number, o: { fresh?: boolean } = {}): Promise<{ ticketId: number; with: number; files: string[] }[]> {
    const cached = this.overlapCache.get(projectId);
    if (!o.fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
    const p = this.project(projectId);
    const open = this.store.listTickets(projectId).filter((t) => t.branch && OPEN_WORK.includes(t.status));
    const changes = await Promise.all(open.map(async (t) => ({ ticketId: t.id, files: await changedFiles(p.path, p.defaultBranch ?? 'main', t.branch!) })));
    const value = findOverlaps(changes);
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
  proposeTicket(projectId: number, from: string, d: { title: string; spec: string; acceptance: string[]; assignee?: string; touches?: string[] }, origin: 'chat' | 'meeting' = 'chat'): Ticket {
    const devs = this.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    if (!devs.length) throw new Error('there is no dev to build it. Ask the user to add a character with the dev role.');
    const assignee = d.assignee && devs.includes(d.assignee) ? d.assignee : devs.includes(from) ? from : devs[0];
    const [t] = this.store.createTickets(projectId, [{ key: origin, title: d.title.trim(), spec: d.spec.trim(), acceptance: d.acceptance, dependsOn: [], assignee, touches: d.touches }], origin);
    this.emit('ticket', t);
    this.addItem({ projectId, kind: 'plan', text: `${from} proposed a ticket: ${t.title}` });
    return t;
  }

  /**
   * An agent fixes the playbook. A section someone else changed since this session read it is refused with its new
   * text, so the agent merges. The user hears about every change in the Inbox (it goes into every later prompt).
   */
  updatePlaybook(ctx: ToolCtx, section: string, text: string, reason: string): void {
    const seen = ctx.playbookSeen;
    const rev = this.playbook.update(ctx.projectId, section, text, ctx.character, reason, seen ? (seen[section] ?? null) : undefined);
    if (seen) seen[section] = rev.id;
    if (rev.author !== ctx.character) return; // unchanged text: nothing new
    this.emit('playbook', ctx.projectId);
    const title = SECTIONS.find((s) => s.id === section)?.title ?? section;
    this.addItem({ projectId: ctx.projectId, kind: 'playbook', sessionIds: [ctx.sessionId], ticketId: ctx.ticketId, text: `${ctx.character} changed the playbook's ${title}: ${reason.trim()}` });
  }

  /** Spec §25: an instruction from a chat into the character's own live work (open tickets only). */
  tellTicket(ctx: ToolCtx, ticketId: number, text: string): void {
    const t = this.store.getTicket(ticketId);
    if (!t || t.projectId !== ctx.projectId) throw new Error(`no ticket #${ticketId} in this project.`);
    if (t.status === 'merged') throw new Error(`#${ticketId} is merged; talk about it here instead.`);
    if (t.status === 'planned') throw new Error(`#${ticketId} isn't approved yet; nothing is working on it.`);
    const stage = { in_review: 'in review', in_design_check: 'in its design check', in_qa: 'in QA', ready_to_merge: 'ready to merge' }[t.status as string];
    if (stage) throw new Error(`#${ticketId} is ${stage}; changes now would skip the review. Suggest the user sends it after the verdict, or a new ticket.`);
    // Only the user's own request: the chat also reads files and histories that could try to steer it.
    const lastIn = [...this.store.listEvents(ctx.sessionId)].reverse().find((e) => e.event.kind === 'user_text' || e.event.kind === 'message_in');
    if (lastIn?.event.kind !== 'user_text') throw new Error("only the user's own request can be passed to your work; the last message here isn't from them.");
    const s = this.store.listSessions(ctx.projectId).find((x) => x.ticketId === ticketId && x.character === ctx.character && x.role !== 'chat');
    if (!s) throw new Error(`you have no session on #${ticketId}.`);
    this.mgr.deliver(s.id, `${ctx.character}'s chat, passing on what the user said`, text, { wake: true });
  }

  /** Spec §25: today's chat with a character in this project (created when missing; one per day). */
  chatFor(projectId: number, character: string, o: { create: false }): Session | null;
  chatFor(projectId: number, character: string, o?: { create?: true }): Session;
  chatFor(projectId: number, character: string, o: { create?: boolean } = {}): Session | null {
    const p = this.project(projectId);
    const last = this.store.listSessions(projectId).filter((s) => s.role === 'chat' && s.character === character).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (last && new Date(last.createdAt).toDateString() === new Date().toDateString()) return last;
    if (o.create === false) return null; // a page view alone doesn't start a chat
    const ch = this.characters().find((c) => c.name === character);
    if (!ch) throw new Error(`no character ${character}`);
    const s = this.store.createSession({ projectId, character, title: `Chat with ${character}`, role: 'chat', cwd: p.path, provider: ch.tool === 'codex' ? 'codex' : 'claude-code' });
    this.mgr.emit('session', s);
    return s;
  }

  /** The chief's home (spec 2026-12-02): a hidden project whose folder holds nothing but its sessions' cwd. */
  private home(): Project {
    return this.store.homeProject(path.join(this.o.home, 'chief'));
  }

  /** Today's chat with the chief (one per day, like a character's chat); null when no character has the role. */
  chiefChat(o: { create?: boolean } = {}): Session | null {
    const ch = chiefOf(this.characters());
    if (!ch) return null;
    const p = this.home();
    const last = this.store.listSessions(p.id).filter((s) => s.role === 'chief' && s.character === ch.name).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (last && new Date(last.createdAt).toDateString() === new Date().toDateString()) return last;
    if (o.create === false) return null;
    const s = this.store.createSession({ projectId: p.id, character: ch.name, title: `Chat with ${ch.name}`, role: 'chief', cwd: p.path, provider: ch.tool === 'codex' ? 'codex' : 'claude-code' });
    this.mgr.emit('session', s);
    return s;
  }

  /** The user writing to the chief. */
  chiefSend(text: string): Session {
    const s = this.chiefChat();
    if (!s) throw new Error('No character has the chief role. Give one the chief role in Settings.');
    this.mgr.send(s.id, text);
    return s;
  }

  searchAll(query: string, o: { projectId?: number; from?: number; to?: number }) {
    return this.memory.searchAll(query, o);
  }

  page(sessionId: number, fromEvent?: number) {
    return this.memory.page(sessionId, fromEvent);
  }

  /** The chief asks a character (spec 2026-12-02): to their chat in that project; the answer comes back to the chief. */
  askFromChief(ctx: ToolCtx, projectId: number, character: string, question: string): string {
    const all = this.characters().filter((c) => !c.unsupported && !c.roles.includes('chief'));
    const ch = all.find((c) => c.name.toLowerCase() === character.trim().toLowerCase());
    if (!ch) throw new Error(`no character called ${character}. Characters: ${all.map((c) => c.name).join(', ')}.`);
    const s = this.chatFor(projectId, ch.name);
    // One question at a time per chat: a second would take the first one's answer.
    if (this.awaitingReply.has(s.id)) throw new Error(`${ch.name} is still answering a question there; wait for that answer, then ask again.`);
    this.awaitingReply.set(s.id, { skip: s.status === 'running' ? 1 : 0, at: Date.now(), replyTo: ctx.sessionId });
    try {
      this.emit('message', this.store.addMessage({ projectId, ticketId: null, from: ctx.character, to: ch.name, text: question }));
      // A message, never the user's words: tell_ticket and preferences only follow what the user typed.
      this.mgr.deliver(s.id, `${ctx.character} (the chief, asking for the user)`, question, { wake: true });
    } catch (e) {
      this.awaitingReply.delete(s.id);
      throw e;
    }
    return `Asked ${ch.name} in ${this.project(projectId).name}; their answer will come to you here.`;
  }

  /** The end of a character's previous chat, for the next day's (8 lines). */
  private earlierChat(s: Session): string {
    const prev = this.store.listSessions(s.projectId).filter((x) => x.role === s.role && x.character === s.character && x.id !== s.id && x.createdAt <= s.createdAt)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!prev) return '';
    return this.store.listEvents(prev.id).flatMap(({ event: e }) =>
      e.kind === 'user_text' ? [`- You (the user): ${e.text}`] : e.kind === 'assistant_text' ? [`- You said: ${e.text}`] : []).slice(-8).map((l) => l.slice(0, 500)).join('\n');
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

  /**
   * Spec §22: after a merge, the note writer turns the ticket's sessions, verdicts and the user's words into memory
   * notes. Once per ticket; never throws (a merge must not depend on it). No model configured = no learning.
   */
  async learnFrom(ticketId: number): Promise<MemoryNote[]> {
    if (!this.o.complete || this.learned.has(ticketId)) return [];
    this.learned.add(ticketId);
    try {
      const t = this.store.getTicket(ticketId)!;
      const participants = [t.assignee, t.reviewer, t.qa].filter((x): x is string => !!x);
      const transcript = (['dev', 'reviewer', 'qa'] as const).flatMap((role) => {
        const s = this.store.sessionForTicket(t.id, role);
        return s ? [{ sessionId: s.id, character: s.character, role, events: this.store.listEvents(s.id) }] : [];
      });
      // The user's answers to questions are stored as their messages too.
      const userWords = this.store.listMessages(t.projectId).filter((m) => m.ticketId === t.id && m.from === USER).map((m) => m.text);
      const existing = [...this.memory.keywordNotes(`${t.title} ${t.spec}`, t.projectId, undefined, 20),
        ...this.memory.listNotes({ projectId: t.projectId, ticketId: t.id }), // e.g. its decisions, kept at merge
        ...participants.flatMap((c) => this.memory.listNotes({ scope: 'character', character: c }).slice(0, 5))];
      const input: LearnInput = { projectId: t.projectId, ticket: t, userWords, participants, transcript,
        existing: existing.filter((n, i) => existing.findIndex((x) => x.id === n.id) === i) };
      const notes = applyOps(this.memory, parseOps(await this.o.complete(notePrompt(input))), input);
      if (notes.length) {
        this.addItem({ projectId: t.projectId, kind: 'memory', ticketId: t.id,
          text: `The crew learned ${notes.length} thing${notes.length === 1 ? '' : 's'} from #${t.id}: ${t.title}` });
      }
      return notes;
    } catch (e) {
      console.error(`memory: learning from #${ticketId} failed:`, (e as Error).message);
      return [];
    }
  }

  /** Spec §9: a ticket that conflicts with main goes back to its dev to rebase, then comes back for review. */
  private sendBackForConflict(t: Ticket, p: Project, files: string[]): Error {
    const list = files.join(', ');
    this.emit('ticket', this.store.updateTicket(t.id, { status: 'in_progress', notes: `Sent back: conflicts with ${p.defaultBranch} in ${list}.` }));
    this.resolveTicketItems(t.id);
    const s = this.store.sessionForTicket(t.id);
    if (s) {
      this.mgr.deliver(s.id, 'Crewroom', `${p.defaultBranch} changed and your branch now conflicts with it in ${list}. ` +
        `Rebase your branch on ${p.defaultBranch} (git rebase ${p.defaultBranch}), resolve the conflicts keeping both features working, ` +
        'run your checks again, commit, then call update_ticket with in_review.', { wake: true });
    }
    return new Error(`${list} conflict${files.length === 1 ? 's' : ''} with ${p.defaultBranch}, so the merge was undone. #${t.id} was sent back to ${t.assignee} to update the branch; it comes back to you when ready.`);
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
    if (t.pr) await this.github.closePr(p.path, t.pr, 'Abandoned in Crewroom.').catch((e) => console.error('close PR:', e));
    if (t.issue) await this.github.closeIssue(p.path, t.issue, 'Abandoned in Crewroom.').catch((e) => console.error('close issue:', e));
    this.store.deleteTicket(t.id);
    this.emit('ticketDeleted', t.id);
    for (const o of this.store.listTickets(p.id)) this.emit('ticket', o);
    void this.tick(p.id);
  }

  /** The scheduler: starts approved tickets whose dependencies are merged, up to the project's limit. */
  tick(projectId: number): Promise<void> {
    const next = (this.ticks.get(projectId) ?? Promise.resolve()).then(() => this.dispatch(projectId));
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
    this.dropStuck(id);
    const t = this.store.updateTicket(id, { status: 'blocked', notes });
    this.emit('ticket', t);
    this.alertBlocked(t);
  }

  private alertBlocked(t: Ticket): void {
    const s = this.store.sessionForTicket(t.id);
    this.addItem({ projectId: t.projectId, kind: 'alert', sessionIds: s ? [s.id] : [], ticketId: t.id,
      text: `#${t.id} "${t.title}" is blocked: ${t.notes}` });
  }

  /** A ticket's state changed: its open review and alert items no longer apply. */
  /** @internal used by the pipeline */
  resolveTicketItems(ticketId: number): void {
    this.resolveWhere((i) => i.ticketId === ticketId && (i.kind === 'review' || i.kind === 'alert'));
    this.dropStuck(ticketId);
  }

  /** The ticket moved on: an agent paused on it is no longer the user's call (it stays closed). */
  private dropStuck(ticketId: number): void {
    for (const i of this.store.openInbox()) {
      if (i.kind !== 'stuck' || i.ticketId !== ticketId) continue;
      this.emit('inbox', this.store.resolveInbox(i.id));
      for (const id of i.sessionIds) this.forgetStuck(id);
    }
  }

  private forgetStuck(sessionId: number): void {
    this.stuck.delete(sessionId);
    this.stuckWatch.reset(sessionId);
    this.mgr.release(sessionId);
  }

  /** @internal used by the pipeline */
  addItem(i: Parameters<Store['addInbox']>[0]): InboxItem {
    // The chief's home is hidden: its alerts and permission asks show in the chief's chat, not in an inbox nobody sees.
    if (this.store.getProject(i.projectId)?.path === path.join(this.o.home, 'chief')) return this.store.resolveInbox(this.store.addInbox(i).id);
    const item = this.store.addInbox(i);
    this.emit('inbox', item);
    return item;
  }

  private resolveWhere(match: (i: InboxItem) => boolean): void {
    for (const i of this.store.openInbox()) if (match(i)) this.emit('inbox', this.store.resolveInbox(i.id));
  }

  submitVerdict(ctx: ToolCtx, v: VerdictInput): Promise<Ticket> {
    if (ctx.ticketId == null || (ctx.role !== 'reviewer' && ctx.role !== 'qa')) return Promise.reject(new Error('You have no ticket to review.'));
    return this.pipeline.verdict(ctx.ticketId, { sessionId: ctx.sessionId, character: ctx.character, role: ctx.role }, v);
  }

  /** Runs the caller's app: a dev from its worktree on the ticket's port, QA from its copy on port + 5. */
  async startApp(ctx: ToolCtx): Promise<string> {
    const { key, cwd, port, p } = this.appFor(ctx);
    if (!p.devCommand) throw new Error("the playbook has no Start command. Work out the one line that starts the app on $PORT and write it with update_playbook (section start); if you can't, ask the user (ask_human).");
    // The app runs agent-editable code: sandboxed to its own copy and the ticket's scratch folders.
    const scratch = path.join(this.o.home, 'tmp', String(p.id));
    const npmCache = path.join(this.agentCache(), 'npm');
    const { url } = await this.apps.start(key, { cwd, command: p.devCommand, port, sandbox: { writable: [cwd, scratch, npmCache], npmCache }, ownRoots: this.ticketFolders(ctx) });
    const t = this.store.getTicket(ctx.ticketId!)!;
    if (ctx.role === 'dev') this.store.updateTicket(t.id, { appRound: t.round }); // the dev ran its change in this round
    if (ctx.role === 'reviewer') this.reviewerRan.add(`${t.id}:${t.round}`);
    return url;
  }

  /** New packages in the change, looked up on npm (anything odd shows on Ready to merge). */
  private async checkNewPackages(t: Ticket, p: Project): Promise<PackageCheck[] | null> {
    const names = await newPackages(t.worktree!, p.defaultBranch!);
    if (!names.length) return null;
    const found = await checkPackages(names, await basePackages(t.worktree!, p.defaultBranch!), this.o.npm);
    return found; // what's odd shows on Ready to merge, where the user decides
  }

  /** Whether the caller gets the phone tools: QA, on a ticket marked for a phone check, in a project tested on iPhone. */
  nativeFor(ctx: ToolCtx): boolean {
    if (ctx.role !== 'qa' || ctx.ticketId == null) return false;
    const t = this.store.getTicket(ctx.ticketId);
    return !!t?.needsNative && this.project(t.projectId).testing === 'ios';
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

  /** What a read-only role runs with: its sandbox, its scratch folder and the guard for its tools. */
  private readOnly(s: Session, p: Project, cwd: string, alsoDeny: string[] = []) {
    const tmpDir = path.join(this.o.home, 'tmp', String(p.id), `ro-${s.id}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    return { sandbox: readOnlySandbox({ tmpDir, deny: [...new Set([cwd, p.path, ...alsoDeny])] }), env: { TMPDIR: tmpDir }, preCheck: toolGuard() };
  }

  /** The ticket's proof folder (every round and role), created so agents can be given it to read. */
  private proofRoot(t: Ticket): string {
    const dir = path.dirname(evidenceDir(this.o.home, t, 'dev'));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Folders with a run_tests going (one at a time each). */
  private testing = new Set<string>();

  /** A ticket's own folders: the dev worktree and the reviewer's and QA's copies. */
  private ticketFolders(ctx: ToolCtx): string[] {
    const t = this.store.getTicket(ctx.ticketId!)!;
    return [t.worktree!, qaWorktree(this.o.home, t), reviewWorktree(this.o.home, t)];
  }

  /** Spec §28: a package.json script, run by Crewroom in the caller's folder under the app sandbox (ports, browsers). */
  async runTests(ctx: ToolCtx, script: string, installBrowsers = false): Promise<string> {
    if (!['dev', 'reviewer', 'qa'].includes(ctx.role)) throw new Error('only devs, reviewers and QA run tests.');
    const { key, cwd, port } = this.appFor(ctx);
    if (this.testing.has(key)) throw new Error('a run is already going in your folder; wait for its result.');
    this.testing.add(key);
    // The tests need the port, so the app stops for the run; one that was running is started again after it.
    const wasRunning = this.apps.running(key);
    try {
      const out = await this.runTestsIn(ctx, key, cwd, port, script, installBrowsers);
      if (!wasRunning) return out;
      const again = await this.startApp(ctx).then((url) => `Your app was stopped for the run and started again at ${url}.`,
        (e) => `Your app was stopped for the run and didn't start again: ${(e as Error).message.split('\n')[0]} Call start_app.`);
      return `${out}\n\n${again}`;
    } finally {
      this.testing.delete(key);
    }
  }

  private async runTestsIn(ctx: ToolCtx, key: string, cwd: string, port: number, script: string, installBrowsers: boolean): Promise<string> {
    let scripts: Record<string, string> = {};
    try { scripts = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts ?? {}; } catch { /* no package.json */ }
    if (!/^[\w:.-]+$/.test(script) || !Object.hasOwn(scripts, script)) throw new Error(`no script "${script}" in package.json. Scripts: ${Object.keys(scripts).join(', ') || '(none)'}`);
    this.apps.stop(key); // the tests start their own server on this port
    const busy = await freeOwnPort(port, this.ticketFolders(ctx));
    const cache = this.agentCache();
    const run = `npm run ${script}`;
    const r = await runSandboxed({
      cwd, command: installBrowsers ? `npx playwright install chromium && ${run}` : run, timeoutMs: 10 * 60_000,
      writable: [path.join(this.o.home, 'tmp', String(ctx.projectId)), cache],
      env: { PORT: String(port), npm_config_cache: path.join(cache, 'npm'), PLAYWRIGHT_BROWSERS_PATH: path.join(cache, 'ms-playwright') },
    });
    const head = `${run} → ${r.timedOut ? 'stopped after 10 minutes' : `exit ${r.code}`}${busy.others.length ? ` (port ${port} is used by another program: tests that need it can fail)` : ''}`;
    return `${head}\n\n${r.output.split('\n').slice(-150).join('\n')}`;
  }

  stopApp(ctx: ToolCtx): void {
    this.apps.stop(this.appFor(ctx).key);
  }

  appLogs(ctx: ToolCtx): string {
    return this.apps.logs(this.appFor(ctx).key);
  }

  private appFor(ctx: ToolCtx) {
    const t = ctx.ticketId != null ? this.store.getTicket(ctx.ticketId) : undefined;
    if (!t?.worktree || t.port == null) throw new Error('You have no ticket with a worktree to run.');
    const p = this.project(t.projectId);
    if (ctx.role === 'qa') return { key: `${t.id}-qa`, cwd: qaWorktree(this.o.home, t), port: t.port + QA_PORT_OFFSET, p };
    if (ctx.role === 'reviewer') return { key: `${t.id}-review`, cwd: reviewWorktree(this.o.home, t), port: t.port + REVIEW_PORT_OFFSET, p };
    return { key: `${t.id}-dev`, cwd: t.worktree, port: t.port, p };
  }

  rosterText(projectId: number): string {
    return this.roster(projectId).map((r) => `- ${r.name}: ${r.ticket} (${r.status})`).join('\n');
  }

  /** How a session runs, with secrets out of reach whatever its role (spec: never read secrets). */
  sessionSetup(s: Session): SessionSetup {
    const setup = this.roleSetup(s);
    const ticket = s.ticketId != null ? this.store.getTicket(s.ticketId) : undefined;
    // .env files in the project, this session's folder and the dev's worktree (a reviewer's or QA's copy is elsewhere).
    const dirs = [...new Set([this.project(s.projectId).path, setup.cwd, ...(ticket?.worktree ? [ticket.worktree] : []),
      ...(s.role === 'chief' ? this.store.listProjects().map((x) => x.path) : [])])]; // the chief reads every project
    const own = crewroomSecrets(this.o.home);
    const guard = setup.preCheck;
    const fsRules = setup.sandbox?.filesystem;
    return {
      ...setup,
      ...(setup.sandbox ? { sandbox: { ...setup.sandbox, filesystem: { ...fsRules,
        denyRead: [...(fsRules?.denyRead ?? []), ...secretDenyRead(dirs, own)],
        denyWrite: [...(fsRules?.denyWrite ?? []), ...(setup.readOnlyDirs ?? [])] } } } : {}),
      disallowedTools: [...(setup.disallowedTools ?? []), ...secretReadRules(undefined, own)],
      preCheck: (tool, input) => {
        const file = String(input.file_path ?? input.notebook_path ?? input.path ?? '');
        if (tool !== 'Bash' && file && isSecretPath(file, undefined, own)) return `${file} holds secrets: agents never read or change it.`;
        return guard?.(tool, input) ?? null;
      },
    };
  }

  private roleSetup(s: Session): SessionSetup {
    const p = this.project(s.projectId);
    const ch = this.characters().find((c) => c.name === s.character);
    if (!ch) throw new Error(`character not runnable: ${s.character}`);
    const devs = this.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    const ticket = s.ticketId != null ? this.store.getTicket(s.ticketId) : undefined;
    const ctx: ToolCtx = { team: this, sessionId: s.id, character: s.character, role: s.role, projectId: p.id, ticketId: ticket?.id ?? null, playbookSeen: this.playbook.seenIds(p.id) };
    if (s.role === 'chief') {
      // Spec 2026-12-02: reads every project, writes none; its tools search and read all of them.
      const folders = this.store.listProjects().map((x) => x.path).filter((d) => fs.existsSync(d));
      const crew = this.o.crewMcp ? () => this.o.crewMcp!.register(ctx) : undefined;
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: [...LEAD_NO_EDIT, 'WebFetch', 'WebSearch'], mcpServers: { crew: crewServer(ctx) },
        ...this.readOnly(s, p, p.path, folders), additionalDirectories: folders,
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'chief', project: p, devs, roster: [],
          chief: { overview: overview(this.store, this.memory, Date.now()), earlier: this.earlierChat(s) } }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    const roster = this.roster(p.id).filter((r) => r.name !== s.character || !ticket || r.ticket !== `#${ticket.id} "${ticket.title}"`);
    const run = this.runs.get(p.id);
    const improve = (s.role === 'ideator' || s.role === 'helper') && run
      ? { question: run.question, lead: run.lead, helpers: run.helpers, notPicked: this.notPicked(p.id) }
      : undefined;
    const scratchDir = ticket ? path.join(this.o.home, 'tmp', String(p.id), String(ticket.id)) : undefined;
    const hasBrowserTests = hasPlaywrightTests(p.path);
    // Proof is only asked for when the agent can make it: an app command and a browser (devs: on GitHub projects).
    const canProve = !!p.devCommand && !!this.browser && (s.role !== 'dev' || !!p.githubRepo);
    const memory = this.memory.forPrompt({ projectId: p.id, character: s.character, text: ticket ? `${ticket.title} ${ticket.spec}` : improve?.question ?? '' });
    this.memory.recordUse([...memory.preferences, ...memory.lessons, ...memory.project].map((n) => n.id), { sessionId: s.id, ticketId: ticket?.id ?? null, how: 'prompt' });
    const agentsMd = readAgentsMd(s.cwd ?? p.path);
    // Dev and QA work in sandboxed copies and may try commands; chats and meetings only read the playbook.
    const playbook = this.playbook.promptText(p.id, s.role === 'dev' || s.role === 'qa' ? 'discover' : 'maintain');
    const playbookToRead = this.playbook.promptText(p.id, 'read');
    const designers = this.characters().filter((c) => c.roles.includes('designer') && !c.unsupported).map((c) => c.name);
    const phone = s.role === 'qa' && ticket?.needsNative && p.testing === 'ios' ? ('ios' as const) : undefined;
    const prompt = buildSystemPrompt({ character: ch, role: s.role, project: p, ticket, devs, roster, improve, scratchDir, hasBrowserTests, canProve, memory, agentsMd, playbook, designers, phone });
    const mcpServers = { crew: crewServer(ctx) };
    // Codex reaches the same crew tools over the local MCP server (spec §24).
    const crew = this.o.crewMcp ? () => this.o.crewMcp!.register(ctx) : undefined;
    if (s.role === 'meeting') {
      const m = this.store.getMeeting(s.meetingId ?? -1);
      if (!m) throw new Error('this meeting no longer exists');
      const roleOf = (n: string) => this.characters().find((c) => c.name === n)?.roles.join(', ') ?? '';
      const meeting = `${m.title} (${m.kind}), hosted by ${m.host}. People: ${m.participants.map((n) => `${n} (${roleOf(n)})`).join(', ')}, and the user.`;
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers, ...this.readOnly(s, p, p.path),
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'meeting', project: p, devs, roster: [], memory, agentsMd, playbook: playbookToRead,
          chat: { work: timelineText(timeline(this.store, p.id, s.character)), runningNow: '', earlier: '' }, meeting, host: m.host === s.character }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'chat') {
      const running = this.store.listSessions(p.id).filter((x) => x.character === s.character && x.role !== 'chat' && x.status === 'running');
      const chat = {
        work: timelineText(timeline(this.store, p.id, s.character)),
        runningNow: running.map((x) => `- ${x.title} (${x.role}): working now. What you know of it is as of its last step.`).join('\n'),
        earlier: this.earlierChat(s),
      };
      return {
        cwd: p.path, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers, ...this.readOnly(s, p, p.path),
        systemPromptAppend: buildSystemPrompt({ character: ch, role: 'chat', project: p, devs, roster: [], memory, agentsMd, playbook: playbookToRead, chat }),
        codex: { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'designer') {
      // The check looks at this round's screenshots from the dev and the reviewer.
      const dirs = ticket?.status === 'in_design_check' ? (['dev', 'review'] as const).map((r) => evidenceDir(this.o.home, ticket, r)).filter((d) => fs.existsSync(d)) : [];
      const shots = dirs.flatMap((d) => listProof(d)).filter((x) => x.kind === 'image').map((x) => `- ${x.local}`);
      const seen = shots.length ? `\n\n## Screenshots of this round\n${shots.join('\n')}` : dirs.length || ticket?.status === 'in_design_check' ? '\n\n## Screenshots of this round\n(none: judge from the code and say what you could not see)' : '';
      // The whole ticket's proof (every round and role) is readable: no question to the user per screenshot.
      const proof = ticket ? [path.dirname(evidenceDir(this.o.home, ticket, 'dev'))].filter((d) => fs.existsSync(d)) : [];
      return { cwd: s.cwd ?? p.path, systemPromptAppend: prompt + seen, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        ...this.readOnly(s, p, s.cwd ?? p.path), additionalDirectories: proof, codex: { sandboxMode: 'read-only', writable: [], crew } };
    }
    if (s.role === 'lead' || s.role === 'ideator' || s.role === 'helper') {
      return { cwd: p.path, systemPromptAppend: prompt, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        ...this.readOnly(s, p, p.path), codex: { sandboxMode: 'read-only', writable: [], crew } };
    }
    if (s.role === 'reviewer' && ticket?.worktree) {
      const tmpDir = scratchFor(this.o.home, ticket, '-review');
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofDir = path.dirname(evidenceDir(this.o.home, ticket, 'review'));
      fs.mkdirSync(proofDir, { recursive: true });
      const dev = gitDirsSync(ticket.worktree, p.defaultBranch ?? 'main');
      // A reviewer from before Stage 3.5 works in the dev's worktree: it resumes read-only (no copy of its own).
      const ownCopy = s.cwd && s.cwd !== ticket.worktree ? s.cwd : null;
      const own = ownCopy ? gitDirsSync(ownCopy, p.defaultBranch ?? 'main') : null;
      const review = ownCopy ? this.browserTools(ticket, 'review') : null;
      return {
        cwd: ownCopy ?? ticket.worktree, systemPromptAppend: prompt, permissionMode: 'default', disallowedTools: LEAD_NO_EDIT, mcpServers,
        sandbox: reviewSandbox({ worktree: ticket.worktree, ownCopy: ownCopy ?? tmpDir, ownGitDir: own?.own ?? tmpDir, tmpDir,
          gitDir: dev.common, devGitDir: dev.own, agentCache: this.agentCache() }),
        additionalDirectories: [tmpDir, proofDir],
        preCheck: (tool, input) => (tool === 'Bash' ? deniedGitCommand(String(input.command ?? '')) : null),
        // A branch that never exists: the hooks then refuse every ref change from this session.
        env: {
          PORT: String(ticket.port! + REVIEW_PORT_OFFSET), TMPDIR: tmpDir, CREWROOM_AGENT_BRANCH: `swarm/none-${ticket.id}-review`,
          ...this.agentCacheEnv(), ...(review ? { CREWROOM_PROOF_DIR: review.proofDir } : {}),
        },
        ...(review ? { mcpServers: { ...mcpServers, ...review.mcpServers }, allowedTools: review.allowedTools } : {}),
        // On Codex: writes only in its own copy (cwd), its git data and scratch; an old reviewer reads only.
        codex: ownCopy ? { sandboxMode: 'workspace-write', writable: [own!.own], crew, browser: review?.mcpServers.playwright }
          : { sandboxMode: 'read-only', writable: [], crew },
      };
    }
    if (s.role === 'qa' && ticket && s.cwd) {
      const qaBrowser = this.browserTools(ticket, 'qa');
      const tmpDir = scratchFor(this.o.home, ticket, '-qa');
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofRoot = this.proofRoot(ticket);
      const dirs = gitDirsSync(s.cwd, p.defaultBranch ?? 'main');
      return {
        cwd: s.cwd, systemPromptAppend: prompt, permissionMode: 'acceptEdits',
        sandbox: devSandbox({ worktree: s.cwd, tmpDir, gitDir: dirs.common, worktreeGitDir: dirs.own, userBranches: dirs.userBranches, noRefs: true, agentCache: this.agentCache(), hosts: hostsFor(p.safety) }),
        additionalDirectories: [tmpDir, proofRoot], readOnlyDirs: [proofRoot],
        preCheck: toolGuard({ readOnly: [proofRoot] }),
        disallowedTools: NO_CROSS_SESSION,
        env: { PORT: String(ticket.port! + QA_PORT_OFFSET), TMPDIR: tmpDir, CREWROOM_AGENT_BRANCH: `swarm/none-${ticket.id}-qa`, ...this.agentCacheEnv(), ...(qaBrowser ? { CREWROOM_PROOF_DIR: qaBrowser.proofDir } : {}) },
        mcpServers: { ...mcpServers, ...qaBrowser?.mcpServers },
        allowedTools: qaBrowser?.allowedTools ?? [],
        codex: { sandboxMode: 'workspace-write', writable: [dirs.own], crew, browser: qaBrowser?.mcpServers.playwright },
      };
    }
    if (s.role === 'dev' && ticket?.worktree) {
      // A scratch folder outside the worktree, so quick checks never end up in the commit.
      const tmpDir = scratchDir!;
      fs.mkdirSync(tmpDir, { recursive: true });
      const proofRoot = this.proofRoot(ticket);
      const devBrowser = p.githubRepo ? this.browserTools(ticket, 'dev') : null;
      const env: Record<string, string> = {
        PORT: String(ticket.port), CREWROOM_AGENT_BRANCH: ticket.branch!, TMPDIR: tmpDir, ...this.agentCacheEnv(), ...(devBrowser ? { CREWROOM_PROOF_DIR: devBrowser.proofDir } : {}),
      };
      for (let i = 1; i <= 9; i++) env[`SWARM_PORT_${i}`] = String(ticket.port! + i);
      const dirs = gitDirsSync(ticket.worktree, p.defaultBranch ?? 'main');
      return {
        cwd: ticket.worktree,
        systemPromptAppend: prompt,
        permissionMode: 'acceptEdits',
        sandbox: devSandbox({ worktree: ticket.worktree, tmpDir, gitDir: dirs.common, worktreeGitDir: dirs.own, userBranches: dirs.userBranches, agentCache: this.agentCache(), hosts: hostsFor(p.safety) }),
        // On Codex: commits need the worktree's and the repo's git data; the git hooks still refuse other branches.
        // On Codex (no deny list, and the hooks trust an env var the agent controls): only what a commit on its own
        // branch writes. Never the repo's config, hooks, HEAD or the user's branches (review of 5b, C1).
        codex: { sandboxMode: 'workspace-write', crew, browser: devBrowser?.mcpServers.playwright,
          writable: [dirs.own, `${dirs.common}/objects`, `${dirs.common}/refs/heads/swarm`, `${dirs.common}/logs`, this.agentCache()] },
        additionalDirectories: [tmpDir, proofRoot], readOnlyDirs: [proofRoot],
        preCheck: toolGuard({ readOnly: [proofRoot] }),
        disallowedTools: NO_CROSS_SESSION,
        env,
        mcpServers: { ...mcpServers, ...devBrowser?.mcpServers },
        allowedTools: devBrowser?.allowedTools ?? [],
      };
    }
    // A plain chat session (no ticket): Stage 1 behaviour, no crew tools.
    return { cwd: s.cwd ?? p.path, systemPromptAppend: ch.personality, codex: { sandboxMode: 'workspace-write', writable: [] } };
  }

  /** The session a message to `name` goes to: the one on the same ticket, else their most recent one here. */
  private sessionOf(projectId: number, name: string, ticketId?: number): Session | undefined {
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
  private notPicked(projectId: number): string[] {
    return this.store
      .listProposals(projectId)
      .filter((p) => p.status !== 'open')
      .flatMap((p) => p.features.filter((_, i) => !(p.picked ?? []).includes(i)).map((f) => f.title));
  }

  /** One loop-guard counter per pair of agents in a project, whatever tickets they name. */
  private pairKey(projectId: number, from: string, to: string): string | null {
    if ([from, to].some((n) => n === USER || n === BROADCAST)) return null;
    return `${projectId}:${[from, to].sort().join('|')}`;
  }

  /** Counts a message between two agents; at the limit it pauses both, alerts the user and returns true. */
  private countChatter(projectId: number, key: string, a: string, b: string, ticketId?: number): boolean {
    const n = (this.chatter.get(key) ?? 0) + 1;
    this.chatter.set(key, n);
    if (n < LOOP_LIMIT) return false;
    this.chatter.delete(key);
    this.paused.add(key);
    const sessions = [a, b].map((name) => this.sessionOf(projectId, name)).filter((s): s is Session => !!s);
    for (const s of sessions) void this.mgr.stop(s.id);
    const [x, y] = [a, b].sort();
    const text = `${x} and ${y} exchanged ${LOOP_LIMIT} messages without editing or running anything, so both are paused. Read the team chat, then resume them or message either one.`;
    const sessionIds = sessions.map((s) => s.id);
    this.emit('alert', { projectId, text, sessionIds });
    this.addItem({ projectId, kind: 'alert', sessionIds, ticketId: ticketId ?? null, text });
    return true;
  }

  /** Real work resets an agent's chatter count; the user writing to an agent lifts its pause. */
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

  /** Spec (Phase 2): an agent on a ticket that repeats itself or goes nowhere is paused, and the user decides. */
  private checkStuck(sessionId: number, name: string, input: Record<string, unknown>): void {
    if (this.stuck.has(sessionId)) return;
    const s = this.store.getSession(sessionId);
    if (!s || s.ticketId == null || !['dev', 'reviewer', 'qa', 'designer'].includes(s.role)) return;
    const why = this.stuckWatch.call(sessionId, s.role, name, input);
    if (!why) return;
    this.stuck.set(sessionId, why);
    this.mgr.hold(sessionId); // closed, and nothing wakes it until the user decides
    const text = `${s.character} looks stuck on #${s.ticketId}: ${why}. The work so far is kept.`;
    this.emit('alert', { projectId: s.projectId, text, sessionIds: [sessionId] });
    this.addItem({ projectId: s.projectId, kind: 'stuck', sessionIds: [sessionId], ticketId: s.ticketId, text, options: ['Continue', 'Stop'] });
  }

  /** The user's call on a stuck agent: Stop blocks its ticket; anything else lets it go on (with their words, if any). */
  private unstick(item: InboxItem, answer: string): void {
    const id = item.sessionIds[0];
    const s = this.store.getSession(id);
    const why = this.stuck.get(id) ?? /stuck on #\d+: (.*)\. The work so far is kept\./.exec(item.text)?.[1] ?? 'looked stuck';
    const t = item.ticketId != null ? this.store.getTicket(item.ticketId) : undefined;
    // Only while the agent is still on that ticket's work (not merged, abandoned or handed on since).
    const current = !!s && !!t && s.ticketId === t.id && t.status !== 'merged' && t.status !== 'blocked';
    if (!current) { this.forgetStuck(id); return; }
    this.stuck.delete(id);
    this.stuckWatch.reset(id);
    if (/^stop[.!]?$/i.test(answer.trim())) {
      this.mgr.release(id);
      this.blockTicket(t.id, `Stopped by you: ${s.character} looked stuck (${why}).`);
      return;
    }
    const note = answer.trim() === 'Continue' ? '' : ` The user says: ${answer.trim()}`;
    this.mgr.release(id, `You were paused because you ${why}. Step back: what is blocking you? Try a different approach, or ask the user (ask_human) if you need a decision.${note}`);
  }

  private watch(se: StoredEvent): void {
    const e = se.event;
    if (e.kind === 'tool_call') this.checkStuck(se.sessionId, e.name, (e.input ?? {}) as Record<string, unknown>);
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
        // Read the chat for memory once it has been quiet for a while (each turn restarts the wait).
        clearTimeout(this.chatTimers.get(s.id));
        this.chatTimers.set(s.id, setTimeout(() => { this.chatTimers.delete(s.id); void this.learnFromChat(s.id); void this.summarizeChat(s.id); }, this.chatQuietMs));
      }
      if (s?.role === 'helper') this.runs.get(s.projectId)?.done.add(s.id);
      // A stopped turn was ended on purpose (the verdict is in and the session closed, or you stopped it): not a miss.
      if ((s?.role === 'reviewer' || s?.role === 'qa' || s?.role === 'designer') && s.ticketId != null && !e.stopped) this.checkVerdictGiven(s);
      return;
    }
    const isWork = e.kind === 'tool_call' && WORK_TOOLS.has(e.name);
    if (!isWork && e.kind !== 'user_text') return;
    const name = this.store.getSession(se.sessionId)?.character;
    if (!name) return;
    const involves = (k: string) => k.split(':')[1].split('|').includes(name);
    for (const k of [...this.chatter.keys()]) if (involves(k)) this.chatter.delete(k);
    if (e.kind === 'user_text') for (const k of [...this.paused]) if (involves(k)) this.paused.delete(k);
  }

  private async dispatch(projectId: number): Promise<void> {
    const p = this.store.getProject(projectId);
    if (!p?.defaultBranch) return;
    let tickets = this.store.listTickets(projectId);
    const merged = new Set(tickets.filter((t) => t.status === 'merged').map((t) => t.id));
    for (const t of tickets.filter((x) => x.status === 'approved')) {
      tickets = this.store.listTickets(projectId);
      // Without GitHub, in_review means "waiting for the user's merge", not agent work.
      const busy = tickets.filter((x) => BUSY.includes(x.status) && (p.githubRepo || x.status !== 'in_review')).length;
      if (busy >= p.maxConcurrent) return;
      if (!t.dependsOn.every((dep) => merged.has(dep))) continue;
      // Two tickets changing the same files at once end in a merge conflict: the later one waits.
      if (waitsFor(t, tickets)) continue;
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
    const used = new Set(tickets.filter((x) => x.port != null && ACTIVE.includes(x.status)).map((x) => (x.port! - (this.o.portBase ?? PORT_BASE)) / PORT_STEP));
    let slot = 0;
    while (used.has(slot) && slot < MAX_SLOTS) slot++;
    const port = (this.o.portBase ?? PORT_BASE) + slot * PORT_STEP;
    const branch = `swarm/${t.id}-${slug(t.title)}`;
    const worktree = path.join(this.o.home, 'worktrees', String(p.id), String(t.id));
    try {
      await this.lock(p.id).run(async () => {
        // On GitHub, start from what is merged there: the project folder's main can be behind (pulled late, or not at all).
        let base = p.defaultBranch!;
        if (p.githubRepo) {
          await fetchBranch(p.path, base).then(() => { base = `origin/${base}`; },
            (e) => console.error(`#${t.id} starts from the local ${base}: fetching it failed:`, (e as Error).message));
        }
        await createWorktree(p.path, worktree, branch, base);
      });
    } catch (e) {
      this.blockTicket(t.id, `Could not create the worktree: ${(e as Error).message}`);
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

  /** The ticket's designer if still available, else the designer with the fewest open design tickets; ties by name. */
  /** @internal */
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
