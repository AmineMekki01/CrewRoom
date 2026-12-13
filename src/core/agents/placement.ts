import { execFileSync } from 'node:child_process';
import { hasThread, moveCodexThread, moveTranscript } from './sessionMove';
import { handoffBrief, returnBrief } from './handoff';
import type { SessionManager } from './sessionManager';
import type { Account, Character, Provider, Session, StoredEvent } from '../../shared/types';

export const SHORT: Record<Provider, string> = { 'claude-code': 'Claude', codex: 'Codex', opencode: 'OpenCode' };
const TOOL: Record<Provider, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
export const mainTool = (ch: Character): Provider => (ch.tool === 'codex' || ch.tool === 'opencode' ? ch.tool : 'claude-code');
function lastIndex<T>(xs: { event: T }[], f: (e: T) => boolean): number {
  for (let i = xs.length - 1; i >= 0; i--) if (f(xs[i].event)) return i;
  return -1;
}

/**
 * A session's history without the messages waiting to be sent now (saved just before the session opens): they follow
 * the brief once, instead of appearing in it too.
 */
function settled(events: StoredEvent[]): StoredEvent[] {
  let end = events.length;
  // What the failed turn left after the message (its error, a limit, a note) doesn't count: that message is resent.
  while (end > 0 && ['turn_done', 'rate_limit', 'note', 'error', 'session_started'].includes(events[end - 1].event.kind)) end--;
  while (end > 0 && (events[end - 1].event.kind === 'user_text' || events[end - 1].event.kind === 'message_in')) end--;
  return events.slice(0, end);
}

/** No account of the session's tool has room: the session waits (spec §23). */
export class AccountsFullError extends Error {
  constructor(readonly resetsAt: number | null, readonly tool: Provider = 'claude-code') {
    super(`All ${SHORT[tool]} accounts are at their cap`);
  }
}

/** The tool has no account set up (or none logged in): waiting would never end, so it's an error (spec §24). */
export class NoAccountError extends Error {
  constructor(readonly tool: Provider) {
    super(`No ${SHORT[tool]} account is set up. Add one in Settings → Accounts.`);
  }
}

/**
 * Which account and tool a session runs on (spec §23, §24): its own account while usable, another account of the
 * same tool, its backup tool, or back to its main tool; and tickets held while nobody has room.
 */
export class Placement {
  constructor(private mgr: SessionManager) {}

  /**
   * Where a session opens (spec §23, §24): its own account while usable; else another account of the same tool
   * (transcript copied, same conversation); else its backup tool, or back to its main tool, with a handoff brief.
   * Nothing usable: it waits.
   */
  accountFor(s: Session, ch: Character, cwd: string): { account: Account | null; resume: boolean } {
    const accounts = this.mgr.opts.accounts;
    if (!accounts) return { account: null, resume: true };
    const main = mainTool(ch);
    const backup = ch.backup && ch.backup !== main ? ch.backup : null;
    const cur = accounts.get(s.accountId ?? -1);
    const home = this.wantsHome(s, ch);
    if (cur && cur.provider === s.provider && accounts.usable(cur.id) && !home) return { account: cur, resume: true };
    // Which tools to try, in order: stay on the current tool unless going home; a backup only from the main tool.
    const order: Provider[] = s.provider === main ? [main, ...(backup ? [backup] : [])] : home ? [main, s.provider] : [s.provider, main];
    for (const p of order) {
      const account = accounts.pick(p === main ? accounts.resolve(ch.account) : null, p);
      if (!account) continue;
      return p === s.provider ? this.sameTool(s, account, cwd) : this.switchTool(s, account, cwd);
    }
    // Not a single account set up and logged in for any tool it may use: an error, not an endless wait.
    if (!order.some((p) => accounts.ready(p))) throw new NoAccountError(order[0]);
    throw new AccountsFullError(accounts.earliestReset(s.provider) ?? accounts.earliestReset(main), s.provider);
  }

  /** wantsHome for a stored session (false when its character is gone). */
  goesHome(s: Session): boolean {
    try { return this.wantsHome(s, this.mgr.character(s.character)); } catch { return false; }
  }

  /** Whether a character could start work now: some account of their main or backup tool has room (true without accounts). */
  roomFor(character: string): boolean {
    const accounts = this.mgr.opts.accounts;
    if (!accounts) return true;
    let ch: Character;
    try { ch = this.mgr.character(character); } catch { return false; }
    const tools = [mainTool(ch), ...(ch.backup ? [ch.backup] : [])];
    // No account set up at all is not "full": the work starts and says what to sign in to.
    if (!tools.some((p) => accounts.ready(p))) return true;
    return tools.some((p) => !!accounts.pick(null, p));
  }

  /** Per project, the characters whose ticket waits for an account with room. */
  private held = new Map<number, Set<string>>();

  /** A ticket of this project is held back because the character has no account with room: say so once. */
  holdForRoom(projectId: number, character: string): void {
    const set = this.held.get(projectId) ?? new Set<string>();
    if (set.has(character)) return;
    this.held.set(projectId, set.add(character));
    let tool: Provider = 'claude-code';
    try { tool = mainTool(this.mgr.character(character)); } catch { /* keep the default */ }
    this.mgr.emit('accounts-full', { projectId, resetsAt: this.mgr.opts.accounts?.earliestReset(tool) ?? null, tool });
  }

  /** Accounts changed: a project holding work for someone who now has room ticks again (it re-holds the rest). */
  releaseHeld(): void {
    for (const [projectId, set] of [...this.held]) {
      if (![...set].some((c) => this.roomFor(c))) continue;
      this.held.delete(projectId);
      this.mgr.emit('room-for-held', { projectId });
    }
  }

  /** Whether some tool the session may use has an account with room. */
  placeable(sessionId: number): boolean {
    const s = this.mgr.store.getSession(sessionId);
    const accounts = this.mgr.opts.accounts;
    if (!s || !accounts) return false;
    let ch: Character;
    try { ch = this.mgr.character(s.character); } catch { return false; }
    return [s.provider, mainTool(ch), ...(ch.backup ? [ch.backup] : [])].some((p) => !!accounts.pick(null, p));
  }

  /** On its backup tool with "move back at the next step", and the main tool has room. */
  private wantsHome(s: Session, ch: Character): boolean {
    const main = mainTool(ch);
    return s.provider !== main && ch.returnToMain === 'asap' && !!this.mgr.opts.accounts?.pick(null, main);
  }

  /** Another account of the same tool: copy the transcript and resume; if that fails, a fresh start with a brief. */
  private sameTool(s: Session, account: Account, cwd: string): { account: Account; resume: boolean } {
    const accounts = this.mgr.opts.accounts!;
    if (account.id === s.accountId) return { account, resume: true };
    // A session from before accounts existed ran on the terminal login (account 1).
    const prevId = s.accountId ?? accounts.listAll(s.provider)[0]?.id ?? null;
    this.mgr.store.updateSession(s.id, { accountId: account.id });
    if (prevId == null || prevId === account.id || !s.nativeId) return { account, resume: true };
    const prev = accounts.get(prevId);
    let moved = false;
    try {
      moved = s.provider === 'codex' ? moveCodexThread(accounts.dirOfId(prevId), accounts.dirOf(account), s.nativeId)
        : moveTranscript(accounts.dirOfId(prevId), accounts.dirOf(account), cwd, s.nativeId);
    } catch (e) {
      console.error(`moving session ${s.id} to ${account.label} failed:`, (e as Error).message);
    }
    if (!moved) this.mgr.handoff.set(s.id, this.brief(s, cwd, TOOL[s.provider])); // before the note: it ends at the pending message
    if (s.accountId != null) this.mgr.record(s.id, { kind: 'note', text: `Moved to ${account.label} (${prev?.label ?? 'its old account'} was at its cap).` });
    return { account, resume: moved };
  }

  /**
   * The other tool (spec §24): no conversion. Going back to a tool it ran on resumes that conversation with a short
   * brief of what happened meanwhile; a first switch starts fresh with the handoff brief.
   */
  private switchTool(s: Session, account: Account, cwd: string): { account: Account; resume: boolean } {
    const accounts = this.mgr.opts.accounts!;
    const from = s.provider;
    const to = account.provider;
    const earlier = s.nativeIds[to];
    let resume = false;
    if (earlier) {
      // Its conversation on that tool may sit in another account's folder: bring it over.
      for (const a of accounts.listAll(to)) {
        try {
          resume = a.id === account.id ? hasThread(to, accounts.dirOf(a), cwd, earlier)
            : to === 'codex' ? moveCodexThread(accounts.dirOf(a), accounts.dirOf(account), earlier) : moveTranscript(accounts.dirOf(a), accounts.dirOf(account), cwd, earlier);
        } catch { /* try the next account */ }
        if (resume) break;
      }
    }
    const events = settled(this.mgr.store.listEvents(s.id));
    this.mgr.store.updateSession(s.id, { provider: to, accountId: account.id, nativeId: resume ? earlier! : null });
    const back = to === mainTool(this.mgr.character(s.character));
    const note = back ? `Back on ${TOOL[to]} (${this.wantsHomeNote(from)}).` : `Continuing on ${TOOL[to]} (every ${TOOL[from]} account is full).`;
    if (resume) {
      // From the message that made it switch (saved just before the switch note) to now.
      let left = lastIndex(events, (e) => e.kind === 'note' && e.text.startsWith(`Continuing on ${TOOL[from]}`));
      if (left > 0 && (events[left - 1].event.kind === 'user_text' || events[left - 1].event.kind === 'message_in')) left--;
      this.mgr.handoff.set(s.id, returnBrief({ events: events.slice(Math.max(left, 0)), awayTool: TOOL[from] }));
    } else {
      this.mgr.handoff.set(s.id, this.brief(s, cwd, TOOL[from]));
    }
    this.mgr.record(s.id, { kind: 'note', text: note });
    return { account, resume };
  }

  private wantsHomeNote(from: Provider): string {
    return this.mgr.opts.accounts?.pick(null, from) ? 'it has room again' : `every ${TOOL[from]} account is full`;
  }

  /** The handoff brief for this session: ticket, worktree state, open findings, recent messages. */
  private brief(s: Session, cwd: string, fromTool: string): string {
    const ticket = s.ticketId != null ? this.mgr.store.getTicket(s.ticketId) : undefined;
    const git = (args: string[]) => { try { return execFileSync('git', args, { cwd, timeout: 3000 }).toString().trim(); } catch { return ''; } };
    const findings = (ticket?.verdicts ?? []).filter((v) => !v.ok).flatMap((v) => [
      ...(v.findings ?? []).filter((f) => f.severity === 'blocking').map((f) => `${v.by}: ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}${f.text}`),
      ...(v.results ?? []).filter((r) => !r.ok).map((r) => `${v.by}: failed "${r.name}"${r.actual ? ` (got ${r.actual})` : ''}`),
    ]);
    return handoffBrief({ ticket, events: settled(this.mgr.store.listEvents(s.id)), findings, fromTool,
      worktree: ticket ? { commits: git(['log', '--oneline', '-8']), changed: git(['status', '--short']) } : undefined });
  }
}
