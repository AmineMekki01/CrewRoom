// A stand-in for `opencode acp`: newline-delimited JSON-RPC on stdio, behaving per the prompt text.
import fs from 'node:fs';
const log = (x) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n');
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, u) => out({ method: 'session/update', params: { sessionId, update: u } });
let buf = ''; let nextId = 1000; const waiting = new Map(); let cancel = null;
const ask = (method, params) => new Promise((res) => { const id = ++nextId; waiting.set(id, res); out({ id, method, params }); });
process.stdin.on('data', async (d) => {
  buf += d; let n;
  while ((n = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, n); buf = buf.slice(n + 1); if (!line.trim()) continue;
    const m = JSON.parse(line); log({ method: m.method, params: m.params, result: m.result });
    if (m.id != null && !m.method) { waiting.get(m.id)?.(m.result); continue; }
    const { id, method, params } = m;
    if (method === 'initialize') log({ method: 'initialize', env: { XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, TMPDIR: process.env.TMPDIR, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } });
    if (method === 'initialize') out({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    else if (method === 'session/new') out({ id, result: { sessionId: 'ses_new' } });
    else if (method === 'session/load' && params.sessionId === 'ses_gone') out({ id, error: { code: -32002, message: 'Session not found' } });
    else if (method === 'session/load') { update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' } }); out({ id, result: {} }); }
    else if (method === 'session/set_config_option') out({ id, result: {} });
    else if (method === 'session/cancel') cancel?.();
    else if (method === 'session/prompt') {
      const s = params.sessionId; const text = params.prompt.map((b) => b.text).join('');
      if (text.includes('ASKDIE')) { ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 'p2', title: 'read', rawInput: {} }, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] }); setTimeout(() => process.exit(4), 100); continue; }
      if (text.includes('DIE')) process.exit(3);
      if (text.includes('DEAF')) continue; // never answers, ignores cancel
      if (text.includes('FAIL')) { out({ id, error: { code: -32000, message: 'Authentication required' } }); continue; }
      if (text.includes('SLOW')) { update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working…' } }); cancel = () => out({ id, result: { stopReason: 'cancelled' } }); continue; }
      if (text.includes('ASK')) {
        const r = await ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 'p1', title: 'read', rawInput: { filePath: '.env' } },
          options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow' }, { optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] });
        update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: r.outcome.optionId === 'once' ? 'allowed' : 'rejected' } });
        out({ id, result: { stopReason: 'end_turn' } }); continue;
      }
      update(s, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      update(s, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hello ' } });
      update(s, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'world.' } });
      // Like OpenCode: the call is announced before its input is known.
      update(s, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'shell', kind: 'execute', status: 'pending', rawInput: {} });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', rawInput: { command: 'ls' } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'child:t9', title: 'grep', kind: 'search', status: 'pending', _meta: { 'opencode/child-session': 'child' } });
      update(s, { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Done.' } });
      update(s, { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.002, currency: 'USD' } });
      out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
    } else if (id != null) out({ id, error: { code: -32601, message: 'no ' + method } });
  }
});
