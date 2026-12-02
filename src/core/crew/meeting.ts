import { EventEmitter } from 'node:events';
import type { Store } from '../data/store';
import type { SessionManager } from '../agents/sessionManager';
import { timeline, timelineText } from './timeline';
import type { Character, Meeting, MeetingKind, MeetingMessage, MeetingOutcome, Project, Session, StoredEvent } from '../../shared/types';

/** What the meeting engine needs from the team (Team provides it). */
export interface MeetingTeam {
  store: Store;
  mgr: SessionManager;
  characters(): Character[];
  project(id: number): Project;
}

const USER = 'you';
const SYSTEM = 'Crewroom';
interface Turn { speaker: string; extra?: string; wrap?: boolean }

/** `@Name` mentions in a text that name meeting participants, in order, without repeats. */
export function mentions(text: string, participants: string[]): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/@([\p{L}\p{N}_-]+)/gu)) {
    const name = participants.find((p) => p.toLowerCase() === m[1].toLowerCase());
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Meetings (spec §26): a group room the user holds with some characters. Each participant speaks from its own
 * read-only meeting session; a turn gives it what was said since it last spoke, and its last words of the turn
 * become its message. @mentions pick who speaks next; a reply limit per user message keeps it from running away.
 * Events: 'meeting' (Meeting), 'meetingMessage' (MeetingMessage), 'meetingTyping' ({ meetingId, speaker }).
 */
/** A meeting with no message for this long wraps up on its own. */
export const MEETING_IDLE_MS = 3 * 3600_000;

export class Meetings extends EventEmitter {
  private queue = new Map<number, Turn[]>();
  private running = new Set<number>();
  private replies = new Map<number, number>();
  private seen = new Map<number, number>(); // session id → last meeting message id it was given
  private waiting = new Map<number, (text: string | null, error?: string) => void>();
  private said = new Map<number, string>();

  /** How long a reply may take before the meeting moves on (the turn is then stopped). */
  turnLimitMs = 10 * 60_000;

  constructor(private t: MeetingTeam) {
    super();
    t.mgr.on('event', (se: StoredEvent) => this.onEvent(se));
    // A wrap-up cut off by a restart: the meeting is open again (the queue didn't survive).
    t.store.db.prepare("UPDATE meetings SET status = 'open' WHERE status = 'wrapping'").run();
  }

  busy(meetingId: number): boolean {
    return this.running.has(meetingId) || (this.queue.get(meetingId)?.length ?? 0) > 0;
  }

  start(projectId: number, o: { title: string; kind: MeetingKind; participants: string[]; host?: string; maxReplies?: number }): Meeting {
    const chars = this.t.characters().filter((c) => !c.unsupported);
    const participants = o.participants.filter((n) => chars.some((c) => c.name === n));
    if (!participants.length) throw new Error('Pick at least one character for the meeting.');
    const host = o.host && participants.includes(o.host) ? o.host
      : participants.find((n) => chars.find((c) => c.name === n)?.roles.includes('lead')) ?? participants[0];
    const m = this.t.store.addMeeting({ projectId, title: o.title.trim() || 'Meeting', kind: o.kind, host, participants, maxReplies: o.maxReplies ?? 20 });
    this.emit('meeting', m);
    const others = participants.filter((n) => n !== host);
    // The opening depends on the template; "free" waits for the user.
    const opening: Turn[] =
      o.kind === 'progress' ? participants.map((n) => ({ speaker: n, extra: this.updateAsk(projectId, n) }))
        : o.kind === 'discuss' ? [{ speaker: host, extra: `Open the discussion on "${m.title}": say what it's about and what to decide, give your view, and ask the right people with @Name.` }]
          : o.kind === 'audit' ? [host, ...others].map((n) => ({ speaker: n, extra: `Audit the repo for "${m.title}" from your role: read the code, then report the few findings that matter most, briefly, with file names.` }))
            : [];
    if (opening.length) this.enqueue(m.id, opening, opening.length + m.maxReplies);
    return m;
  }

  /** The user speaks: shown at once; the people they @mention answer (else the host), after anyone answering now. */
  say(meetingId: number, text: string): MeetingMessage {
    const m = this.meeting(meetingId);
    if (m.status === 'wrapping') throw new Error('The host is wrapping up; write again once the outcome is in.');
    if (m.status !== 'open') throw new Error('This meeting has ended.');
    const msg = this.post(m.id, USER, text);
    const asked = mentions(text, m.participants);
    // No @mention: the user is asking the room. The host hears the people concerned before deciding.
    const room = m.participants.length > 1
      ? 'The user asked the room. Give your view in a few lines, then @mention the one or two people whose work or expertise it touches; decide only after hearing them (alone only for a simple factual question).'
      : undefined;
    this.enqueue(m.id, asked.length ? asked.map((speaker) => ({ speaker })) : [{ speaker: m.host, extra: room }], m.maxReplies, true);
    return msg;
  }

  /** The user asks to wrap up: the host writes the outcome with end_meeting (spec §26). */
  wrapUp(meetingId: number, auto = false): Meeting {
    if (!auto) this.autoWrapped.delete(meetingId); // you asked: no "wrapped up on its own" item
    const m = this.meeting(meetingId);
    if (m.status === 'ended' || (m.status === 'wrapping' && this.busy(m.id))) return m;
    const w = this.t.store.updateMeeting(m.id, { status: 'wrapping' });
    this.emit('meeting', w);
    this.queue.set(m.id, []); // nothing else is said once the user asks to wrap up
    this.enqueue(m.id, [{ speaker: m.host, wrap: true, extra: 'Wrap up the meeting now: call end_meeting with a short summary, the decisions, the open questions and the action items (ticket: new work, with who should build it; help: someone helping a teammate on a live ticket, with its number). Then say one line.' }], 1, true);
    return w;
  }

  /** Meetings Crewroom wrapped up because they went quiet (the user hears when the outcome is in). */
  private autoWrapped = new Set<number>();

  /**
   * Open meetings with no message for 3 hours wrap up on their own: the host writes the outcome (two per check, so
   * accounts stay free for tickets). Ones quiet for over a week just close, without a model call.
   */
  closeIdle(now = Date.now(), perCheck = 2): void {
    let started = 0;
    for (const p of this.t.store.listProjects()) {
      for (const m of this.t.store.listMeetings(p.id)) {
        if (m.status !== 'open' || this.busy(m.id)) continue;
        const last = (this.t.store.db.prepare('SELECT MAX(at) AS at FROM meeting_messages WHERE meeting_id = ?').get(m.id) as { at: number | null }).at ?? m.createdAt;
        if (now - last < MEETING_IDLE_MS) continue;
        if (now - last > 7 * 24 * 3600_000) { this.closeQuietly(m.id); continue; }
        if (started >= perCheck) continue;
        started++;
        this.autoWrapped.add(m.id);
        this.wrapUp(m.id, true);
      }
    }
  }

  /** Closes a quiet meeting with no outcome (too old to summarise, or the host couldn't). */
  private closeQuietly(meetingId: number): void {
    this.post(meetingId, SYSTEM, 'Closed after 3 hours with no messages: no outcome was written.');
    this.emit('meeting', this.t.store.updateMeeting(meetingId, { status: 'ended', endedAt: Date.now() }));
  }

  /** end_meeting from the host: the outcome is kept, posted in the meeting and in Team chat. */
  end(meetingId: number, outcome: MeetingOutcome): Meeting {
    const m = this.meeting(meetingId);
    const done = this.t.store.updateMeeting(m.id, { status: 'ended', outcome, endedAt: Date.now() });
    this.post(m.id, m.host, `Outcome: ${outcome.summary}`);
    this.emit('meeting', done);
    this.emit('summary', { meeting: done, text: `Meeting "${m.title}": ${outcome.summary}` });
    if (this.autoWrapped.delete(m.id)) this.emit('auto-ended', done);
    return done;
  }

  /** Who answers, in order. `fresh` = a user message: the reply count starts again. */
  private enqueue(meetingId: number, turns: Turn[], limit: number, fresh = false): void {
    const q = this.queue.get(meetingId) ?? [];
    q.push(...turns.map((t) => ({ ...t, limit, fresh })) as Turn[]);
    this.queue.set(meetingId, q);
    void this.run(meetingId);
  }

  private async run(meetingId: number): Promise<void> {
    if (this.running.has(meetingId)) return;
    this.running.add(meetingId);
    try {
      for (;;) {
        const q = this.queue.get(meetingId) ?? [];
        const next = q.shift() as (Turn & { limit: number; fresh: boolean }) | undefined;
        if (!next) break;
        if (next.fresh) this.replies.set(meetingId, 0);
        const count = this.replies.get(meetingId) ?? 0;
        if (count >= next.limit) {
          // Over the limit: drop the rest of this exchange and wait for the user.
          this.queue.set(meetingId, q.filter((t) => (t as Turn & { fresh: boolean }).fresh));
          this.post(meetingId, SYSTEM, `Safety limit reached (${this.meeting(meetingId).maxReplies} replies): write to continue.`);
          continue;
        }
        this.replies.set(meetingId, count + 1);
        try {
          await this.turn(meetingId, next, next.limit);
        } catch (e) {
          // One turn going wrong (project removed, session taken over…) never stops the meeting for good.
          if (!this.t.store.getMeeting(meetingId)) { this.queue.delete(meetingId); break; }
          this.post(meetingId, SYSTEM, `${next.speaker} can't answer right now: ${(e as Error).message}`);
          if (next.wrap && this.meeting(meetingId).status === 'wrapping') {
            if (this.autoWrapped.delete(meetingId)) this.closeQuietly(meetingId);
            else this.emit('meeting', this.t.store.updateMeeting(meetingId, { status: 'open' }));
          }
        }
      }
    } finally {
      this.running.delete(meetingId);
      this.emit('meetingTyping', { meetingId, speaker: null });
    }
  }

  private async turn(meetingId: number, turn: Turn, limit: number): Promise<void> {
    const m = this.meeting(meetingId);
    const s = this.sessionFor(m, turn.speaker);
    const last = this.seen.get(s.id) ?? 0;
    const news = this.t.store.listMeetingMessages(m.id).filter((x) => x.id > last && x.speaker !== turn.speaker).slice(-30);
    const latest = this.t.store.listMeetingMessages(m.id).at(-1)?.id ?? last;
    this.seen.set(s.id, latest);
    const text = [news.length ? `New in the meeting since you last spoke:\n${news.map((x) => `${x.speaker === USER ? 'The user' : x.speaker}: ${x.text}`).join('\n')}` : '',
      turn.extra ?? '', 'Your turn.'].filter(Boolean).join('\n\n');
    this.emit('meetingTyping', { meetingId, speaker: turn.speaker });
    const reply = await this.ask(s.id, text);
    // The host's words after end_meeting aren't posted: the outcome already says it.
    if (reply.text && this.meeting(m.id).status === 'ended') return;
    if (reply.text) {
      this.post(m.id, turn.speaker, reply.text);
      const now = this.meeting(m.id);
      const queued = new Set((this.queue.get(m.id) ?? []).map((t) => t.speaker));
      const asked = mentions(reply.text, now.participants).filter((n) => n !== turn.speaker && !queued.has(n));
      if (asked.length && now.status === 'open') {
        const q = this.queue.get(m.id) ?? [];
        // Characters asking each other go before the user's later messages.
        const firstUser = q.findIndex((t) => (t as Turn & { fresh: boolean }).fresh);
        const add = asked.map((speaker) => ({ speaker, limit, fresh: false }));
        if (firstUser < 0) q.push(...add); else q.splice(firstUser, 0, ...add);
        this.queue.set(m.id, q);
      }
    } else {
      this.post(m.id, SYSTEM, `${turn.speaker} can't answer right now: ${reply.error ?? 'no answer'}`);
    }
    // The wrap-up turn ended without end_meeting: back to open, the user can try again.
    const after = this.meeting(m.id);
    if (turn.wrap && after.status === 'wrapping' && this.autoWrapped.delete(m.id)) this.closeQuietly(m.id);
    else if (turn.wrap && after.status === 'wrapping') {
      this.emit('meeting', this.t.store.updateMeeting(m.id, { status: 'open' }));
      this.post(m.id, SYSTEM, `${after.host} didn't write the outcome. Try Wrap up again.`);
    }
  }

  /**
   * Sends a turn and waits for its end: the last words of the turn, or why there are none. A turn the meeting gives
   * up on is stopped, so its answer can never arrive later as the answer to another question.
   */
  private async ask(sessionId: number, text: string): Promise<{ text: string | null; error?: string }> {
    if (this.t.store.getSession(sessionId)?.status === 'running') await this.t.mgr.stop(sessionId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => giveUp(`no answer in ${Math.round(this.turnLimitMs / 60_000) || 1} minutes`), this.turnLimitMs);
      const finish = (t: string | null, error?: string) => {
        clearTimeout(timer);
        this.waiting.delete(sessionId);
        this.said.delete(sessionId);
        resolve({ text: t, error });
      };
      const giveUp = (why: string) => { finish(null, why); void this.t.mgr.stop(sessionId); };
      this.waiting.set(sessionId, finish);
      this.t.mgr.send(sessionId, text);
      // It couldn't start (no account, folder, …): the session says why.
      const st = this.t.store.getSession(sessionId)?.status;
      if (this.waiting.has(sessionId) && (st === 'waiting' || st === 'error')) {
        const why = [...this.t.store.listEvents(sessionId)].reverse().find((e) => e.event.kind === 'error' || e.event.kind === 'note')?.event as { text?: string } | undefined;
        giveUp(why?.text ?? (st === 'waiting' ? 'its accounts are full' : 'it failed to start'));
      }
    });
  }

  private onEvent(se: StoredEvent): void {
    const done = this.waiting.get(se.sessionId);
    if (!done) return;
    const e = se.event;
    if (e.kind === 'assistant_text') this.said.set(se.sessionId, e.text);
    if (e.kind !== 'turn_done' || e.stopped) return; // a stopped turn is an older one being cut off
    if (!e.isError) { done(this.said.get(se.sessionId) ?? null, 'it said nothing'); return; }
    // A limit error may move the session to another account and resend the same turn: then keep waiting.
    setTimeout(() => {
      if (this.waiting.get(se.sessionId) !== done) return;
      if (this.t.store.getSession(se.sessionId)?.status === 'running') return;
      done(null, e.errorText ?? 'the turn failed');
      void this.t.mgr.stop(se.sessionId);
    }, 0);
  }

  /** The participant's session for this meeting (created on first use). */
  private sessionFor(m: Meeting, name: string): Session {
    const found = this.t.store.listSessions(m.projectId).find((s) => s.role === 'meeting' && s.meetingId === m.id && s.character === name);
    if (found) return found;
    const ch = this.t.characters().find((c) => c.name === name);
    const s = this.t.store.createSession({ projectId: m.projectId, character: name, title: `Meeting: ${m.title}`, role: 'meeting',
      cwd: this.t.project(m.projectId).path, meetingId: m.id, provider: ch?.tool === 'codex' ? 'codex' : 'claude-code' });
    this.t.mgr.emit('session', s);
    return s;
  }

  /** A progress update to start from, written from Crewroom's records. */
  private updateAsk(projectId: number, name: string): string {
    const work = timelineText(timeline(this.t.store, projectId, name).slice(0, 5));
    return `Your update. From Crewroom's records:\n${work || '(no tickets yet)'}\nSay where you are in two or three lines: what's done, what's next, and anything hard, risky or blocking.`;
  }

  private post(meetingId: number, speaker: string, text: string): MeetingMessage {
    const msg = this.t.store.addMeetingMessage({ meetingId, speaker, text });
    this.emit('meetingMessage', msg);
    return msg;
  }

  meeting(id: number): Meeting {
    const m = this.t.store.getMeeting(id);
    if (!m) throw new Error(`no meeting ${id}`);
    return m;
  }
}
