import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { opencodeSandboxProfile } from '../workspace/apps';
import type { SwarmEvent } from '../../shared/types';

/** An MCP server as ACP passes it (spec §30). */
export type AcpMcpServer =
  | { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] }
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] };

export interface OpencodeSessionOpts {
  cwd: string;
  model?: string;
  resumeId?: string;
  /** The character's prompt: OpenCode ignores ACP's system prompt, so it goes on the first message of each process. */
  instructions: string;
  /** Folders the agent may write besides its OpenCode home (the whole process is sandboxed). */
  writable: string[];
  /** The agents' own OpenCode home (data, state, cache, config, tmp): never the user's own OpenCode (spec §30). */
  home: string;
  env?: Record<string, string>;
  mcpServers: AcpMcpServer[];
  /** Crewroom's egress proxy: the process's only way out (spec §30). */
  proxyUrl?: string;
  onEvent: (e: SwarmEvent) => void;
  onEnd: (error?: string) => void;
  onPermission?: (toolName: string, input: unknown, signal: AbortSignal) => Promise<'allow' | 'deny'>;
  /** Tests: the command instead of `opencode acp`, and no sandbox. */
  command?: string[];
  sandbox?: boolean;
  /** How long a stopped turn may take to end before the process is closed (default 10 s). */
  cancelGraceMs?: number;
}

/** The environment that points OpenCode at the agents' own home instead of the user's. */
export function opencodeHomeEnv(home: string): Record<string, string> {
  return { XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_CONFIG_HOME: path.join(home, 'config') };
}

/**
 * Files on a branch that change OpenCode's project config (plugins, MCP commands): `opencode` run outside the sandbox
 * there (take over) would run that code. Compared with the default branch.
 */
export function opencodeConfigChanges(cwd: string, base: string): Promise<string[]> {
  return new Promise((resolve) => execFile('git', ['diff', '--name-only', `${base}...HEAD`], { cwd }, (_e, out) =>
    resolve(String(out ?? '').split('\n').filter((f) => f.startsWith('.opencode/') || /^opencode\.jsonc?$/.test(f)))));
}

const MAX_OUTPUT = 4000;

/** The opencode binary: apps opened from the Finder have little on PATH. */
export function opencodeBinary(): string {
  const candidates = ['/opt/homebrew/bin/opencode', '/usr/local/bin/opencode', path.join(os.homedir(), '.opencode', 'bin', 'opencode')];
  return candidates.find((c) => fs.existsSync(c)) ?? 'opencode';
}

type Rpc = { jsonrpc: '2.0'; id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string } };

/**
 * A character's session on OpenCode (spec §30): `opencode acp` spoken to over stdio JSON-RPC, inside the macOS
 * sandbox, its network only through the egress proxy. One prompt at a time; the rest wait in order.
 */
export class OpencodeSession {
  private proc: ChildProcess;
  private nextId = 0;
  private calls = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  private buf = '';
  private stderr: string[] = [];
  private ready: Promise<string>;
  private sessionId: string | null = null;
  private queue: string[] = [];
  private running: string | null = null;
  private pumping = false;
  private closed = false;
  /** close() was called: no more turn reports. */
  private quitting = false;
  private instructed = false;
  private replaying = true;
  private text = '';
  private cost = 0;
  private permissions = new Map<number, AbortController>();
  /** Tool calls announced before their input: shown once the input is known (or the call ends). */
  private tools = new Map<string, { name: string; input: unknown; shown: boolean }>();
  private blocked: string | null = null;
  /** The running turn was ended by interrupt(): its late answer reports nothing. */
  private stopped = false;

  constructor(private o: OpencodeSessionOpts) {
    const [bin, ...args] = o.command ?? [opencodeBinary(), 'acp'];
    const sandboxed = o.sandbox ?? true;
    const proxy = o.proxyUrl ? { HTTPS_PROXY: o.proxyUrl, HTTP_PROXY: o.proxyUrl, https_proxy: o.proxyUrl, http_proxy: o.proxyUrl } : {};
    const local = '127.0.0.1,localhost,::1';
    // Its own OpenCode home and temp folder; no ssh agent (spec §30).
    const own = opencodeHomeEnv(o.home);
    for (const d of [...Object.values(own), path.join(o.home, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(o.home, 'tmp', 's-'));
    const env: Record<string, string> = { ...process.env, ...o.env, ...proxy, ...own, TMPDIR: tmp, NO_PROXY: local, no_proxy: local } as Record<string, string>;
    delete env.SSH_AUTH_SOCK;
    // No network without the proxy: rather than an agent whose model calls fail and retry, a clear error.
    const blocked = sandboxed && !o.proxyUrl ? "OpenCode can't start yet: Crewroom's network proxy isn't running. Try again in a moment." : null;
    this.proc = spawn(blocked ? '/usr/bin/false' : sandboxed ? '/usr/bin/sandbox-exec' : bin, blocked ? [] : sandboxed ? ['-p', opencodeSandboxProfile([...o.writable], o.home), bin, ...args] : args, {
      cwd: o.cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env,
    });
    if (blocked) this.blocked = blocked;
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stdout!.on('data', (d: string) => this.read(d));
    this.proc.stderr!.on('data', (d: string) => { this.stderr.push(...d.split('\n').filter(Boolean)); this.stderr.splice(0, Math.max(0, this.stderr.length - 20)); });
    this.proc.on('error', (e) => this.died(e.message));
    this.proc.on('exit', (code) => { if (!this.closed) this.died(`exit code ${code}`); });
    this.proc.stdin!.on('error', () => undefined);
    this.ready = this.start();
    this.ready.catch(() => undefined);
  }

  private async start(): Promise<string> {
    if (this.blocked) throw new Error(this.blocked);
    await this.call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'crewroom', version: '1' } });
    let id: string | null = null;
    if (this.o.resumeId) {
      try {
        await this.call('session/load', { sessionId: this.o.resumeId, cwd: this.o.cwd, mcpServers: this.o.mcpServers });
        id = this.o.resumeId;
      } catch (e) {
        if (this.closed) throw e;
        this.o.onEvent({ kind: 'note', text: `OpenCode couldn't reopen the earlier conversation (${(e as Error).message}): starting a new one.` });
      }
    }
    id ??= (await this.call('session/new', { cwd: this.o.cwd, mcpServers: this.o.mcpServers })).sessionId as string;
    this.sessionId = id;
    this.replaying = false; // what came before this point was the replayed history
    if (this.o.model) await this.call('session/set_config_option', { sessionId: id, configId: 'model', value: this.o.model });
    this.o.onEvent({ kind: 'session_started', nativeId: id, model: this.o.model ?? 'opencode default' });
    return id;
  }

  send(text: string): void {
    if (this.closed) return;
    this.queue.push(text);
    void this.pump();
  }

  /** Messages not run yet, in order (a session that moves takes them along). */
  pending(): string[] {
    return [...this.queue];
  }

  /** The message of the running turn, if any. */
  current(): string | null {
    return this.running;
  }

  async interrupt(): Promise<void> {
    this.queue = [];
    for (const c of this.permissions.values()) c.abort();
    if (!this.running) return;
    if (this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId });
    // A turn that doesn't end (OpenCode ignores the stop, or it's still starting): end it and close the process.
    const turn = this.running;
    setTimeout(() => {
      if (this.running !== turn || this.closed) return;
      this.flush();
      this.end({ isError: false, stopped: true });
      this.stopped = true;
      this.close();
    }, this.o.cancelGraceMs ?? 10_000).unref();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.quitting = true;
    this.queue = [];
    for (const c of this.permissions.values()) c.abort();
    this.proc.stdin!.end();
    const pid = this.proc.pid;
    setTimeout(() => killTree(pid), 2000).unref();
    setTimeout(() => this.o.onEnd(), 0);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.queue.length) {
        this.running = this.queue.shift()!;
        await this.turn(this.running);
        this.running = null;
      }
    } finally {
      this.pumping = false;
      this.running = null;
    }
  }

  private async turn(text: string): Promise<void> {
    let sessionId: string;
    try {
      sessionId = await this.ready;
    } catch (e) {
      this.end({ isError: true, errorText: this.why((e as Error).message) });
      return;
    }
    // The character's instructions, once per process: OpenCode keeps them in the conversation from then on.
    const prompt = this.instructed ? text : `<crewroom-instructions>\n${this.o.instructions.trim()}\n</crewroom-instructions>\n\n${text}`;
    this.instructed = true;
    try {
      const r = await this.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
      if (this.stopped) return;
      this.flush();
      this.end({ isError: false, inputTokens: r?.usage?.inputTokens ?? 0, outputTokens: r?.usage?.outputTokens ?? 0, stopped: r?.stopReason === 'cancelled' });
    } catch (e) {
      this.flush();
      if (!this.quitting) this.end({ isError: true, errorText: this.why((e as Error).message) });
    }
  }


  private end(o: { isError: boolean; inputTokens?: number; outputTokens?: number; stopped?: boolean; errorText?: string }): void {
    // OpenCode reports the session's cost so far, as Claude does: shown as is (spec §30).
    this.o.onEvent({ kind: 'turn_done', isError: o.isError, costUsd: this.cost, inputTokens: o.inputTokens ?? 0, outputTokens: o.outputTokens ?? 0,
      ...(o.errorText ? { errorText: o.errorText } : { stopped: o.stopped ?? false }) });
  }

  private why(msg: string): string {
    if (/auth_required|authenticat|unauthori[sz]ed|not (signed|logged) in/i.test(msg)) return "OpenCode isn't signed in: run `opencode auth login` in a terminal, then try again.";
    return msg.startsWith('OpenCode') ? msg : `OpenCode: ${msg}`;
  }

  private died(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const why = `OpenCode stopped (${reason})${this.stderr.length ? `: ${this.stderr.slice(-3).join(' / ')}` : ''}`;
    for (const c of this.calls.values()) c.reject(new Error(why));
    this.calls.clear();
    for (const c of this.permissions.values()) c.abort(); // the question is moot: withdraw it from the Inbox
    killTree(this.proc.pid);
    this.o.onEnd(why);
  }

  private flush(): void {
    const t = this.text.trim();
    this.text = '';
    if (t) this.o.onEvent({ kind: 'assistant_text', text: t });
  }

  // --- JSON-RPC ---

  private write(m: Rpc): void {
    if (!this.proc.stdin!.writable) return;
    this.proc.stdin!.write(`${JSON.stringify(m)}\n`);
  }

  private call(method: string, params: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new Error('OpenCode stopped'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private read(d: string): void {
    this.buf += d;
    let n: number;
    while ((n = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, n).trim();
      this.buf = this.buf.slice(n + 1);
      if (!line) continue;
      let m: Rpc;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && !m.method) {
        const c = this.calls.get(m.id);
        this.calls.delete(m.id);
        if (m.error) c?.reject(new Error(m.error.message)); else c?.resolve(m.result);
      } else if (m.method === 'session/update') this.update(m.params?.update ?? {});
      else if (m.method === 'session/request_permission' && m.id != null) void this.permission(m.id, m.params);
      else if (m.id != null) this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Crewroom doesn't handle ${m.method}` } } as Rpc);
    }
  }

  private update(u: any): void {
    if (this.replaying || u._meta?.['opencode/child-session']) return; // old history; a subagent's inner steps
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') this.text += u.content.text;
        break;
      case 'tool_call':
        this.flush();
        this.tools.set(u.toolCallId, { name: u.title ?? u.kind ?? 'tool', input: u.rawInput ?? {}, shown: false });
        this.toolUpdate(u);
        break;
      case 'tool_call_update':
        this.toolUpdate(u);
        break;
      case 'usage_update':
        if (typeof u.cost?.amount === 'number') this.cost = u.cost.amount;
        break;
      default:
    }
  }

  private toolUpdate(u: any): void {
    const t = this.tools.get(u.toolCallId);
    if (!t) return;
    const final = u.status === 'completed' || u.status === 'failed';
    if (u.rawInput && Object.keys(u.rawInput).length) t.input = u.rawInput;
    if (!t.shown && (final || (t.input && Object.keys(t.input as object).length))) {
      t.shown = true;
      this.o.onEvent({ kind: 'tool_call', toolUseId: u.toolCallId, name: t.name, input: t.input });
    }
    if (final) {
      this.tools.delete(u.toolCallId);
      this.result(u);
    }
  }

  private result(u: any): void {
    const parts = (u.content ?? []).map((c: any) => (c.type === 'content' && c.content?.type === 'text' ? c.content.text : c.type === 'diff' ? `edited ${c.path}` : ''));
    const text = parts.filter(Boolean).join('\n') || (typeof u.rawOutput === 'string' ? u.rawOutput : '');
    this.o.onEvent({ kind: 'tool_result', toolUseId: u.toolCallId, isError: u.status === 'failed', text: text.slice(0, MAX_OUTPUT) });
  }

  /** OpenCode asks only for what its policy marks "ask" (spec §30): the user decides, like Claude's prompts. */
  private async permission(id: number, p: any): Promise<void> {
    const options: { optionId: string; kind: string }[] = p.options ?? [];
    const pick = (kind: string) => options.find((o) => o.kind === kind)?.optionId;
    const abort = new AbortController();
    this.permissions.set(id, abort);
    let decision: 'allow' | 'deny' = 'deny';
    try {
      if (this.o.onPermission) decision = await this.o.onPermission(p.toolCall?.title ?? 'tool', p.toolCall?.rawInput ?? {}, abort.signal);
    } catch { /* denied */ } finally {
      this.permissions.delete(id);
    }
    const optionId = abort.signal.aborted ? undefined : decision === 'allow' ? pick('allow_once') : pick('reject_once');
    this.write({ jsonrpc: '2.0', id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
  }
}

/** Kills a process and everything it started (OpenCode's own server runs in its own process group). */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  let kids: number[] = [];
  try { kids = execFileSync('pgrep', ['-P', String(pid)], { timeout: 2000 }).toString().split('\n').map(Number).filter(Boolean); } catch { /* none */ }
  for (const k of kids) killTree(k);
  try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group leader, or gone */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}
