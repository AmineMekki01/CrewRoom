import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Accounts } from '../accounts/accounts';
import { CodexSession, type CodexSessionOpts, type McpServerConfig } from './codexSession';
import { OpencodeSession, type OpencodeSessionOpts, type AcpMcpServer } from './opencodeSession';
import { execFileSync } from 'node:child_process';
import { hasThread, moveCodexThread, moveTranscript } from './sessionMove';
import { handoffBrief, returnBrief } from './handoff';
import { ClaudeSession, type ClaudeSessionOpts } from './claudeSession';
import { loadCharacters } from '../crew/characters';
import type { Store } from '../data/store';
import type { Account, Character, PermissionRequest, Provider, StoredEvent, Role, Session, SessionStatus, SwarmEvent } from '../../shared/types';

export type { PermissionRequest };

/** A running agent. Codex sessions also report their queue, so a session that moves takes it along. */
type Live = Pick<ClaudeSession, 'send' | 'interrupt' | 'close'> & { pending?(): string[]; current?(): string | null };

/** The extra folders a Codex or OpenCode session may write: Claude's, minus the ones only to be read. */
const writableExtra = (s: SessionSetup) => (s.additionalDirectories ?? []).filter((d) => !s.readOnlyDirs?.includes(d));

/** How a session runs: where, with which prompt, tools and limits. Team provides this per role. */
export type SessionSetup = Pick<
  ClaudeSessionOpts,
  'cwd' | 'systemPromptAppend' | 'env' | 'mcpServers' | 'allowedTools' | 'disallowedTools' | 'permissionMode' | 'sandbox' | 'preCheck' | 'additionalDirectories'
> & {
  /** Folders in additionalDirectories that are only to be read (Claude): never handed to Codex or OpenCode, whose extra folders are writable. */
  readOnlyDirs?: string[];
  /**
   * The same session on Codex (spec §24): its sandbox (writable = extra folders besides cwd), the crew tools over
   * the local MCP server, and the browser server.
   */
  codex?: { sandboxMode: 'workspace-write' | 'read-only'; writable: string[]; crew?: () => { url: string; release(): void }; browser?: McpServerConfig };
};

const TOOL: Record<Provider, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const mainTool = (ch: Character): Provider => (ch.tool === 'codex' || ch.tool === 'opencode' ? ch.tool : 'claude-code');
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
  while (end > 0 && (events[end - 1].event.kind === 'user_text' || events[end - 1].event.kind === 'message_in')) end--;
  return events.slice(0, end);
}

/** The default model of each tool, used when a character runs on a tool other than its main one. */
const DEFAULT_MODEL: Record<Provider, string | undefined> = { 'claude-code': undefined, codex: 'gpt-reserve', opencode: undefined };

export interface SessionManagerOpts {
  charactersDir: string;
  createSession?: (o: ClaudeSessionOpts) => Live;
  sessionSetup?: (s: Session) => SessionSetup;
  loadCharacter?: (name: string) => Character | undefined;
  /** Several Claude accounts (spec §23); without it every session runs on the terminal login. */
  accounts?: Accounts;
  createCodexSession?: (o: CodexSessionOpts) => Live;
  createOpencodeSession?: (o: OpencodeSessionOpts) => Live;
  /** Crewroom's egress proxy for OpenCode agents (spec §30). */
  opencodeProxy?: () => string | undefined;
  /** The agents' own OpenCode home (spec §30), never the user's. */
  opencodeHome?: string;
  /** The API key of an account billed per use (decrypted by the app), if it has one. */
  apiKeyOf?: (accountId: number) => string | undefined;
}

const SHORT: Record<Provider, string> = { 'claude-code': 'Claude', codex: 'Codex', opencode: 'OpenCode' };
const waitingNote = (tool: Provider) => `Waiting: all ${SHORT[tool]} accounts are at their cap.`;
const isWaitingNote = (text: string) => /^Waiting: all \w+ accounts are at their cap\.$/.test(text);

/** A turn that failed because the account hit its usage limit. */
const LIMIT_ERROR = /usage limit|rate limit|limit reached|quota|429/i;

/** No account of the session's tool has room: the session waits (spec §23). */
export class AccountsFullError extends Error {
  constructor(readonly resetsAt: number | null, readonly tool: Provider = 'claude-code') {
    super(`All ${SHORT[tool]} accounts are at their cap`);
  }
}

/** The session's folder no longer exists (its ticket was merged or removed): it can't run there. */
export class SessionGoneError extends Error {
  constructor(character: string) {
    super(`This session's folder is gone (its ticket was merged or removed). Talk to ${character} in their chat instead.`);
  }
}

/** The tool has no account set up (or none logged in): waiting would never end, so it's an error (spec §24). */
export class NoAccountError extends Error {
  constructor(readonly tool: Provider) {
    super(`No ${SHORT[tool]} account is set up. Add one in Settings → Accounts.`);
  }
}
interface Pending { sessionId: number; request: PermissionRequest; resolve: (d: 'allow' | 'deny') => void }

/**
 * Owns live sessions. Events: 'event' (StoredEvent), 'session' (Session),
 * 'permission' (PermissionRequest), 'permissionResolved' (requestId).
 */
export class SessionManager extends EventEmitter {
  private live = new Map<number, Live>();
  /** Messages for sessions waiting on an account with room, in order (spec §23). */
  private parked = new Map<number, string[]>();
  /** Sessions held for the user (paused as stuck): closed, with what was sent to them kept until release. */
  private paused = new Map<number, string[]>();
  /** The last text sent to each session, resent after a limit error moved it. */
  private lastSent = new Map<number, string>();
  /** A short history to send first when a moved session couldn't keep its transcript. */
  private handoff = new Map<number, string>();
  private pending = new Map<string, Pending>();
  private stopping = new Set<number>(); // sessions whose current turn the user stopped
  private takenOver = new Set<number>(); // sessions the user is running in a terminal: the agent stays paused
  private createSession: (o: ClaudeSessionOpts) => Live;

  constructor(private store: Store, private opts: SessionManagerOpts) {
    super();
    this.createSession = opts.createSession ?? ((o) => new ClaudeSession(o));
    opts.accounts?.onChange(() => { this.unpark(); this.releaseHeld(); });
  }

  get accounts(): Accounts | undefined {
    return this.opts.accounts;
  }

  /** A session is no longer waiting for an account (closed, stopped, taken over, removed): drop its queue. */
  private unparkSession(sessionId: number, projectId?: number): void {
    if (!this.parked.delete(sessionId)) return;
    const p = projectId ?? this.store.getSession(sessionId)?.projectId;
    if (p != null && ![...this.parked.keys()].some((id) => this.store.getSession(id)?.projectId === p)) this.emit('accounts-free', { projectId: p });
  }

  /**
   * After a restart (spec §23): sessions that were waiting for an account get their unsent messages (everything
   * after their last finished turn) queued again, and start once an account has room.
   */
  resumeWaiting(): void {
    for (const p of this.store.listProjects()) {
      for (const s of this.store.listSessions(p.id)) {
        if (s.role === 'meeting') continue; // a meeting moves on without a waiting turn; resending it would answer no one
        const events = this.store.listEvents(s.id).map((x) => x.event);
        const lastIndex = (f: (e: SwarmEvent, i: number) => boolean) => { for (let i = events.length - 1; i >= 0; i--) if (f(events[i], i)) return i; return -1; };
        const waitAt = lastIndex((e) => e.kind === 'note' && isWaitingNote(e.text));
        if (waitAt < 0 || events.slice(waitAt).some((e) => e.kind === 'turn_done' || e.kind === 'assistant_text')) continue;
        const from = lastIndex((e, i) => i < waitAt && e.kind === 'turn_done') + 1;
        const texts = events.slice(from).flatMap((e) => (e.kind === 'user_text' ? [e.text] : e.kind === 'message_in' ? [`Message from ${e.from}: ${e.text}`] : []));
        if (!texts.length) continue;
        this.parked.set(s.id, texts);
        this.setStatus(s.id, 'waiting');
        this.emit('accounts-full', { sessionId: s.id, projectId: s.projectId, resetsAt: this.opts.accounts?.earliestReset(s.provider) ?? null, tool: s.provider });
      }
    }
    this.unpark();
  }

  private dispatch(sessionId: number, text: string): boolean {
    if (this.takenOver.has(sessionId) || !this.store.getSession(sessionId)) return false;
    // A turn is about to start: if the session's account is no longer usable (cap lowered, switched off), move first.
    const cur = this.store.getSession(sessionId);
    const accountId = cur?.accountId;
    if (this.opts.accounts && cur && accountId != null && this.live.has(sessionId) && cur.status !== 'running'
      && (!this.opts.accounts.usable(accountId) || this.goesHome(cur))) {
      this.live.get(sessionId)!.close();
      this.live.delete(sessionId);
    }
    let live: Live;
    try {
      live = this.live.get(sessionId) ?? this.open(sessionId);
    } catch (e) {
      if (e instanceof AccountsFullError) {
        const queue = this.parked.get(sessionId) ?? [];
        if (!queue.length) {
          this.record(sessionId, { kind: 'note', text: waitingNote(e.tool) });
          this.setStatus(sessionId, 'waiting');
          const s = this.store.getSession(sessionId)!;
          this.emit('accounts-full', { sessionId, projectId: s.projectId, resetsAt: e.resetsAt, tool: e.tool });
        }
        this.parked.set(sessionId, [...queue, text]);
        return false;
      }
      if (e instanceof SessionGoneError) {
        const s = this.store.getSession(sessionId)!;
        this.record(sessionId, { kind: 'error', text: e.message });
        this.setStatus(sessionId, 'error');
        this.emit('session-gone', { sessionId, projectId: s.projectId, character: s.character, text: e.message });
        return false;
      }
      if (e instanceof NoAccountError) {
        const s = this.store.getSession(sessionId)!;
        this.record(sessionId, { kind: 'error', text: e.message });
        this.setStatus(sessionId, 'error');
        this.emit('accounts-missing', { sessionId, projectId: s.projectId, tool: e.tool, text: e.message });
        return false;
      }
      // Keep the message and say why it can't run (e.g. the character file was renamed or broken).
      this.record(sessionId, { kind: 'error', text: `${(e as Error).message}. Check the characters folder.` });
      this.setStatus(sessionId, 'error');
      return false;
    }
    this.setStatus(sessionId, 'running');
    this.lastSent.set(sessionId, text);
    const brief = this.handoff.get(sessionId);
    this.handoff.delete(sessionId);
    live.send(brief ? `${brief}\n\n${text}` : text);
    return true;
  }

  /** An account has room again: waiting sessions start, with their messages in order. */
  private unpark(): void {
    if (!this.parked.size) return;
    for (const [sessionId, texts] of [...this.parked]) {
      if (!this.placeable(sessionId)) continue;
      const projectId = this.store.getSession(sessionId)?.projectId;
      this.unparkSession(sessionId, projectId);
      for (const t of texts) if (!this.dispatch(sessionId, t)) break;
    }
  }

  start(i: { projectId: number; character: string; prompt: string; role?: Role; ticketId?: number; cwd?: string; title?: string }): Session {
    this.character(i.character);
    const title = i.title ?? i.prompt.trim().split('\n')[0].slice(0, 60);
    const provider: Provider = mainTool(this.character(i.character));
    const s = this.store.createSession({ projectId: i.projectId, character: i.character, title, role: i.role, ticketId: i.ticketId, cwd: i.cwd, provider });
    this.emit('session', s);
    this.send(s.id, i.prompt);
    return this.store.getSession(s.id)!;
  }

  /** Sends to the live session, opening it if needed; parks the text when no account has room. */
  send(sessionId: number, text: string): void {
    if (this.takenOver.has(sessionId)) throw new Error('You took over this session in the terminal. Hand back first.');
    this.stopping.delete(sessionId);
    this.record(sessionId, { kind: 'user_text', text });
    // The user writing to a held session lets it go with their words.
    if (this.paused.has(sessionId)) { this.release(sessionId, text); this.emit('released', sessionId); return; }
    if (this.parked.has(sessionId)) { this.parked.get(sessionId)!.push(text); return; }
    this.dispatch(sessionId, text);
  }

  /** Stops a session and holds it: nothing wakes it (teammates, the pipeline) until release. */
  hold(sessionId: number): void {
    if (this.paused.has(sessionId)) return;
    this.close(sessionId);
    this.paused.set(sessionId, []);
  }

  /** Lets a held session go: it gets what was sent to it meanwhile, then `text` (none: it stays closed). */
  release(sessionId: number, text?: string): void {
    const queued = this.paused.get(sessionId);
    // Nothing held (the pause lived in memory and Crewroom restarted since): still wake it with the text.
    if (!queued) { if (text != null) this.deliver(sessionId, 'Crewroom', text, { wake: true }); return; }
    this.paused.delete(sessionId);
    if (text == null) return;
    const all = [...queued, text];
    this.dispatch(sessionId, all.join('\n\n'));
  }

  /**
   * A message from a teammate (or the user via the team). A live session gets it at its next step; an idle one
   * is reopened only when `wake` is set, otherwise the message is just kept in its history.
   */
  deliver(sessionId: number, from: string, text: string, opts: { wake: boolean }): void {
    this.record(sessionId, { kind: 'message_in', from, text });
    if (this.takenOver.has(sessionId)) return; // kept in its history; the user sees it in the terminal session's log
    const live = this.live.get(sessionId);
    if (!live && !opts.wake) return;
    this.stopping.delete(sessionId);
    const msg = `Message from ${from}: ${text}`;
    if (this.paused.has(sessionId)) { this.paused.get(sessionId)!.push(msg); return; }
    if (this.parked.has(sessionId)) { this.parked.get(sessionId)!.push(msg); return; }
    this.dispatch(sessionId, msg);
  }

  /** Ends a session for good (e.g. its ticket was merged); it can still be reopened by sending to it. */
  close(sessionId: number): void {
    this.unparkSession(sessionId);
    for (const [rid, p] of this.pending) if (p.sessionId === sessionId) this.resolvePermission(rid, 'deny');
    const live = this.live.get(sessionId);
    this.live.delete(sessionId);
    if (live && this.store.getSession(sessionId)?.status === 'running') {
      // Mid-turn (a reviewer closed right after its verdict): stop the turn first, so the tool reports what it cost.
      this.stopping.add(sessionId);
      void Promise.race([live.interrupt(), new Promise((r) => setTimeout(r, 5000))])
        .catch((e) => console.error(`stopping session ${sessionId} before closing:`, e))
        .finally(() => live.close());
    } else live?.close();
    if (this.store.getSession(sessionId)?.status !== 'error') this.setStatus(sessionId, 'idle');
  }

  /**
   * Take over (spec §11): the agent stops so the user can open its native Claude session in the terminal
   * (`claude --resume <nativeId>` in its folder). Hand back to let the agent continue from there.
   */
  takeOver(sessionId: number): { cwd: string; nativeId: string } {
    const s = this.store.getSession(sessionId)!;
    if (!s.nativeId) throw new Error("This session hasn't started yet, so there is nothing to take over.");
    this.unparkSession(sessionId);
    for (const [rid, p] of this.pending) if (p.sessionId === sessionId) this.resolvePermission(rid, 'deny');
    this.live.get(sessionId)?.close();
    this.live.delete(sessionId);
    this.takenOver.add(sessionId);
    this.record(sessionId, { kind: 'note', text: 'You took over in the terminal.' });
    this.setStatus(sessionId, 'stopped');
    return { cwd: s.cwd ?? this.store.getProject(s.projectId)!.path, nativeId: s.nativeId };
  }

  handBack(sessionId: number): void {
    this.takenOver.delete(sessionId);
    this.record(sessionId, { kind: 'note', text: 'You handed back. The agent continues from where you left off.' });
    this.setStatus(sessionId, 'idle');
  }

  isLive(sessionId: number): boolean {
    return this.live.has(sessionId);
  }

  async stop(sessionId: number): Promise<void> {
    this.unparkSession(sessionId);
    for (const [rid, p] of this.pending) if (p.sessionId === sessionId) this.resolvePermission(rid, 'deny');
    this.stopping.add(sessionId);
    await this.live.get(sessionId)?.interrupt();
    this.setStatus(sessionId, 'idle');
  }

  resolvePermission(requestId: string, decision: 'allow' | 'deny', by?: 'rule' | 'level'): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    const { toolName, input } = p.request;
    this.record(p.sessionId, { kind: 'permission', requestId, toolName, input, decision, ...(by ? { by } : {}) });
    this.emit('permissionResolved', requestId);
    if (this.store.getSession(p.sessionId)?.status === 'waiting' && ![...this.pending.values()].some((x) => x.sessionId === p.sessionId)) {
      this.setStatus(p.sessionId, 'running');
    }
    p.resolve(decision);
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /** After a restart nothing runs: every session becomes idle. Returns the ones that were working, to pick back up. */
  recoverOnStartup(): number[] {
    const interrupted = this.store.interruptedSessions();
    this.store.markRunningAsIdle();
    return interrupted;
  }

  isParked(sessionId: number): boolean {
    return this.parked.has(sessionId);
  }

  removeProject(projectId: number): void {
    for (const s of this.store.listSessions(projectId)) {
      this.unparkSession(s.id, projectId);
      for (const [rid, p] of this.pending) if (p.sessionId === s.id) this.resolvePermission(rid, 'deny');
      this.live.get(s.id)?.close();
      this.live.delete(s.id);
    }
    this.store.removeProject(projectId);
  }

  closeAll(): void {
    for (const rid of [...this.pending.keys()]) this.resolvePermission(rid, 'deny');
    for (const l of this.live.values()) l.close();
    this.live.clear();
  }

  private character(name: string): Character {
    const c = this.opts.loadCharacter
      ? this.opts.loadCharacter(name)
      : loadCharacters(this.opts.charactersDir).characters.find((x) => x.name === name);
    if (!c || c.unsupported) throw new Error(`character not runnable: ${name}`);
    return c;
  }

  private open(sessionId: number): Live {
    const s = this.store.getSession(sessionId)!;
    const ch = this.character(s.character);
    const project = this.store.getProject(s.projectId)!;
    // A session started in a folder that no longer exists can't run (spec §25): say so, don't fail silently.
    if (s.cwd && !fs.existsSync(s.cwd)) throw new SessionGoneError(s.character);
    const setup: SessionSetup = this.opts.sessionSetup?.(s) ?? { cwd: s.cwd ?? project.path, systemPromptAppend: ch.personality };
    const { account, resume } = this.accountFor(s, ch, setup.cwd);
    const provider = this.store.getSession(sessionId)!.provider;
    // Chats (spec §25) talk rather than build: a cheaper model unless the character sets one.
    const model = s.role === 'chat' || s.role === 'meeting'
      ? (ch.tool === provider ? ch.chatModel : undefined) ?? (provider === 'claude-code' ? 'haiku' : DEFAULT_MODEL[provider])
      : ch.tool === provider ? ch.model ?? DEFAULT_MODEL[provider] : DEFAULT_MODEL[provider];
    const resumeId = resume ? this.store.getSession(sessionId)!.nativeId ?? undefined : undefined;
    let release = () => {};
    const onEnd = (err?: string) => {
      release();
      // A closed session ends on a later tick: by then a new one may already be live for this id. Leave that one alone.
      if (this.live.get(sessionId) !== live) return;
      this.live.delete(sessionId);
      if (err) this.setStatus(sessionId, 'error');
      else if (this.store.getSession(sessionId)?.status === 'running') this.setStatus(sessionId, 'idle');
    };
    let live: Live;
    if (provider === 'opencode') {
      // Spec §30: the whole OpenCode process is sandboxed; a read-only role gets no project folder to write.
      const cx = setup.codex ?? { sandboxMode: 'read-only' as const, writable: [] };
      const crew = cx.crew?.();
      if (crew) release = crew.release;
      const b = cx.browser as (McpServerConfig & { command?: string; args?: string[]; env?: Record<string, string> }) | undefined;
      const mcpServers: AcpMcpServer[] = [
        ...(crew ? [{ type: 'http' as const, name: 'crew', url: crew.url, headers: [] }] : []),
        ...(b?.command ? [{ name: 'playwright', command: b.command, args: b.args ?? [], env: Object.entries(b.env ?? {}).map(([name, value]) => ({ name, value })) }] : []),
      ];
      live = (this.opts.createOpencodeSession ?? ((o) => new OpencodeSession(o)))({
        cwd: setup.cwd, model, resumeId, instructions: setup.systemPromptAppend, env: setup.env, mcpServers, proxyUrl: this.opts.opencodeProxy?.(),
        home: this.opts.opencodeHome ?? path.join(os.homedir(), '.crewroom', 'opencode'),
        writable: cx.sandboxMode === 'workspace-write' ? [setup.cwd, ...cx.writable, ...writableExtra(setup)] : [],
        onEvent: (e) => this.onEvent(sessionId, e), onEnd,
        onPermission: (toolName, input, signal) => this.ask(sessionId, toolName, input, signal),
      });
    } else if (provider === 'codex') {
      const cx = setup.codex ?? { sandboxMode: 'read-only' as const, writable: [] };
      const crew = cx.crew?.();
      if (crew) release = crew.release;
      const { type: _t, ...browser } = (cx.browser ?? {}) as McpServerConfig & { type?: string };
      live = (this.opts.createCodexSession ?? ((o) => new CodexSession(o)))({
        cwd: setup.cwd, model, resumeId, codexHome: account?.configDir ?? undefined, instructions: setup.systemPromptAppend,
        configHome: account && this.opts.accounts ? this.opts.accounts.dirOf(account) : undefined,
        sandboxMode: cx.sandboxMode, additionalDirectories: [...writableExtra(setup), ...cx.writable], env: setup.env,
        networkAccess: false, shellEnv: setup.env,
        // Crewroom's own servers only, trusted: Codex can't ask for approval mid-run (spec §24).
        // run_tests can take up to 10 minutes: Codex's own default gives up on a tool after 60 s.
        mcpServers: { ...(crew ? { crew: { url: crew.url, default_tools_approval_mode: 'approve' as const, tool_timeout_sec: 660 } } : {}),
          ...(cx.browser ? { playwright: { ...browser, default_tools_approval_mode: 'approve' as const } } : {}) },
        onEvent: (e) => this.onEvent(sessionId, e), onEnd,
      });
    } else {
      const { codex: _c, ...claude } = setup;
      const key = account ? this.opts.apiKeyOf?.(account.id) : undefined;
      live = this.createSession({
        ...claude,
        ...(account?.configDir ? { configDir: account.configDir } : {}),
        ...(key ? { env: { ...claude.env, ANTHROPIC_API_KEY: key } } : {}),
        model, resumeId,
        onEvent: (e) => this.onEvent(sessionId, e),
        onPermission: (toolName, input, signal) => this.ask(sessionId, toolName, input, signal),
        onEnd,
      });
    }
    this.live.set(sessionId, live);
    return live;
  }

  /**
   * Where a session opens (spec §23, §24): its own account while usable; else another account of the same tool
   * (transcript copied, same conversation); else its backup tool, or back to its main tool, with a handoff brief.
   * Nothing usable: it waits.
   */
  private accountFor(s: Session, ch: Character, cwd: string): { account: Account | null; resume: boolean } {
    const accounts = this.opts.accounts;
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
  private goesHome(s: Session): boolean {
    try { return this.wantsHome(s, this.character(s.character)); } catch { return false; }
  }

  /** Whether a character could start work now: some account of their main or backup tool has room (true without accounts). */
  roomFor(character: string): boolean {
    const accounts = this.opts.accounts;
    if (!accounts) return true;
    let ch: Character;
    try { ch = this.character(character); } catch { return false; }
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
    try { tool = mainTool(this.character(character)); } catch { /* keep the default */ }
    this.emit('accounts-full', { projectId, resetsAt: this.opts.accounts?.earliestReset(tool) ?? null, tool });
  }

  /** Accounts changed: a project holding work for someone who now has room ticks again (it re-holds the rest). */
  private releaseHeld(): void {
    for (const [projectId, set] of [...this.held]) {
      if (![...set].some((c) => this.roomFor(c))) continue;
      this.held.delete(projectId);
      this.emit('room-for-held', { projectId });
    }
  }

  /** Whether some tool the session may use has an account with room. */
  private placeable(sessionId: number): boolean {
    const s = this.store.getSession(sessionId);
    const accounts = this.opts.accounts;
    if (!s || !accounts) return false;
    let ch: Character;
    try { ch = this.character(s.character); } catch { return false; }
    return [s.provider, mainTool(ch), ...(ch.backup ? [ch.backup] : [])].some((p) => !!accounts.pick(null, p));
  }

  /** On its backup tool with "move back at the next step", and the main tool has room. */
  private wantsHome(s: Session, ch: Character): boolean {
    const main = mainTool(ch);
    return s.provider !== main && ch.returnToMain === 'asap' && !!this.opts.accounts?.pick(null, main);
  }

  /** Another account of the same tool: copy the transcript and resume; if that fails, a fresh start with a brief. */
  private sameTool(s: Session, account: Account, cwd: string): { account: Account; resume: boolean } {
    const accounts = this.opts.accounts!;
    if (account.id === s.accountId) return { account, resume: true };
    // A session from before accounts existed ran on the terminal login (account 1).
    const prevId = s.accountId ?? accounts.listAll(s.provider)[0]?.id ?? null;
    this.store.updateSession(s.id, { accountId: account.id });
    if (prevId == null || prevId === account.id || !s.nativeId) return { account, resume: true };
    const prev = accounts.get(prevId);
    let moved = false;
    try {
      moved = s.provider === 'codex' ? moveCodexThread(accounts.dirOfId(prevId), accounts.dirOf(account), s.nativeId)
        : moveTranscript(accounts.dirOfId(prevId), accounts.dirOf(account), cwd, s.nativeId);
    } catch (e) {
      console.error(`moving session ${s.id} to ${account.label} failed:`, (e as Error).message);
    }
    if (!moved) this.handoff.set(s.id, this.brief(s, cwd, TOOL[s.provider])); // before the note: it ends at the pending message
    if (s.accountId != null) this.record(s.id, { kind: 'note', text: `Moved to ${account.label} (${prev?.label ?? 'its old account'} was at its cap).` });
    return { account, resume: moved };
  }

  /**
   * The other tool (spec §24): no conversion. Going back to a tool it ran on resumes that conversation with a short
   * brief of what happened meanwhile; a first switch starts fresh with the handoff brief.
   */
  private switchTool(s: Session, account: Account, cwd: string): { account: Account; resume: boolean } {
    const accounts = this.opts.accounts!;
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
    const events = settled(this.store.listEvents(s.id));
    this.store.updateSession(s.id, { provider: to, accountId: account.id, nativeId: resume ? earlier! : null });
    const back = to === mainTool(this.character(s.character));
    const note = back ? `Back on ${TOOL[to]} (${this.wantsHomeNote(from)}).` : `Continuing on ${TOOL[to]} (every ${TOOL[from]} account is full).`;
    if (resume) {
      // From the message that made it switch (saved just before the switch note) to now.
      let left = lastIndex(events, (e) => e.kind === 'note' && e.text.startsWith(`Continuing on ${TOOL[from]}`));
      if (left > 0 && (events[left - 1].event.kind === 'user_text' || events[left - 1].event.kind === 'message_in')) left--;
      this.handoff.set(s.id, returnBrief({ events: events.slice(Math.max(left, 0)), awayTool: TOOL[from] }));
    } else {
      this.handoff.set(s.id, this.brief(s, cwd, TOOL[from]));
    }
    this.record(s.id, { kind: 'note', text: note });
    return { account, resume };
  }

  private wantsHomeNote(from: Provider): string {
    return this.opts.accounts?.pick(null, from) ? 'it has room again' : `every ${TOOL[from]} account is full`;
  }

  /** The handoff brief for this session: ticket, worktree state, open findings, recent messages. */
  private brief(s: Session, cwd: string, fromTool: string): string {
    const ticket = s.ticketId != null ? this.store.getTicket(s.ticketId) : undefined;
    const git = (args: string[]) => { try { return execFileSync('git', args, { cwd, timeout: 3000 }).toString().trim(); } catch { return ''; } };
    const findings = (ticket?.verdicts ?? []).filter((v) => !v.ok).flatMap((v) => [
      ...(v.findings ?? []).filter((f) => f.severity === 'blocking').map((f) => `${v.by}: ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}${f.text}`),
      ...(v.results ?? []).filter((r) => !r.ok).map((r) => `${v.by}: failed "${r.name}"${r.actual ? ` (got ${r.actual})` : ''}`),
    ]);
    return handoffBrief({ ticket, events: settled(this.store.listEvents(s.id)), findings, fromTool,
      worktree: ticket ? { commits: git(['log', '--oneline', '-8']), changed: git(['status', '--short']) } : undefined });
  }

  private onEvent(sessionId: number, e: SwarmEvent): void {
    if (e.kind === 'rate_limit') {
      const accountId = this.store.getSession(sessionId)?.accountId;
      if (accountId != null) this.opts.accounts?.observe(accountId, e);
    }
    // Each turn is charged to the account that ran it (sessions move between accounts).
    if (e.kind === 'turn_done') {
      e = { ...e, accountId: this.store.getSession(sessionId)?.accountId ?? null };
      if (e.accountId != null) this.opts.accounts?.spendChanged(e.accountId);
    }
    // Claude reports a turn the user stopped as an error; record it as a clean stop instead.
    if (e.kind === 'turn_done' && e.isError && this.stopping.has(sessionId)) {
      e = { ...e, isError: false, stopped: true, errorText: undefined };
    }
    this.record(sessionId, e);
    if (e.kind === 'session_started') this.emit('session', this.store.updateSession(sessionId, { nativeId: e.nativeId, model: e.model }));
    if (e.kind === 'turn_done') {
      // Codex reports usage in its own logs, not in its events: read them after every turn (no tokens).
      const s = this.store.getSession(sessionId);
      if (s?.provider === 'codex' && s.accountId != null) void this.opts.accounts?.refresh(s.accountId);
      if (!this.checkAccount(sessionId, e)) this.setStatus(sessionId, e.isError ? 'error' : 'idle');
    }
  }

  /**
   * Spec §23, at a turn boundary: on a limit error the session moves now and resends its last message; over the
   * cap it closes, so the next message opens it on another account. With no account left it waits (no loop).
   */
  private checkAccount(sessionId: number, e: Extract<SwarmEvent, { kind: 'turn_done' }>): boolean {
    const accounts = this.opts.accounts;
    const accountId = this.store.getSession(sessionId)?.accountId;
    if (!accounts || accountId == null) return false;
    if (this.parked.has(sessionId)) return true; // already waiting for an account: a late turn end changes nothing
    const limited = e.isError && LIMIT_ERROR.test(e.errorText ?? '');
    if (limited) accounts.limitHit(accountId);
    if (!limited && !accounts.overCap(accountId) && !this.goesHome(this.store.getSession(sessionId)!)) return false;
    const live = this.live.get(sessionId);
    // What hasn't run yet goes along: the failed message (on a limit) and everything queued behind it.
    const failed = limited ? live?.current?.() ?? this.lastSent.get(sessionId) ?? null : null;
    const queued = live?.pending?.() ?? [];
    live?.close();
    this.live.delete(sessionId);
    const carry = [...(failed ? [failed] : []), ...queued];
    if (!carry.length) return false;
    this.setStatus(sessionId, 'idle');
    for (const t of carry) if (!this.dispatch(sessionId, t)) break;
    return true;
  }

  private ask(sessionId: number, toolName: string, input: unknown, signal: AbortSignal): Promise<'allow' | 'deny'> {
    const request: PermissionRequest = { requestId: randomUUID(), sessionId, toolName, input };
    if (signal.aborted) return Promise.resolve('deny');
    return new Promise((resolve) => {
      this.pending.set(request.requestId, { sessionId, request, resolve });
      this.record(sessionId, { kind: 'permission', requestId: request.requestId, toolName, input });
      // Waiting first: a listener may answer at once (a rule), which sets it running again.
      this.setStatus(sessionId, 'waiting');
      this.emit('permission', request);
      signal.addEventListener('abort', () => this.resolvePermission(request.requestId, 'deny'), { once: true });
    });
  }

  private record(sessionId: number, e: SwarmEvent): void {
    this.emit('event', this.store.appendEvent(sessionId, e));
  }

  private setStatus(sessionId: number, status: SessionStatus): void {
    this.emit('session', this.store.updateSession(sessionId, { status }));
  }
}
