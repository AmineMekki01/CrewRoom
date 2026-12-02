import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { normalize } from '../src/core/agents/normalize';
import { preview } from '../src/shared/preview';

const m = (x: unknown) => x as SDKMessage;

test('system init → session_started', () => {
  expect(normalize(m({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet' }))).toEqual([
    { kind: 'session_started', nativeId: 's1', model: 'claude-sonnet' },
  ]);
});

test('assistant with text + tool_use yields two events in order', () => {
  const out = normalize(m({
    type: 'assistant',
    message: { content: [
      { type: 'text', text: 'Looking' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ] },
  }));
  expect(out).toEqual([
    { kind: 'assistant_text', text: 'Looking' },
    { kind: 'tool_call', toolUseId: 't1', name: 'Bash', input: { command: 'ls' } },
  ]);
});

test('assistant error → error event', () => {
  expect(normalize(m({ type: 'assistant', error: 'authentication_failed', message: { content: [] } }))).toEqual([
    { kind: 'error', text: 'authentication_failed' },
  ]);
});

test('tool_result with string and block content', () => {
  const out = normalize(m({
    type: 'user',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
      { type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] },
    ] },
  }));
  expect(out).toEqual([
    { kind: 'tool_result', toolUseId: 't1', isError: false, text: 'ok' },
    { kind: 'tool_result', toolUseId: 't2', isError: true, text: 'a\n[image]\nb' },
  ]);
});

test('plain user text is not emitted', () => {
  expect(normalize(m({ type: 'user', message: { role: 'user', content: 'hello' } }))).toEqual([]);
});

test('tool_result keeps full 5MB text', () => {
  const big = 'x'.repeat(5_000_000);
  const [e] = normalize(m({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: big }] } }));
  expect((e as { text: string }).text.length).toBe(big.length);
});

test('result success → turn_done', () => {
  expect(normalize(m({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.04, usage: { input_tokens: 10, output_tokens: 5 } }))).toEqual([
    { kind: 'turn_done', isError: false, costUsd: 0.04, inputTokens: 10, outputTokens: 5 },
  ]);
});

test('result error → turn_done with errorText', () => {
  const [e] = normalize(m({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, errors: ['boom', 'bang'] }));
  expect(e).toMatchObject({ kind: 'turn_done', isError: true, errorText: 'boom\nbang' });
});

test('rate_limit_event → rate_limit', () => {
  expect(normalize(m({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.8, resetsAt: 123 } }))).toEqual([
    { kind: 'rate_limit', status: 'allowed_warning', limitType: 'five_hour', utilization: 0.8, resetsAt: 123 },
  ]);
});

test('unknown message type yields []', () => {
  expect(normalize(m({ type: 'something_new' }))).toEqual([]);
});

test('preview truncates long text', () => {
  const p = preview('x'.repeat(5000));
  expect(p.text.length).toBe(2000);
  expect(p.truncated).toBe(true);
  expect(preview('short')).toEqual({ text: 'short', truncated: false });
});

test('result marked success but is_error carries the result text', () => {
  const [e] = normalize(m({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }));
  expect(e).toMatchObject({ kind: 'turn_done', isError: true, errorText: 'Not logged in · Please run /login' });
});

test('assistant error keeps its readable message', () => {
  expect(normalize(m({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] } }))).toEqual([
    { kind: 'error', text: 'Invalid API key · Please run /login (authentication_failed)' },
  ]);
});
