import { query, type SDKUserMessage, type Options } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './asyncQueue';
import { normalize } from './normalize';
import type { SwarmEvent } from '../shared/types';

export type QueryFn = typeof query;
export type PermissionAsk = (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<'allow' | 'deny'>;

export interface ClaudeSessionOpts {
  cwd: string;
  model?: string;
  personality: string;
  resumeId?: string;
  configDir?: string;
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
    const options: Options = {
      cwd: o.cwd,
      model: o.model,
      resume: o.resumeId,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: o.personality },
      permissionMode: 'acceptEdits',
      settingSources: ['user', 'project'],
      abortController: this.abort,
      canUseTool: async (toolName, input, { signal }) =>
        (await o.onPermission(toolName, input, signal)) === 'allow'
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Denied by user' },
    };
    if (o.configDir) options.env = { ...process.env, CLAUDE_CONFIG_DIR: o.configDir } as Record<string, string>;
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
