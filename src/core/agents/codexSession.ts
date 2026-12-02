import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Codex, type CodexOptions, type ThreadEvent, type ThreadOptions } from '@openai/codex-sdk';
import type { SwarmEvent } from '../../shared/types';

/** The part of the Codex SDK Crewroom uses (tests inject a fake). */
export interface CodexLike {
  startThread(o?: ThreadOptions): CodexThread;
  resumeThread(id: string, o?: ThreadOptions): CodexThread;
}
interface CodexThread {
  runStreamed(input: string, t?: { signal?: AbortSignal }): Promise<{ events: AsyncGenerator<ThreadEvent> }>;
}

export interface McpServerConfig {
  url?: string; command?: string; args?: string[]; env?: Record<string, string>;
  /** "approve": Codex runs this server's tools without asking (it can't ask: approval policy is never). */
  default_tools_approval_mode?: 'approve';
  /** Seconds Codex waits for one tool call (its default is 60). */
  tool_timeout_sec?: number;
}

export interface CodexSessionOpts {
  cwd: string;
  model?: string;
  resumeId?: string;
  /** CODEX_HOME of the account; undefined = the terminal's ~/.codex. */
  codexHome?: string;
  /** The folder whose config.toml Codex reads (the account's, or ~/.codex): its MCP servers are switched off. */
  configHome?: string;
  /** Network for the agent's commands (default off: Codex has no domain allowlist, so a push could not be stopped). */
  networkAccess?: boolean;
  /** Set in every agent shell whatever the user's Codex shell settings (the git hooks rely on them). */
  shellEnv?: Record<string, string>;
  /** The character's prompt: who they are, their role, the project and ticket (Codex `developer_instructions`). */
  instructions: string;
  sandboxMode: 'workspace-write' | 'read-only';
  additionalDirectories?: string[];
  env?: Record<string, string>;
  /** Replaces the user's own Codex MCP servers for this agent (spec §24). */
  mcpServers: Record<string, McpServerConfig>;
  onEvent: (e: SwarmEvent) => void;
  onEnd: (error?: string) => void;
  codexFactory?: (o: CodexOptions) => CodexLike;
}

const MAX_OUTPUT = 4000;

/** The user's own Codex MCP servers in a config.toml (top-level `[mcp_servers.<name>]` tables). */
export function userMcpServers(configHome?: string): string[] {
  if (!configHome) return [];
  let text: string;
  try { text = fs.readFileSync(path.join(configHome, 'config.toml'), 'utf8'); } catch { return []; }
  const names = [...text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)].map((m) => m[1] ?? m[2]);
  return [...new Set(names)];
}

/** The Codex binary that comes with Crewroom (the SDK's), for take over and login; `codex` on PATH as a fallback. */
export function codexBinary(): string {
  try {
    const req = createRequire(__filename);
    const pkg = path.dirname(req.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
    const find = (dir: string, depth: number): string | null => {
      for (const n of fs.readdirSync(dir)) {
        const p = path.join(dir, n);
        if (n === 'codex' && fs.statSync(p).isFile()) return p;
        if (depth < 4 && fs.statSync(p).isDirectory()) { const f = find(p, depth + 1); if (f) return f; }
      }
      return null;
    };
    return find(path.join(pkg, 'vendor'), 0) ?? 'codex';
  } catch {
    return 'codex';
  }
}

/** One Codex event → Crewroom's events (spec §24): the same history, memory and UI as Claude sessions. */
export function codexNormalize(e: ThreadEvent, model: string): SwarmEvent[] {
  switch (e.type) {
    case 'thread.started':
      return [{ kind: 'session_started', nativeId: e.thread_id, model }];
    case 'turn.completed':
      return [{ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: e.usage.input_tokens, outputTokens: e.usage.output_tokens }];
    case 'turn.failed':
      return [{ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: e.error.message }];
    case 'error':
      return [{ kind: 'error', text: e.message }];
    case 'item.completed': {
      const it = e.item;
      if (it.type === 'agent_message') return [{ kind: 'assistant_text', text: it.text }];
      if (it.type === 'command_execution') {
        return [{ kind: 'tool_call', toolUseId: it.id, name: 'Bash', input: { command: it.command } },
          { kind: 'tool_result', toolUseId: it.id, isError: (it.exit_code ?? 0) !== 0 || it.status === 'failed', text: it.aggregated_output.slice(-MAX_OUTPUT) }];
      }
      if (it.type === 'file_change') {
        return [{ kind: 'tool_call', toolUseId: it.id, name: 'Edit', input: { files: it.changes.map((c) => c.path) } },
          { kind: 'tool_result', toolUseId: it.id, isError: it.status === 'failed', text: it.changes.map((c) => `${c.kind} ${c.path}`).join('\n') }];
      }
      if (it.type === 'mcp_tool_call') {
        const text = it.error?.message ?? (it.result?.content ?? []).map((c) => ('text' in c ? c.text : '')).join('\n');
        return [{ kind: 'tool_call', toolUseId: it.id, name: `mcp__${it.server}__${it.tool}`, input: it.arguments },
          { kind: 'tool_result', toolUseId: it.id, isError: it.status === 'failed' || !!it.error, text: text.slice(0, MAX_OUTPUT) }];
      }
      if (it.type === 'error') return [{ kind: 'error', text: it.message }];
      return []; // reasoning, todo lists, web searches: not part of the history
    }
    default:
      return [];
  }
}

/**
 * A Codex agent (spec §24), with the same send / interrupt / close as a Claude session. Codex is turn based:
 * messages wait for the running turn and run one at a time, in order.
 */
export class CodexSession {
  private queue: string[] = [];
  private running: string | null = null;
  private closed = false;
  private abort: AbortController | null = null;
  private thread: CodexThread;

  constructor(private o: CodexSessionOpts) {
    // Codex merges these into the user's config.toml: switch the user's own MCP servers off (spec §24) and drop
    // their extra writable folders, so an agent gets exactly Crewroom's tools and folders.
    const off = Object.fromEntries(userMcpServers(o.configHome).filter((n) => !o.mcpServers[n]).map((n) => [n, { enabled: false }]));
    const config: Record<string, unknown> = {
      mcp_servers: { ...o.mcpServers, ...off }, developer_instructions: o.instructions,
      // Codex's workspace-write also allows all of /tmp and $TMPDIR by default: like Claude agents, only their
      // folder and the folders Crewroom adds (verified live 2026-11-23: a write into /tmp succeeded without this).
      sandbox_workspace_write: { exclude_slash_tmp: true, exclude_tmpdir_env_var: true, writable_roots: [] },
      ...(o.shellEnv && Object.keys(o.shellEnv).length ? { shell_environment_policy: { set: o.shellEnv } } : {}),
    };
    const env = { ...process.env, ...o.env, ...(o.codexHome ? { CODEX_HOME: o.codexHome } : {}) } as Record<string, string>;
    const codex = (o.codexFactory ?? ((x) => new Codex(x) as unknown as CodexLike))({ env, config: config as CodexOptions['config'] });
    const thread: ThreadOptions = {
      workingDirectory: o.cwd, model: o.model, sandboxMode: o.sandboxMode, approvalPolicy: 'never', skipGitRepoCheck: true,
      additionalDirectories: o.additionalDirectories, networkAccessEnabled: o.networkAccess ?? false,
    };
    this.thread = o.resumeId ? codex.resumeThread(o.resumeId, thread) : codex.startThread(thread);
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
    this.abort?.abort();
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.abort?.abort();
    setTimeout(() => this.o.onEnd(), 0);
  }

  private pumping = false;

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
    const abort = (this.abort = new AbortController());
    const model = this.o.model ?? 'default';
    let ended = false; // the turn already reported its end: Codex exiting non-zero after a failed turn says nothing new
    try {
      const { events } = await this.thread.runStreamed(text, { signal: abort.signal });
      for await (const e of events) {
        if (e.type === 'turn.completed' || e.type === 'turn.failed') ended = true;
        for (const x of codexNormalize(e, model)) this.o.onEvent(x);
      }
    } catch (e) {
      if (this.closed || ended) return;
      if (abort.signal.aborted) {
        this.o.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 0, outputTokens: 0, stopped: true });
        return;
      }
      const msg = (e as Error).message;
      this.o.onEvent({ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0,
        errorText: /limit|quota/i.test(msg) ? msg : `Codex isn't available: ${msg}. Install it or log in (Settings → Accounts).` });
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
