import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type SDKUserMessage, type Options, type SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './asyncQueue';
import { normalize } from './normalize';
import type { SwarmEvent } from '../../shared/types';

export type QueryFn = typeof query;
export type PermissionAsk = (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<'allow' | 'deny'>;

export interface ClaudeSessionOpts {
  cwd: string;
  model?: string;
  systemPromptAppend: string;
  resumeId?: string;
  configDir?: string;
  env?: Record<string, string>;
  mcpServers?: Options['mcpServers'];
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: 'default' | 'acceptEdits';
  sandbox?: SandboxSettings;
  /** Extra folders the agent may work in besides cwd (e.g. its scratch folder). */
  additionalDirectories?: string[];
  /** A reason to deny this tool call outright (no question to the user), or null. */
  preCheck?: (toolName: string, input: Record<string, unknown>) => string | null;
  onEvent: (e: SwarmEvent) => void;
  onPermission: PermissionAsk;
  onEnd: (error?: string) => void;
  queryFn?: QueryFn;
}

/** One live Claude Code session, kept open with streaming input. */
export class ClaudeSession {
  private input = new AsyncQueue<SDKUserMessage>();
  private abort = new AbortController();
  private q: ReturnType<QueryFn>;

  constructor(private o: ClaudeSessionOpts) {
    const autoBash = !!o.sandbox?.enabled && o.sandbox.allowUnsandboxedCommands === false && !excludesCommands(o.configDir);
    const options: Options = {
      cwd: o.cwd,
      model: o.model,
      resume: o.resumeId,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: o.systemPromptAppend },
      permissionMode: o.permissionMode ?? 'acceptEdits',
      settingSources: ['user', 'project'],
      // The user's commits and PRs stay theirs: no co-author trailer or tool footer.
      settings: { attribution: { commit: '', pr: '' } },
      abortController: this.abort,
      canUseTool: async (toolName, input, { signal, matchedAskRule }) => {
        const reason = o.preCheck?.(toolName, input);
        if (reason) return { behavior: 'deny', message: reason };
        // Spec §28: a shell command that can only run inside the sandbox needs no question to the user. Not when the
        // user's own ask rule wants one, or their settings take commands out of the sandbox (those run outside it).
        if (toolName === 'Bash' && autoBash && !matchedAskRule) return { behavior: 'allow', updatedInput: input };
        return (await o.onPermission(toolName, input, signal)) === 'allow'
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Denied by user' };
      },
    };
    // canUseTool only runs when Claude would ask; tools it allows on its own (reads in its folders, edits in acceptEdits)
    // skip it. The same checks as a PreToolUse hook run on every tool call.
    if (o.preCheck) {
      const check = o.preCheck;
      options.hooks = { PreToolUse: [{ hooks: [async (input) => {
        const i = input as { tool_name?: string; tool_input?: unknown };
        const reason = i.tool_name ? check(i.tool_name, (i.tool_input ?? {}) as Record<string, unknown>) : null;
        return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } } : {};
      }] }] };
    }
    if (o.mcpServers) options.mcpServers = o.mcpServers;
    const allowed = [...(o.allowedTools ?? []), ...(o.mcpServers?.crew ? ['mcp__crew'] : [])];
    if (allowed.length) options.allowedTools = allowed;
    if (o.disallowedTools) options.disallowedTools = o.disallowedTools;
    if (o.sandbox) options.sandbox = o.sandbox;
    if (o.additionalDirectories) options.additionalDirectories = o.additionalDirectories;
    if (o.configDir || o.env) {
      options.env = { ...process.env, ...o.env, ...(o.configDir ? { CLAUDE_CONFIG_DIR: o.configDir } : {}) } as Record<string, string>;
    }
    this.q = (o.queryFn ?? query)({ prompt: this.input, options });
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.q) for (const e of normalize(msg)) this.o.onEvent(e);
      this.o.onEnd();
    } catch (err) {
      if (this.abort.signal.aborted) return this.o.onEnd();
      const text = (err as Error).message ?? String(err);
      this.o.onEvent({ kind: 'error', text });
      this.o.onEnd(text);
    }
  }

  send(text: string): void {
    this.input.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    } as SDKUserMessage);
  }

  async interrupt(): Promise<void> {
    await this.q.interrupt();
  }

  close(): void {
    this.input.end();
    this.abort.abort();
  }
}

/** Whether the user's or managed Claude settings take any command out of the sandbox (spec §28). */
function excludesCommands(configDir?: string | null): boolean {
  const files = [path.join(configDir ?? path.join(os.homedir(), '.claude'), 'settings.json'), '/Library/Application Support/ClaudeCode/managed-settings.json'];
  return files.some((f) => {
    try { return ((JSON.parse(fs.readFileSync(f, 'utf8')) as { sandbox?: { excludedCommands?: string[] } }).sandbox?.excludedCommands ?? []).length > 0; } catch { return false; }
  });
}

/** The claude binary that comes with Crewroom (the Agent SDK's, the one agents run on); `claude` on PATH as a fallback. */
export function claudeBinary(): string {
  try {
    const { createRequire } = require('node:module') as typeof import('node:module');
    const pkg = createRequire(__filename).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
    const bin = path.join(path.dirname(pkg), 'claude');
    if (fs.existsSync(bin)) return bin;
  } catch { /* not installed for this platform */ }
  return [path.join(os.homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'].find((p) => fs.existsSync(p)) ?? 'claude';
}
