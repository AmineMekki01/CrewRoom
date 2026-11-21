import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ClaudeSession, type ClaudeSessionOpts } from './claudeSession';
import { loadCharacters } from './characters';
import type { Store } from './store';
import type { Character, PermissionRequest, Session, SessionStatus, SwarmEvent } from '../shared/types';

export type { PermissionRequest };

type Live = Pick<ClaudeSession, 'send' | 'interrupt' | 'close'>;
interface Pending { sessionId: number; request: PermissionRequest; resolve: (d: 'allow' | 'deny') => void }

/**
 * Owns live sessions. Events: 'event' (StoredEvent), 'session' (Session),
 * 'permission' (PermissionRequest), 'permissionResolved' (requestId).
 */
export class SessionManager extends EventEmitter {
  private live = new Map<number, Live>();
  private pending = new Map<string, Pending>();
  private stopping = new Set<number>(); // sessions whose current turn the user stopped
  private createSession: (o: ClaudeSessionOpts) => Live;

  constructor(private store: Store, private opts: { charactersDir: string; createSession?: (o: ClaudeSessionOpts) => Live }) {
    super();
    this.createSession = opts.createSession ?? ((o) => new ClaudeSession(o));
  }

  start(i: { projectId: number; character: string; prompt: string }): Session {
    this.character(i.character);
    const title = i.prompt.trim().split('\n')[0].slice(0, 60);
    const s = this.store.createSession({ projectId: i.projectId, character: i.character, title });
    this.emit('session', s);
    this.send(s.id, i.prompt);
    return this.store.getSession(s.id)!;
  }

  send(sessionId: number, text: string): void {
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
    const c = loadCharacters(this.opts.charactersDir).characters.find((x) => x.name === name);
    if (!c || c.unsupported) throw new Error(`character not runnable: ${name}`);
    return c;
  }

  private open(sessionId: number): Live {
    const s = this.store.getSession(sessionId)!;
    const ch = this.character(s.character);
    const project = this.store.getProject(s.projectId)!;
    const live = this.createSession({
      cwd: project.path,
      model: ch.model,
      personality: ch.personality,
      resumeId: s.nativeId ?? undefined,
      onEvent: (e) => this.onEvent(sessionId, e),
      onPermission: (toolName, input, signal) => this.ask(sessionId, toolName, input, signal),
      onEnd: (err) => {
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
