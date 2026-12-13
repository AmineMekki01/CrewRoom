import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { appDescribe, appHandlers, appShapes } from './appTools';
import { chiefDescribe, chiefHandlers, chiefShapes, projectNamed, ticketLine, ticketText } from './chiefTools';
import type { Store } from '../data/store';
import type { Character, ChiefHit, CriterionCheck, Feature, Handin, MeetingOutcome, MemoryNote, Message, NoteKind, Proposal, RecallResult, Role, Ticket, TicketDraft } from '../../shared/types';
import type { Finding, VerdictInput } from './pipeline';
import { SECTIONS, type SectionId } from '../../shared/playbook';

/** What the crew tools need from the team orchestrator (Team implements it; tests fake it). */
export interface TeamPort {
  store: Store;
  characters(): Character[];
  proposePlan(projectId: number, leadSessionId: number, drafts: TicketDraft[]): Ticket[];
  setTicketStatus(ticketId: number, status: 'in_review' | 'blocked', notes: string, by: string, done?: Handin): Promise<Ticket>;
  rosterText(projectId: number): string;
  sendMessage(projectId: number, from: string, to: string, text: string, ticketId?: number): Message;
  readMessages(projectId: number, name: string): Message[];
  askHuman(projectId: number, sessionId: number, from: string, text: string, options?: string[]): number;
  proposeFeatures(projectId: number, sessionId: number, features: Feature[]): Proposal;
  submitVerdict(ctx: ToolCtx, v: VerdictInput): Promise<Ticket>;
  runTests(ctx: ToolCtx, script: string, installBrowsers?: boolean, repo?: string): Promise<string>;
  submitDesignBrief(ctx: ToolCtx, brief: string): Ticket;
  submitDesignCheck(ctx: ToolCtx, v: { summary: string; findings: Finding[] }): Promise<Ticket>;
  /** Starts the caller's app on its port; resolves with the URL. */
  startApp(ctx: ToolCtx): Promise<{ url: string; also: { name: string; url: string; own?: boolean }[] }>;
  stopApp(ctx: ToolCtx): void;
  appLogs(ctx: ToolCtx, repo?: string): string;
  remember(ctx: ToolCtx, i: { text: string; kind: Exclude<NoteKind, 'preference'>; scope: 'project' | 'me'; replaces?: number }): MemoryNote;
  recall(ctx: ToolCtx, query: string): Promise<RecallResult>;
  /** A session's history as text, or null when the session isn't in the caller's project. */
  history(ctx: ToolCtx, sessionId: number, from: number, to: number): string | null;
  /** The chief (spec 2026-12-02): search everything, read any session page by page, ask a character. */
  searchAll(query: string, o: { projectId?: number; from?: number; to?: number }): Promise<ChiefHit[]>;
  page(sessionId: number, fromEvent?: number): { text: string; next: number | null };
  askFromChief(ctx: ToolCtx, projectId: number, character: string, question: string): string;
  /** Meetings (spec §26): the host's outcome. */
  endMeeting(ctx: ToolCtx, outcome: MeetingOutcome): void;
  /** From a chat (spec §25): one planned ticket, next to any pending plan. */
  proposeTicket(projectId: number, from: string, draft: { title: string; spec: string; acceptance: string[]; assignee?: string }): Ticket;
  /** From a chat: an instruction into the character's own live work on an open ticket. */
  tellTicket(ctx: ToolCtx, ticketId: number, text: string): void;
  /** The project playbook: a new version of one section, by the calling character. */
  updatePlaybook(ctx: ToolCtx, section: string, text: string, reason: string, repo?: string): void;
  /** Phone checks (QA on a ticket marked for one): the iPhone Simulator. */
  nativeFor(ctx: ToolCtx): boolean;
  startNative(ctx: ToolCtx): Promise<string>;
  runFlow(ctx: ToolCtx, flow: string): Promise<string>;
  nativeScreenshot(ctx: ToolCtx, name?: string): Promise<string>;
  phoneAppearance(ctx: ToolCtx, mode: 'light' | 'dark'): Promise<string>;
  stopNative(ctx: ToolCtx): void;
}

/** Who is calling: fixed per session, so an agent can't act as someone else. */
export interface ToolCtx {
  team: TeamPort; sessionId: number; character: string; role: Role; projectId: number; ticketId: number | null;
  /** The playbook version this session has read, per section (a change made from an older one is refused). */
  playbookSeen?: Record<string, number | null>;
}

const draftShape = z.object({
  key: z.string().describe('Short id for this ticket inside the plan, used by dependsOn'),
  title: z.string(),
  spec: z.string().describe('What to build and why, in enough detail for a dev who has not seen the spec'),
  acceptance: z.array(z.string()).describe('Checkable acceptance criteria'),
  dependsOn: z.array(z.string()).describe('Keys of tickets that must be merged first'),
  assignee: z.string().describe('Name of the dev to build it'),
  needsDesign: z.boolean().optional().describe('True when it adds or changes what users see (screens, flows, wording): the designer writes a brief first and checks the result'),
  needsNative: z.boolean().optional().describe('Only when the project tests natively: true when the change behaves differently on a phone than in a browser, so QA also checks it on one'),
  touches: z.array(z.string()).optional().describe('Files or folders it will likely change, as specific as you can (e.g. "App.js", "src/list/Item.tsx"); never the repo root or a whole top-level folder like "src/". Tickets that share some never run at the same time; a ticket without any runs alongside everything'),
  repo: z.string().optional().describe('Only in a project with several repos: the name of the repo this ticket changes. A small change that makes no sense in halves and must land in several repos names them in merge order, separated by commas ("api, web"): one dev changes them all and one PR is opened per repo'),
});

export const shapes = {
  create_tickets: { tickets: z.array(draftShape) },
  submit_design_brief: { brief: z.string().describe('Who it is for and the job it does; layout; states (empty, loading, error, long text, small screen); exact wording; how it fits the existing look') },
  list_tickets: {},
  get_ticket: { id: z.number() },
  update_ticket: {
    id: z.number(), status: z.enum(['in_review', 'blocked']), notes: z.string().optional().describe('For blocked: what is missing'),
    what: z.string().optional().describe('in_review: what changed, 1-3 short lines'),
    how_tested: z.string().optional().describe('in_review: how you tested it, 1-3 short lines'),
    why: z.string().optional().describe('in_review: why it was needed, one line'),
    check: z.string().optional().describe('in_review: what the user should look at themselves before merging, one line'),
    decisions: z.array(z.string()).optional().describe('in_review: choices you made that others should know later, one line each'),
    skip_checks: z.array(z.object({ script: z.string(), why: z.string() })).optional()
      .describe('in_review: only for a check that fails without your change too (Crewroom runs typecheck, build and test before review): the script and why'),
    replies: z.array(z.object({ comment: z.number().describe('Its number in the list you were given'), reply: z.string().describe('What you changed, or why you did not: a line or two') })).optional()
      .describe('in_review: only when you were sent comments teammates left on the PR: your answer to every one. Crewroom posts them there'),
  },
  team_status: {},
  send_message: {
    to: z.string().describe('A teammate\'s name, "you" for the user, or "all" (avoid: it costs every agent tokens)'),
    text: z.string(),
    ticket: z.number().optional().describe('The ticket this is about; defaults to yours'),
  },
  read_messages: {},
  ask_human: { text: z.string(), options: z.array(z.string()).optional().describe('Choices to offer, if the answer is one of a few') },
  propose_features: {
    features: z.array(z.object({
      title: z.string(),
      problem: z.string().describe('The user problem it solves'),
      approach: z.string().describe('How it would be built'),
      effort: z.enum(['S', 'M', 'L']),
      risks: z.string(),
    })).describe('Ranked, best first'),
  },
  submit_review: {
    verdict: z.enum(['approved', 'changes_needed']).optional().describe('QA only; a review is changes_needed exactly when a finding is blocking'),
    summary: z.string().optional().describe('Reviewer: one line of overall judgement'),
    findings: z.array(z.object({
      severity: z.enum(['blocking', 'should_fix', 'nit']),
      file: z.string().optional(), line: z.number().optional().describe('A line in the new version of the file, inside the diff'),
      text: z.string().describe('One line: what is wrong and what to do'),
    })).optional().describe('Reviewer: only real findings'),
    questions: z.array(z.string()).optional(),
    notes: z.string().optional(),
    scenarios: z.array(z.object({
      name: z.string(), ok: z.boolean(),
      steps: z.string().optional(), expected: z.string().optional(), actual: z.string().optional(),
    })).optional().describe('QA: every scenario of your test plan and its result (steps/expected/actual for failures)'),
    skipped: z.array(z.object({ name: z.string(), reason: z.string() })).optional().describe('QA: planned checks you did not run, and why'),
    criteria: z.array(z.object({ criterion: z.string(), met: z.union([z.boolean(), z.literal('unverified')]).describe("'unverified' when you can't check it (e.g. something only QA's browser run shows): never false for that"), proof: z.string().describe('What shows it: a test, a command and its output, what you saw') }))
      .optional().describe('Reviewer: every acceptance criterion of the ticket, met or not, with its proof'),
    unverified: z.array(z.string()).optional().describe('Checks the acceptance criteria need that you could not run, even with run_tests, each with why. Never count these as passed'),
    scenarios_passed: z.number().optional().describe('QA: scenarios that passed'),
    scenarios_total: z.number().optional().describe('QA: scenarios you ran'),
  },
  submit_design_check: {
    summary: z.string().describe('One line: does the build match the brief and work for users?'),
    findings: z.array(z.object({ severity: z.enum(['blocking', 'should_fix', 'nit']), text: z.string() })).describe('Only real findings; empty when none'),
  },
  ...appShapes,
  remember: {
    text: z.string().max(300).describe('One fact, one or two short lines (under 300 characters), specific (files, values, commands)'),
    kind: z.enum(['work', 'fix', 'decision', 'convention', 'lesson']),
    scope: z.enum(['project', 'me']).describe('project: a fact about this code base · me: a lesson for yourself'),
    replaces: z.number().optional().describe('The id of a note this one corrects (n12 → 12): the old one stops being used'),
  },
  recall: { query: z.string().describe('What you want to know, in a few words') },
  get_history: { session_id: z.number(), from_event: z.number(), to_event: z.number() },
  propose_ticket: {
    title: z.string(), spec: z.string().describe('What to build and why, in a few lines'),
    acceptance: z.array(z.string()).describe('How to know it is done'), assignee: z.string().optional().describe('A dev; defaults to you if you are a dev'),
    project: z.string().optional().describe('Chief only: the project it is for (its name)'),
    repo: z.string().optional().describe('Only in a project with several repos: the name of the repo this ticket changes. A small change that makes no sense in halves and must land in several repos names them in merge order, separated by commas ("api, web"): one dev changes them all and one PR is opened per repo'),
    touches: z.array(z.string()).optional().describe('Files or folders it will likely change, as specific as you can (e.g. "App.js", "src/list/Item.tsx"); never the repo root or a whole top-level folder like "src/". Tickets that share some never run at the same time; a ticket without any runs alongside everything'),
  },
  ...chiefShapes,
  tell_ticket: { ticket: z.number().describe('A ticket you are working on now'), text: z.string().describe('The instruction, as the user gave it') },
  end_meeting: {
    summary: z.string().describe('Two or three sentences: what was discussed and where it landed'),
    decisions: z.array(z.string()).describe('What was decided, one line each'),
    open_questions: z.array(z.string()).describe('What is still open'),
    actions: z.array(z.object({
      kind: z.enum(['ticket', 'help']).describe('ticket: new work · help: a teammate helps on a live ticket'),
      title: z.string(), detail: z.string().describe('What to do, in a few lines'),
      assignee: z.string().optional().describe('ticket: who should build it'), helper: z.string().optional().describe('help: who helps'),
      ticket: z.number().optional().describe('help: the live ticket'),
    })),
  },
  update_playbook: {
    section: z.enum(SECTIONS.map((s) => s.id) as [SectionId, ...SectionId[]]),
    text: z.string().describe('The whole section as it should read now: short steps and exact commands'),
    reason: z.string().describe('Why it changed, in one line: what failed or what you worked out'),
    repo: z.string().optional().describe("Only in a project with several repos: the repo this section is about. Left out: your ticket's repo, or the project page (what spans repos) when you have no ticket"),
  },
};

export const describe: Record<keyof typeof shapes, string> = {
  create_tickets: 'Lead only: propose the whole ticket plan at once. The user reviews and approves it before work starts.',
  submit_design_brief: 'Designer only, while a ticket is in design: the brief the dev builds from. Once.',
  list_tickets: 'List the project tickets with status and assignee.',
  get_ticket: 'Read one ticket in full.',
  update_ticket: 'Set your own ticket to in_review (work committed and tested) or blocked (say why in notes).',
  team_status: 'Who is working on what right now.',
  send_message: 'Message a teammate directly. Use it when your work touches theirs. Keep it short; do work between messages.',
  read_messages: 'Read your unread messages (messages that arrive while you work are also shown to you directly).',
  ask_human: 'Ask the user a question. It goes to their inbox and does not block you: keep working on what you can; the answer arrives as a message.',
  propose_features: 'Lead of an Improve run only: propose the ranked features once. The user picks which to build.',
  submit_review: 'Reviewer or QA only: give your verdict on the ticket\'s PR, once. Crewroom posts it on the PR.',
  submit_design_check: 'Designer only, during a design check: your verdict on the built design, once. Crewroom posts it on the PR.',
  ...appDescribe,
  remember: 'Save a memory note for future work: a fact about this project, or a lesson for yourself. Use replaces to correct a wrong or outdated note.',
  recall: 'Search the team\'s memory notes and past history (by keyword and meaning).',
  get_history: 'Read the full history behind a recall hit: a session\'s events from_event..to_event.',
  propose_ticket: 'Chat only: when the user agrees on new work, put it on the Board as a planned ticket for them to approve.',
  ...chiefDescribe,
  tell_ticket: 'Chat only: pass the user\'s instruction to your live work on a ticket (it gets it at its next step).',
  end_meeting: 'Meeting host only, when asked to wrap up: the summary, decisions, open questions and action items. The user picks what to keep.',
  update_playbook: 'Fix or fill in the project playbook (how this project is set up, run and checked). Use it whenever a step was wrong or you had to work something out, so the next agent does not hit it again.',
};

export const TOOL_NAMES = Object.keys(shapes) as (keyof typeof shapes)[];

const PHONE_TOOLS: string[] = ['start_native', 'run_flow', 'native_screenshot', 'phone_appearance', 'stop_native'];
const CHIEF_TOOLS: string[] = ['search', 'read_session', 'tickets', 'ticket', 'propose_ticket', 'ask'];

/** The tools a session sees: the chief only its own; the phone ones only where a phone check applies. */
export function toolNamesFor(ctx: ToolCtx): (keyof typeof shapes)[] {
  if (ctx.role === 'chief') return TOOL_NAMES.filter((n) => CHIEF_TOOLS.includes(n));
  return TOOL_NAMES.filter((n) => (!PHONE_TOOLS.includes(n) || ctx.team.nativeFor(ctx)) && (n === 'propose_ticket' || !CHIEF_TOOLS.includes(n)));
}

export type Handler = (ctx: ToolCtx, args: any) => Promise<string>;

/** The crew tools as plain functions. Errors come back as text starting with "Error:" so the agent can fix them. */
export const handlers: Record<keyof typeof shapes, Handler> = {
  async create_tickets(ctx, { tickets }: { tickets: TicketDraft[] }) {
    if (ctx.role !== 'lead') return 'Error: only the lead can create tickets.';
    const devs = ctx.team.characters().filter((c) => c.roles.includes('dev') && !c.unsupported).map((c) => c.name);
    const wrong = tickets.filter((t) => !devs.includes(t.assignee));
    if (wrong.length) return `Error: ${wrong.map((t) => t.assignee).join(', ')} can't take dev tickets. Assign to one of: ${devs.join(', ')}.`;
    let made: Ticket[];
    try {
      made = ctx.team.proposePlan(ctx.projectId, ctx.sessionId, tickets);
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
    return `Proposed ${made.length} ticket${made.length === 1 ? '' : 's'}. The user will review and approve the plan.\n${made.map(ticketLine).join('\n')}`;
  },
  async submit_design_brief(ctx, { brief }: { brief: string }) {
    try {
      ctx.team.submitDesignBrief(ctx, brief);
      return 'Your brief is on the ticket; the dev builds from it. You check the result after the code review.';
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async list_tickets(ctx) {
    const all = ctx.team.store.listTickets(ctx.projectId);
    return all.length ? all.map(ticketLine).join('\n') : 'No tickets yet.';
  },
  async get_ticket(ctx, { id }: { id: number }) {
    const t = ctx.team.store.getTicket(id);
    return t && t.projectId === ctx.projectId ? ticketText(t) : `Error: no ticket #${id} in this project.`;
  },
  async update_ticket(ctx, { id, status, notes, what, how_tested, why, check, decisions, skip_checks, replies }: { id: number; status: 'in_review' | 'blocked'; notes?: string; what?: string; how_tested?: string; why?: string; check?: string; decisions?: string[]; skip_checks?: { script: string; why: string }[]; replies?: { comment: number; reply: string }[] }) {
    if (ctx.role !== 'dev') return 'Error: only the dev of a ticket hands it in or blocks it. Give your verdict with your own tool.';
    if (ctx.ticketId !== id) return `Error: you can only update your own ticket${ctx.ticketId ? ` (#${ctx.ticketId})` : ''}.`;
    try {
      const t = await ctx.team.setTicketStatus(id, status, notes ?? what ?? '', ctx.character, what || how_tested || why || check || decisions || skip_checks || replies ? { what: what ?? '', howTested: how_tested ?? '', why, check, decisions, skipChecks: skip_checks, replies } : undefined);
      return `Ticket #${t.id} is now ${t.status}.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async team_status(ctx) {
    return ctx.team.rosterText(ctx.projectId) || 'Nobody is working right now.';
  },
  async send_message(ctx, { to, text, ticket }: { to: string; text: string; ticket?: number }) {
    if (ctx.role === 'meeting') return 'Error: in a meeting, say it in the room; the user keeps what matters at wrap-up.';
    try {
      ctx.team.sendMessage(ctx.projectId, ctx.character, to, text, ticket ?? ctx.ticketId ?? undefined);
      return to === 'you' ? 'Sent to the user (shown in the team chat).' : `Sent to ${to}.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async read_messages(ctx) {
    if (ctx.role === 'meeting') return 'Error: in a meeting, say it in the room; the user keeps what matters at wrap-up.';
    const unread = ctx.team.readMessages(ctx.projectId, ctx.character);
    return unread.length ? unread.map((m) => `${m.from}${m.ticketId ? ` (#${m.ticketId})` : ''}: ${m.text}`).join('\n') : 'No new messages.';
  },
  async ask_human(ctx, { text, options }: { text: string; options?: string[] }) {
    if (ctx.role === 'meeting') return 'Error: in a meeting, say it in the room; the user keeps what matters at wrap-up.';
    ctx.team.askHuman(ctx.projectId, ctx.sessionId, ctx.character, text, options);
    return 'Asked. The answer will arrive as a message from you.';
  },
  async propose_features(ctx, { features }: { features: Feature[] }) {
    if (ctx.role !== 'ideator') return 'Error: only the lead of an ideation run can propose features.';
    ctx.team.proposeFeatures(ctx.projectId, ctx.sessionId, features);
    return `Proposed ${features.length} feature${features.length === 1 ? '' : 's'}. The user will pick which ones to build.`;
  },
  async submit_review(ctx, a: {
    verdict?: 'approved' | 'changes_needed'; notes?: string; scenarios_passed?: number; scenarios_total?: number;
    summary?: string; findings?: Finding[]; questions?: string[];
    scenarios?: { name: string; ok: boolean; steps?: string; expected?: string; actual?: string }[]; skipped?: { name: string; reason: string }[];
    unverified?: string[]; criteria?: CriterionCheck[];
  }) {
    if (ctx.role !== 'reviewer' && ctx.role !== 'qa') return 'Error: only the reviewer or QA of a ticket can submit a review.';
    const acceptance = ctx.role === 'reviewer' && ctx.ticketId != null ? ctx.team.store.getTicket(ctx.ticketId)?.acceptance ?? [] : [];
    // Reviewers rephrase a little (a checkbox, numbering, case, a final period): compare the words only.
    const norm = (x: string) => x.toLowerCase().replace(/^[\s\-*\d.)\[\]x]+/, '').replace(/[`*_"']/g, '').replace(/[.!;:,\s]+$/, '').replace(/\s+/g, ' ').trim();
    const given = (a.criteria ?? []).map((c) => norm(c.criterion));
    const missing = given.length >= acceptance.length ? [] : acceptance.filter((x) => !given.includes(norm(x)));
    if (missing.length) return `Error: go through every acceptance criterion in criteria (missing: ${missing.join('; ')}), each met or not with its proof.`;
    const scenarios = a.scenarios_total != null ? { passed: a.scenarios_passed ?? 0, total: a.scenarios_total } : undefined;
    if (ctx.role === 'reviewer' && a.summary == null) return 'Error: give a one-line summary, and your findings (or an empty list).';
    try {
      await ctx.team.submitVerdict(ctx, ctx.role === 'reviewer'
        ? { summary: a.summary, findings: a.findings ?? [], questions: a.questions, unverified: a.unverified, criteria: a.criteria }
        : a.scenarios
          ? { ok: a.verdict !== 'changes_needed', summary: a.summary ?? a.notes ?? '', results: a.scenarios, skipped: a.skipped, unverified: a.unverified }
          : { ok: a.verdict === 'approved', notes: a.notes ?? '', ...(scenarios ? { scenarios } : {}), unverified: a.unverified });
      return 'Your verdict was posted on the PR. You are done with this ticket.';
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async submit_design_check(ctx, { summary, findings }: { summary: string; findings: Finding[] }) {
    try {
      await ctx.team.submitDesignCheck(ctx, { summary, findings: findings ?? [] });
      return 'Your design check was posted on the PR. You are done with this ticket.';
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  ...appHandlers,
  async remember(ctx, i: { text: string; kind: Exclude<NoteKind, 'preference'>; scope: 'project' | 'me'; replaces?: number }) {
    if (ctx.role === 'meeting') return 'Error: in a meeting, say it in the room; the user keeps what matters at wrap-up.';
    try {
      return `Saved as n${ctx.team.remember(ctx, i).id}.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async recall(ctx, { query }: { query: string }) {
    const r = await ctx.team.recall(ctx, query);
    if (!r.notes.length && !r.history.length) return 'Nothing found.';
    return [
      ...r.notes.map((n) => `[n${n.id}] (${n.scope}/${n.kind}) ${n.text}`),
      ...r.history.map((h) => `[s${h.sessionId} e${h.firstEvent}-e${h.lastEvent}] ${h.character}: ${h.text.replace(/\s+/g, ' ').slice(0, 300)}`),
      'Use get_history(session_id, from_event, to_event) for the full detail.',
    ].join('\n');
  },
  ...chiefHandlers,
  async propose_ticket(ctx, d: { title: string; spec: string; acceptance: string[]; assignee?: string; touches?: string[]; project?: string; repo?: string }) {
    if (ctx.role !== 'chat' && ctx.role !== 'chief') return 'Error: only a chat proposes single tickets; the lead plans with create_tickets.';
    let projectId = ctx.projectId;
    if (ctx.role === 'chief') {
      if (!d.project) return 'Error: say which project the ticket is for (project).';
      const p = projectNamed(ctx, d.project);
      if (typeof p === 'string') return p;
      projectId = p.id;
    }
    try {
      const t = ctx.team.proposeTicket(projectId, ctx.character, d);
      return `Proposed #${t.id} (waiting for your approval on the Board).`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async tell_ticket(ctx, { ticket, text }: { ticket: number; text: string }) {
    if (ctx.role !== 'chat') return 'Error: only a chat can pass instructions to work.';
    try {
      ctx.team.tellTicket(ctx, ticket, text);
      return `Passed to your work on #${ticket}.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async end_meeting(ctx, a: { summary: string; decisions: string[]; open_questions: string[]; actions: MeetingOutcome['actions'] }) {
    if (ctx.role !== 'meeting') return 'Error: only a meeting host can end a meeting.';
    try {
      ctx.team.endMeeting(ctx, { summary: a.summary, decisions: a.decisions ?? [], openQuestions: a.open_questions ?? [], actions: a.actions ?? [] });
      return 'The meeting is wrapped up. The user picks what to keep.';
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async update_playbook(ctx, a: { section: string; text: string; reason: string; repo?: string }) {
    if (ctx.role === 'chat' || ctx.role === 'meeting') return 'Error: the playbook is kept by the people doing the work; tell the user what should change.';
    if (!a.text?.trim()) return 'Error: to clear a section, ask the user; it is theirs to clear.';
    if (!a.reason?.trim()) return 'Error: say in one line why it changed.';
    try {
      ctx.team.updatePlaybook(ctx, a.section, a.text, a.reason, a.repo);
      return `Updated the playbook's ${a.section} section. Agents that start from now on see it.`;
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
  async get_history(ctx, { session_id, from_event, to_event }: { session_id: number; from_event: number; to_event: number }) {
    const h = ctx.team.history(ctx, session_id, from_event, to_event);
    return h == null ? 'Error: no such session in this project.' : h || '(nothing in that range)';
  },
};

async function run(name: keyof typeof shapes, ctx: ToolCtx, args: unknown) {
  let text: string;
  try {
    text = await handlers[name](ctx, args);
  } catch (e) {
    text = `Error: ${(e as Error).message}`;
  }
  return { content: [{ type: 'text' as const, text }], isError: text.startsWith('Error:') };
}

/** One in-process MCP server per session, named "crew"; its tools appear to the agent as mcp__crew__<name>. */
export function crewServer(ctx: ToolCtx) {
  return createSdkMcpServer({
    name: 'crew',
    tools: toolNamesFor(ctx).map((name) => tool(name, describe[name], shapes[name], (args) => run(name, ctx, args))),
  });
}
