import { chiefOf } from './characters';
import type { Team } from './team';
import type { ToolCtx } from './teamTools';
import type { Project, Session } from '../../shared/types';

/**
 * Talking with characters (spec §25) and the chief (spec 2026-12-02): one chat per character per project per day,
 * the chief's chat in its hidden home project, and the chief's questions to characters.
 */
export class Chats {
  constructor(private team: Team, private homeDir: string) {}

  /** Whether a project is the chief's hidden home (its items never show in an inbox). */
  isHome(projectId: number): boolean {
    return this.team.store.getProject(projectId)?.path === this.homeDir;
  }

  /** Spec §25: an instruction from a chat into the character's own live work (open tickets only). */
  tellTicket(ctx: ToolCtx, ticketId: number, text: string): void {
    const t = this.team.store.getTicket(ticketId);
    if (!t || t.projectId !== ctx.projectId) throw new Error(`no ticket #${ticketId} in this project.`);
    if (t.status === 'merged') throw new Error(`#${ticketId} is merged; talk about it here instead.`);
    if (t.status === 'planned') throw new Error(`#${ticketId} isn't approved yet; nothing is working on it.`);
    const stage = { in_review: 'in review', in_design_check: 'in its design check', in_qa: 'in QA', ready_to_merge: 'ready to merge' }[t.status as string];
    if (stage) throw new Error(`#${ticketId} is ${stage}; changes now would skip the review. Suggest the user sends it after the verdict, or a new ticket.`);
    // Only the user's own request: the chat also reads files and histories that could try to steer it.
    const lastIn = [...this.team.store.listEvents(ctx.sessionId)].reverse().find((e) => e.event.kind === 'user_text' || e.event.kind === 'message_in');
    if (lastIn?.event.kind !== 'user_text') throw new Error("only the user's own request can be passed to your work; the last message here isn't from them.");
    const s = this.team.store.listSessions(ctx.projectId).find((x) => x.ticketId === ticketId && x.character === ctx.character && x.role !== 'chat');
    if (!s) throw new Error(`you have no session on #${ticketId}.`);
    this.team.mgr.deliver(s.id, `${ctx.character}'s chat, passing on what the user said`, text, { wake: true });
  }

  /** Spec §25: today's chat with a character in this project (created when missing; one per day). */
  chatFor(projectId: number, character: string, o: { create: false }): Session | null;
  chatFor(projectId: number, character: string, o?: { create?: true }): Session;
  chatFor(projectId: number, character: string, o: { create?: boolean } = {}): Session | null {
    const p = this.team.project(projectId);
    const last = this.team.store.listSessions(projectId).filter((s) => s.role === 'chat' && s.character === character).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (last && new Date(last.createdAt).toDateString() === new Date().toDateString()) return last;
    if (o.create === false) return null; // a page view alone doesn't start a chat
    const ch = this.team.characters().find((c) => c.name === character);
    if (!ch) throw new Error(`no character ${character}`);
    const s = this.team.store.createSession({ projectId, character, title: `Chat with ${character}`, role: 'chat', cwd: p.path, provider: ch.tool === 'codex' ? 'codex' : 'claude-code' });
    this.team.mgr.emit('session', s);
    return s;
  }

  /** The chief's home (spec 2026-12-02): a hidden project whose folder holds nothing but its sessions' cwd. */
  home(): Project {
    return this.team.store.homeProject(this.homeDir);
  }

  /** Today's chat with the chief (one per day, like a character's chat); null when no character has the role. */
  chiefChat(o: { create?: boolean } = {}): Session | null {
    const ch = chiefOf(this.team.characters());
    if (!ch) return null;
    const p = this.home();
    const last = this.team.store.listSessions(p.id).filter((s) => s.role === 'chief' && s.character === ch.name).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (last && new Date(last.createdAt).toDateString() === new Date().toDateString()) return last;
    if (o.create === false) return null;
    const s = this.team.store.createSession({ projectId: p.id, character: ch.name, title: `Chat with ${ch.name}`, role: 'chief', cwd: p.path, provider: ch.tool === 'codex' ? 'codex' : 'claude-code' });
    this.team.mgr.emit('session', s);
    return s;
  }

  /** The user writing to the chief. */
  chiefSend(text: string): Session {
    const s = this.chiefChat();
    if (!s) throw new Error('No character has the chief role. Give one the chief role in Settings.');
    this.team.mgr.send(s.id, text);
    return s;
  }

  /** The chief asks a character (spec 2026-12-02): to their chat in that project; the answer comes back to the chief. */
  askFromChief(ctx: ToolCtx, projectId: number, character: string, question: string): string {
    const all = this.team.characters().filter((c) => !c.unsupported && !c.roles.includes('chief'));
    const ch = all.find((c) => c.name.toLowerCase() === character.trim().toLowerCase());
    if (!ch) throw new Error(`no character called ${character}. Characters: ${all.map((c) => c.name).join(', ')}.`);
    const s = this.chatFor(projectId, ch.name);
    // One question at a time per chat: a second would take the first one's answer.
    if (this.team.awaitingReply.has(s.id)) throw new Error(`${ch.name} is still answering a question there; wait for that answer, then ask again.`);
    this.team.awaitingReply.set(s.id, { skip: s.status === 'running' ? 1 : 0, at: Date.now(), replyTo: ctx.sessionId });
    try {
      this.team.emit('message', this.team.store.addMessage({ projectId, ticketId: null, from: ctx.character, to: ch.name, text: question }));
      // A message, never the user's words: tell_ticket and preferences only follow what the user typed.
      this.team.mgr.deliver(s.id, `${ctx.character} (the chief, asking for the user)`, question, { wake: true });
    } catch (e) {
      this.team.awaitingReply.delete(s.id);
      throw e;
    }
    return `Asked ${ch.name} in ${this.team.project(projectId).name}; their answer will come to you here.`;
  }

  /** The end of a character's previous chat, for the next day's (8 lines). */
  earlierChat(s: Session): string {
    const prev = this.team.store.listSessions(s.projectId).filter((x) => x.role === s.role && x.character === s.character && x.id !== s.id && x.createdAt <= s.createdAt)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!prev) return '';
    return this.team.store.listEvents(prev.id).flatMap(({ event: e }) =>
      e.kind === 'user_text' ? [`- You (the user): ${e.text}`] : e.kind === 'assistant_text' ? [`- You said: ${e.text}`] : []).slice(-8).map((l) => l.slice(0, 500)).join('\n');
  }
}
