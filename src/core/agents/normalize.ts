import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SwarmEvent } from '../../shared/types';

type Block = { type: string; [k: string]: any };

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[]).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
}

/** Map one SDK message to zero or more app events. Pure code, no tokens. */
export function normalize(msg: SDKMessage): SwarmEvent[] {
  const x = msg as any;
  switch (x.type) {
    case 'system':
      return x.subtype === 'init' ? [{ kind: 'session_started', nativeId: x.session_id, model: x.model }] : [];
    case 'assistant': {
      if (x.error) {
        const said = ((x.message?.content ?? []) as Block[]).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        return [{ kind: 'error', text: said ? `${said} (${x.error})` : String(x.error) }];
      }
      const out: SwarmEvent[] = [];
      for (const b of (x.message?.content ?? []) as Block[]) {
        if (b.type === 'text' && b.text) out.push({ kind: 'assistant_text', text: b.text });
        else if (b.type === 'tool_use') out.push({ kind: 'tool_call', toolUseId: b.id, name: b.name, input: b.input });
      }
      return out;
    }
    case 'user': {
      const content = x.message?.content;
      if (!Array.isArray(content)) return [];
      return (content as Block[])
        .filter((b) => b.type === 'tool_result')
        .map((b) => ({ kind: 'tool_result', toolUseId: b.tool_use_id, isError: !!b.is_error, text: resultText(b.content) }));
    }
    case 'result': {
      const e: SwarmEvent = {
        kind: 'turn_done',
        isError: !!x.is_error,
        costUsd: x.total_cost_usd ?? 0,
        inputTokens: x.usage?.input_tokens ?? 0,
        outputTokens: x.usage?.output_tokens ?? 0,
      };
      if (e.isError || x.subtype !== 'success') e.errorText = x.result || (x.errors ?? []).join('\n') || x.subtype;
      return [e];
    }
    case 'rate_limit_event': {
      const i = x.rate_limit_info ?? {};
      return [{ kind: 'rate_limit', status: i.status, limitType: i.rateLimitType, utilization: i.utilization, resetsAt: i.resetsAt }];
    }
    default:
      return [];
  }
}
