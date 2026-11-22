import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ClaudeSession, type ClaudeSessionOpts } from './claudeSession';
import { loadCharacters } from './characters';
import type { Store } from './store';
import type { Character, PermissionRequest, Role, Session, SessionStatus, SwarmEvent } from '../shared/types';

export type { PermissionRequest };

type Live = Pick<ClaudeSession, 'send' | 'interrupt' | 'close'>;

/** How a session runs: where, with which prompt, tools and limits. Team provides this per role. */
export type SessionSetup = Pick<
  ClaudeSessionOpts,
  'cwd' | 'systemPromptAppend' | 'env' | 'mcpServers' | 'allowedTools' | 'disallowedTools' | 'permissionMode' | 'sandbox' | 'preCheck' | 'additionalDirectories'
>;

export interface SessionManagerOpts {
  charactersDir: string;
  createSession?: (o: ClaudeSessionOpts) => Live;
  sessionSetup?: (s: Session) => SessionSetup;
  loadCharacter?: (name: string) => Character | undefined;
}
interface Pending { sessionId: number; request: PermissionRequest; resolve: (d: 'allow' | 'deny') => void }

/**
 * Owns live sessions. Events: 'event' (StoredEvent), 'session' (Session),
 * 'permission' (PermissionRequest), 'permissionResolved' (requestId).
 */
export class SessionManager extends EventEmitter {
  private live = new Map<number, Live>();
  private pending = new Map<string, Pending>();
  private stopping = new Set<number>(); // sessions whose current turn the user stopped
  private takenOver = new Set<number>(); // sessions the user is running in a terminal: the agent stays paused
  private createSession: (o: ClaudeSessionOpts) => Live;

  constructor(private store: Store, private opts: SessionManagerOpts) {
    super();
    this.createSession = opts.createSession ?? ((o) => new ClaudeSession(o));
  }

  start(i: { projectId: number; character: string; prompt: string; role?: Role; ticketId?: number; cwd?: string; title?: string }): Session {
    this.character(i.character);
    const title = i.title ?? i.prompt.trim().split('\n')[0].slice(0, 60);
    const s = this.store.createSession({ projectId: i.projectId, character: i.character, title, role: i.role, ticketId: i.ticketId, cwd: i.cwd });
    this.emit('session', s);
    this.send(s.id, i.prompt);
    return this.store.getSession(s.id)!;
  }

  send(sessionId: number, text: string): void {
    if (this.takenOver.has(sessionId)) throw new Error('You took over this session in the terminal. Hand back first.');
    this.stopping.delete(sessionId);
    this.record(sessionId, { kind: 'user_text', text });
    let live: Live;
    try {
      live = this.live.get(sessionId) ?? this.open(sessionId);
    } catch (e) {
      // Keep the message and say why it can't run (e.g. the character file was renamed or broken).
      this.record(sessionId, { kind: 'error', text: `${(e as Error).message}. Check the characters folder.` });
      this.setStatus(sessionId, 'error');
      return;
    }
    this.setStatus(sessionId, 'running');
    live.send(text);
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
    let target: Live;
    try {
      target = live ?? this.open(sessionId);
    } catch (e) {
      this.record(sessionId, { kind: 'error', text: `${(e as Error).message}. Check the characters folder.` });
      this.setStatus(sessionId, 'error');
      return;
    }
    this.stopping.delete(sessionId);
    this.setStatus(sessionId, 'running');
    target.send(`Message from ${from}: ${text}`);
  }

  /** Ends a session for good (e.g. its ticket was merged); it can still be reopened by sending to it. */
  close(sessionId: number): void {
    for (const [rid, p] of this.pending) if (p.sessionId === sessionId) this.resolvePermission(rid, 'deny');
    this.live.get(sessionId)?.close();
    this.live.delete(sessionId);
    if (this.store.getSession(sessionId)?.status !== 'error') this.setStatus(sessionId, 'idle');
  }

  /**
   * Take over (spec §11): the agent stops so the user can open its native Claude session in the terminal
   * (`claude --resume <nativeId>` in its folder). Hand back to let the agent continue from there.
   */
  takeOver(sessionId: number): { cwd: string; nativeId: string } {
    const s = this.store.getSession(sessionId)!;
    if (!s.nativeId) throw new Error("This session hasn't started yet, so there is nothing to take over.");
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
    for (const [rid, p] of this.pending) if (p.sessionId === sessionId) this.resolvePermission(rid, 'deny');
    this.stopping.add(sessionId);
    await this.live.get(sessionId)?.interrupt();
    this.setStatus(sessionId, 'idle');
  }

  resolvePermission(requestId: string, decision: 'allow' | 'deny'): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    const { toolName, input } = p.request;
    this.record(p.sessionId, { kind: 'permission', requestId, toolName, input, decision });
    this.emit('permissionResolved', requestId);
    if (this.store.getSession(p.sessionId)?.status === 'waiting' && ![...this.pending.values()].some((x) => x.sessionId === p.sessionId)) {
      this.setStatus(p.sessionId, 'running');
    }
    p.resolve(decision);
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  recoverOnStartup(): void {
    this.store.markRunningAsIdle();
  }

  removeProject(projectId: number): void {
    for (const s of this.store.listSessions(projectId)) {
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
    const setup: SessionSetup = this.opts.sessionSetup?.(s) ?? { cwd: s.cwd ?? project.path, systemPromptAppend: ch.personality };
    const live = this.createSession({
      ...setup,
      model: ch.model,
      resumeId: s.nativeId ?? undefined,
      onEvent: (e) => this.onEvent(sessionId, e),
      onPermission: (toolName, input, signal) => this.ask(sessionId, toolName, input, signal),
      onEnd: (err) => {
        // A closed session ends on a later tick: by then a new one may already be live for this id. Leave that one alone.
        if (this.live.get(sessionId) !== live) return;
        this.live.delete(sessionId);
        if (err) this.setStatus(sessionId, 'error');
        else if (this.store.getSession(sessionId)?.status === 'running') this.setStatus(sessionId, 'idle');
      },
    });
    this.live.set(sessionId, live);
    return live;
  }

  private onEvent(sessionId: number, e: SwarmEvent): void {
    // Claude reports a turn the user stopped as an error; record it as a clean stop instead.
    if (e.kind === 'turn_done' && e.isError && this.stopping.has(sessionId)) {
      e = { ...e, isError: false, stopped: true, errorText: undefined };
    }
    this.record(sessionId, e);
    if (e.kind === 'session_started') this.emit('session', this.store.updateSession(sessionId, { nativeId: e.nativeId, model: e.model }));
    if (e.kind === 'turn_done') this.setStatus(sessionId, e.isError ? 'error' : 'idle');
  }

  private ask(sessionId: number, toolName: string, input: unknown, signal: AbortSignal): Promise<'allow' | 'deny'> {
    const request: PermissionRequest = { requestId: randomUUID(), sessionId, toolName, input };
    if (signal.aborted) return Promise.resolve('deny');
    return new Promise((resolve) => {
      this.pending.set(request.requestId, { sessionId, request, resolve });
      this.record(sessionId, { kind: 'permission', requestId: request.requestId, toolName, input });
      this.emit('permission', request);
      this.setStatus(sessionId, 'waiting');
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
