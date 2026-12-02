import { applyOps, notePrompt, parseOps, type Complete, type LearnInput } from './noteWriter';
import { chatSummaryPrompt, monthRange, monthSummaryPrompt, monthsToRollUp, ticketSummaryPrompt } from './summaries';
import type { Team } from '../crew/team';
import { USER } from '../../shared/crew';
import type { MemoryNote, Ticket } from '../../shared/types';

/**
 * How the crew learns (spec §22, §25, 2026-12-02): memory notes and summaries from merged tickets and quiet chats.
 * Everything here runs on the cheap model, never throws into the work it follows, and does nothing without a model.
 */
export class Learning {
  constructor(private team: Team, private complete?: Complete) {}

  /** A ticket was merged (locally or on GitHub): keep its decisions, learn from it, and summarize it. */
  afterMerge(t: Ticket): void {
    this.keepDecisions(t);
    void this.learnFrom(t.id);
    void this.summarizeTicket(t.id);
  }

  /** A chat turn ended: read the chat once it has been quiet for a while (each turn restarts the wait). */
  chatTurnEnded(sessionId: number): void {
    clearTimeout(this.chatTimers.get(sessionId));
    this.chatTimers.set(sessionId, setTimeout(() => { this.chatTimers.delete(sessionId); void this.learnFromChat(sessionId); void this.summarizeChat(sessionId); }, this.chatQuietMs));
  }

  /** A merged ticket's decisions (from the dev's hand-in) become project notes: the team and you can find them later. */
  keepDecisions(t: Ticket): void {
    for (const d of t.handin?.decisions ?? []) {
      if (d.trim()) this.team.memory.addNote({ scope: 'project', projectId: t.projectId, kind: 'decision', text: d, ticketId: t.id, origin: 'agent', author: t.assignee });
    }
  }

  /** Tickets already learned from this run (merge and GitHub poll can both report one). */
  private learned = new Set<number>();

  /** Quiet time after which a chat is read for memory notes (spec §25). */
  chatQuietMs = 10 * 60_000;

  private chatTimers = new Map<number, ReturnType<typeof setTimeout>>();

  /**
   * Spec §25: the new part of a chat (after what was already learned) becomes memory notes. The user's chat
   * messages are their own words, so preferences may come from them (quote rule, §22). Never throws.
   */
  async learnFromChat(sessionId: number): Promise<MemoryNote[]> {
    const s = this.team.store.getSession(sessionId);
    if (!s || (s.role !== 'chat' && s.role !== 'chief') || !this.complete) return [];
    const after = s.learnedEvent; // kept in the database: a restart doesn't learn the same part twice
    const events = this.team.store.listEvents(sessionId).filter((e) => e.id > after);
    const userWords = events.flatMap(({ event: e }) => (e.kind === 'user_text' ? [e.text] : []));
    if (!events.length || !userWords.length) return [];
    this.team.store.updateSession(sessionId, { learnedEvent: events[events.length - 1].id });
    try {
      const existing = [...this.team.memory.keywordNotes(userWords.join(' '), s.projectId, undefined, 20),
        ...this.team.memory.listNotes({ scope: 'character', character: s.character }).slice(0, 5)];
      const input: LearnInput = { projectId: s.projectId, userWords, participants: [s.character],
        transcript: [{ sessionId, character: s.character, role: s.role, events }], existing: existing.filter((n, i) => existing.findIndex((x) => x.id === n.id) === i) };
      const notes = applyOps(this.team.memory, parseOps(await this.complete(notePrompt(input))), input);
      if (notes.length) {
        this.team.addItem({ projectId: s.projectId, kind: 'memory', sessionIds: [sessionId],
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
    const t = this.team.store.getTicket(ticketId);
    if (!t || !this.complete || this.team.memory.getSummary(t.projectId, 'ticket', String(t.id))) return;
    try {
      const transcript = (['dev', 'reviewer', 'qa'] as const).flatMap((role) => {
        const s = this.team.store.sessionForTicket(t.id, role);
        return s ? [{ sessionId: s.id, character: s.character, role, events: this.team.store.listEvents(s.id) }] : [];
      });
      const userWords = this.team.store.listMessages(t.projectId).filter((m) => m.ticketId === t.id && m.from === USER).map((m) => m.text);
      const text = await this.complete(ticketSummaryPrompt(t, transcript, userWords));
      this.team.memory.putSummary({ projectId: t.projectId, kind: 'ticket', ref: String(t.id), periodStart: t.createdAt, periodEnd: t.updatedAt, text });
    } catch (e) {
      console.error(`memory: summarizing #${ticketId} failed:`, (e as Error).message);
    }
  }

  /** A chat's summary (a character's or the chief's), rewritten as the chat grows. Never throws. */
  async summarizeChat(sessionId: number): Promise<void> {
    const s = this.team.store.getSession(sessionId);
    if (!s || s.role !== 'chat' || !this.complete) return; // the chief's own chats are never its sources
    const events = this.team.store.listEvents(sessionId);
    if (!events.length) return;
    try {
      const text = await this.complete(chatSummaryPrompt(s.character, { sessionId, character: s.character, role: s.role, events }));
      this.team.memory.putSummary({ projectId: s.projectId, kind: 'chat', ref: String(s.id), periodStart: s.createdAt, periodEnd: events[events.length - 1].ts, text });
    } catch (e) {
      console.error(`memory: summarizing the chat with ${s.character} failed:`, (e as Error).message);
    }
  }

  /** Merged tickets from before summaries existed, one at a time (each is one cheap-model call). */
  async backfillSummaries(): Promise<void> {
    if (!this.complete) return;
    for (const p of this.team.store.listProjects()) {
      for (const t of this.team.store.listTickets(p.id)) if (t.status === 'merged') await this.summarizeTicket(t.id);
    }
  }

  /** Each finished month with ticket or chat summaries gets one month summary per project. Never throws. */
  async rollUpMonths(now = Date.now()): Promise<void> {
    if (!this.complete) return;
    for (const { projectId, ym: month } of monthsToRollUp(this.team.store.db, now)) {
      const [from, to] = monthRange(month);
      try {
        const text = await this.complete(monthSummaryPrompt(this.team.store.getProject(projectId)?.name ?? '', month, this.team.memory.summariesBetween(projectId, from, to)));
        this.team.memory.putSummary({ projectId, kind: 'month', ref: month, periodStart: from, periodEnd: to - 1, text });
      } catch (e) {
        console.error(`memory: summarizing ${month} failed:`, (e as Error).message);
      }
    }
  }

  /**
   * Spec §22: after a merge, the note writer turns the ticket's sessions, verdicts and the user's words into memory
   * notes. Once per ticket; never throws (a merge must not depend on it). No model configured = no learning.
   */
  async learnFrom(ticketId: number): Promise<MemoryNote[]> {
    if (!this.complete || this.learned.has(ticketId)) return [];
    this.learned.add(ticketId);
    try {
      const t = this.team.store.getTicket(ticketId)!;
      const participants = [t.assignee, t.reviewer, t.qa].filter((x): x is string => !!x);
      const transcript = (['dev', 'reviewer', 'qa'] as const).flatMap((role) => {
        const s = this.team.store.sessionForTicket(t.id, role);
        return s ? [{ sessionId: s.id, character: s.character, role, events: this.team.store.listEvents(s.id) }] : [];
      });
      // The user's answers to questions are stored as their messages too.
      const userWords = this.team.store.listMessages(t.projectId).filter((m) => m.ticketId === t.id && m.from === USER).map((m) => m.text);
      const existing = [...this.team.memory.keywordNotes(`${t.title} ${t.spec}`, t.projectId, undefined, 20),
        ...this.team.memory.listNotes({ projectId: t.projectId, ticketId: t.id }), // e.g. its decisions, kept at merge
        ...participants.flatMap((c) => this.team.memory.listNotes({ scope: 'character', character: c }).slice(0, 5))];
      const input: LearnInput = { projectId: t.projectId, ticket: t, userWords, participants, transcript,
        existing: existing.filter((n, i) => existing.findIndex((x) => x.id === n.id) === i) };
      const notes = applyOps(this.team.memory, parseOps(await this.complete(notePrompt(input))), input);
      if (notes.length) {
        this.team.addItem({ projectId: t.projectId, kind: 'memory', ticketId: t.id,
          text: `The crew learned ${notes.length} thing${notes.length === 1 ? '' : 's'} from #${t.id}: ${t.title}` });
      }
      return notes;
    } catch (e) {
      console.error(`memory: learning from #${ticketId} failed:`, (e as Error).message);
      return [];
    }
  }
}
