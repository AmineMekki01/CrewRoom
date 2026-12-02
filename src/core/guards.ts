import { StuckWatch } from './stuck';
import type { Team } from './team';
import type { InboxItem, Session, StoredEvent } from '../shared/types';
import { USER } from '../shared/crew';

const LOOP_LIMIT = 6;
const BROADCAST = 'all';
const WORK_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);

/**
 * When agents get paused for the user to decide:
 * - the loop guard: two agents trading LOOP_LIMIT messages with no real work in between;
 * - the stuck guard (Phase 2): an agent on a ticket repeating itself or going nowhere (see stuck.ts).
 */
export class Guards {
  /** Loop guard: messages per pair of agents since either did real work, and the pairs paused. */
  private chatter = new Map<string, number>();
  private paused = new Set<string>();
  /** Tool-call counts per session, and the sessions paused as stuck (with why). */
  private stuckWatch = new StuckWatch();
  private stuck = new Map<number, string>();

  constructor(private team: Team) {}

  /** The loop-guard key for a message between two agents (null when the user or everyone is involved); throws if the pair is paused. */
  checkPair(projectId: number, from: string, to: string): string | null {
    const key = this.pairKey(projectId, from, to);
    if (key && this.paused.has(key)) {
      throw new Error(`you and ${from === to ? from : [from, to].find((n) => n !== from)} are paused after ${LOOP_LIMIT} messages without progress. The user was alerted; wait for them.`);
    }
    return key;
  }

  /** Real work resets an agent's chatter count; the user writing to an agent lifts its pause. */
  progress(se: StoredEvent): void {
    const e = se.event;
    const isWork = e.kind === 'tool_call' && WORK_TOOLS.has(e.name);
    if (!isWork && e.kind !== 'user_text') return;
    const name = this.team.store.getSession(se.sessionId)?.character;
    if (!name) return;
    const involves = (k: string) => k.split(':')[1].split('|').includes(name);
    for (const k of [...this.chatter.keys()]) if (involves(k)) this.chatter.delete(k);
    if (e.kind === 'user_text') for (const k of [...this.paused]) if (involves(k)) this.paused.delete(k);
  }

  /** The ticket moved on: an agent paused on it is no longer the user's call (it stays closed). */
  dropStuck(ticketId: number): void {
    for (const i of this.team.store.openInbox()) {
      if (i.kind !== 'stuck' || i.ticketId !== ticketId) continue;
      this.team.emit('inbox', this.team.store.resolveInbox(i.id));
      for (const id of i.sessionIds) this.forgetStuck(id);
    }
  }

  /** Clears a session's stuck state; release: false when the session manager already let it go. */
  forgetStuck(sessionId: number, o: { release?: boolean } = {}): void {
    this.stuck.delete(sessionId);
    this.stuckWatch.reset(sessionId);
    if (o.release !== false) this.team.mgr.release(sessionId);
  }

  /** One loop-guard counter per pair of agents in a project, whatever tickets they name. */
  private pairKey(projectId: number, from: string, to: string): string | null {
    if ([from, to].some((n) => n === USER || n === BROADCAST)) return null;
    return `${projectId}:${[from, to].sort().join('|')}`;
  }

  /** Counts a message between two agents; at the limit it pauses both, alerts the user and returns true. */
  countChatter(projectId: number, key: string, a: string, b: string, ticketId?: number): boolean {
    const n = (this.chatter.get(key) ?? 0) + 1;
    this.chatter.set(key, n);
    if (n < LOOP_LIMIT) return false;
    this.chatter.delete(key);
    this.paused.add(key);
    const sessions = [a, b].map((name) => this.team.sessionOf(projectId, name)).filter((s): s is Session => !!s);
    for (const s of sessions) void this.team.mgr.stop(s.id);
    const [x, y] = [a, b].sort();
    const text = `${x} and ${y} exchanged ${LOOP_LIMIT} messages without editing or running anything, so both are paused. Read the team chat, then resume them or message either one.`;
    const sessionIds = sessions.map((s) => s.id);
    this.team.emit('alert', { projectId, text, sessionIds });
    this.team.addItem({ projectId, kind: 'alert', sessionIds, ticketId: ticketId ?? null, text });
    return true;
  }

  /** Spec (Phase 2): an agent on a ticket that repeats itself or goes nowhere is paused, and the user decides. */
  checkStuck(sessionId: number, name: string, input: Record<string, unknown>): void {
    if (this.stuck.has(sessionId)) return;
    const s = this.team.store.getSession(sessionId);
    if (!s || s.ticketId == null || !['dev', 'reviewer', 'qa', 'designer'].includes(s.role)) return;
    const why = this.stuckWatch.call(sessionId, s.role, name, input);
    if (!why) return;
    this.stuck.set(sessionId, why);
    this.team.mgr.hold(sessionId); // closed, and nothing wakes it until the user decides
    const text = `${s.character} looks stuck on #${s.ticketId}: ${why}. The work so far is kept.`;
    this.team.emit('alert', { projectId: s.projectId, text, sessionIds: [sessionId] });
    this.team.addItem({ projectId: s.projectId, kind: 'stuck', sessionIds: [sessionId], ticketId: s.ticketId, text, options: ['Continue', 'Stop'] });
  }

  /** The user's call on a stuck agent: Stop blocks its ticket; anything else lets it go on (with their words, if any). */
  unstick(item: InboxItem, answer: string): void {
    const id = item.sessionIds[0];
    const s = this.team.store.getSession(id);
    const why = this.stuck.get(id) ?? /stuck on #\d+: (.*)\. The work so far is kept\./.exec(item.text)?.[1] ?? 'looked stuck';
    const t = item.ticketId != null ? this.team.store.getTicket(item.ticketId) : undefined;
    // Only while the agent is still on that ticket's work (not merged, abandoned or handed on since).
    const current = !!s && !!t && s.ticketId === t.id && t.status !== 'merged' && t.status !== 'blocked';
    if (!current) { this.forgetStuck(id); return; }
    this.stuck.delete(id);
    this.stuckWatch.reset(id);
    if (/^stop[.!]?$/i.test(answer.trim())) {
      this.team.mgr.release(id);
      this.team.blockTicket(t.id, `Stopped by you: ${s.character} looked stuck (${why}).`);
      return;
    }
    const note = answer.trim() === 'Continue' ? '' : ` The user says: ${answer.trim()}`;
    this.team.mgr.release(id, `You were paused because you ${why}. Step back: what is blocking you? Try a different approach, or ask the user (ask_human) if you need a decision.${note}`);
  }

}
