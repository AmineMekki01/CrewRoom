import { expect, test, vi } from 'vitest';
import { CodexSession, codexNormalize, type CodexLike } from '../src/core/codexSession';
import type { SwarmEvent } from '../src/shared/types';

type Ev = Record<string, unknown>;
/** A fake Codex: each turn plays the events the test gives for that input; `hold` keeps a turn open until released. */
function fakeCodex(script: (input: string) => Ev[], opts: { hold?: boolean; throwOnRun?: Error } = {}) {
  const runs: string[] = [];
  const started: unknown[] = [];
  let release: (() => void) | null = null;
  const codex: CodexLike = {
    startThread: (o) => { started.push(o); return thread(); },
    resumeThread: (id, o) => { started.push({ resume: id, ...o }); return thread(); },
  };
  function thread() {
    return {
      runStreamed: async (input: string, t?: { signal?: AbortSignal }) => {
        if (opts.throwOnRun) throw opts.throwOnRun;
        runs.push(input);
        return {
          events: (async function* () {
            for (const e of script(input)) yield e as never;
            if (opts.hold) await new Promise<void>((r, no) => { release = r; t?.signal?.addEventListener('abort', () => no(new Error('aborted'))); });
            yield { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } } as never;
          })(),
        };
      },
    };
  }
  return { codex, runs, started, release: () => release?.() };
}

function session(c: ReturnType<typeof fakeCodex>) {
  const events: SwarmEvent[] = [];
  const onEnd = vi.fn();
  const s = new CodexSession({
    cwd: '/w', model: 'gpt-reserve', instructions: 'Be Lina.', sandboxMode: 'workspace-write', additionalDirectories: ['/scratch'],
    mcpServers: { crew: { url: 'http://127.0.0.1:1/mcp/x' } }, onEvent: (e) => events.push(e), onEnd, codexFactory: () => c.codex,
  });
  return { s, events, onEnd };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('messages run one turn at a time, in order', async () => {
  const c = fakeCodex((i) => [{ type: 'item.completed', item: { id: '1', type: 'agent_message', text: `re: ${i}` } }], { hold: true });
  const { s, events } = session(c);
  s.send('first');
  s.send('second');
  await tick();
  expect(c.runs).toEqual(['first']);
  c.release();
  await tick();
  expect(c.runs).toEqual(['first', 'second']);
  expect(c.started[0]).toMatchObject({ workingDirectory: '/w', model: 'gpt-reserve', sandboxMode: 'workspace-write', approvalPolicy: 'never', additionalDirectories: ['/scratch'] });
  expect(events.filter((e) => e.kind === 'assistant_text').map((e: any) => e.text)).toEqual(['re: first', 're: second']);
});

test("Codex agents can't write all of /tmp: only their folder and the folders Crewroom adds", () => {
  let config: any;
  const c = fakeCodex(() => []);
  new CodexSession({ cwd: '/w', instructions: '', sandboxMode: 'workspace-write', mcpServers: {}, onEvent: () => {}, onEnd: () => {},
    codexFactory: (o) => { config = o.config; return c.codex; } });
  expect(config.sandbox_workspace_write).toEqual({ exclude_slash_tmp: true, exclude_tmpdir_env_var: true });
});

test('stop aborts the running turn', async () => {
  const c = fakeCodex(() => [], { hold: true });
  const { s, events } = session(c);
  s.send('long task');
  await tick();
  await s.interrupt();
  await tick();
  expect(events.at(-1)).toMatchObject({ kind: 'turn_done', stopped: true, isError: false });
});

test('Codex events become Crewroom events', () => {
  const out = (e: Ev) => codexNormalize(e as never, 'gpt-reserve');
  expect(out({ type: 'thread.started', thread_id: 't1' })).toEqual([{ kind: 'session_started', nativeId: 't1', model: 'gpt-reserve' }]);
  expect(out({ type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 1, status: 'failed' } }))
    .toEqual([{ kind: 'tool_call', toolUseId: 'c', name: 'Bash', input: { command: 'npm test' } }, { kind: 'tool_result', toolUseId: 'c', isError: true, text: 'ok' }]);
  expect(out({ type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: 'App.js', kind: 'update' }], status: 'completed' } })[0])
    .toEqual({ kind: 'tool_call', toolUseId: 'f', name: 'Edit', input: { files: ['App.js'] } });
  expect(out({ type: 'item.completed', item: { id: 'm', type: 'mcp_tool_call', server: 'crew', tool: 'update_ticket', arguments: { id: 1 }, status: 'completed', result: { content: [{ type: 'text', text: 'Done.' }] } } }))
    .toEqual([{ kind: 'tool_call', toolUseId: 'm', name: 'mcp__crew__update_ticket', input: { id: 1 } }, { kind: 'tool_result', toolUseId: 'm', isError: false, text: 'Done.' }]);
  expect(out({ type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'hmm' } })).toEqual([]);
  expect(out({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 1 } })).toEqual([{ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 5, outputTokens: 1 }]);
  expect(out({ type: 'turn.failed', error: { message: 'You have hit your usage limit' } })).toEqual([{ kind: 'turn_done', isError: true, costUsd: 0, inputTokens: 0, outputTokens: 0, errorText: 'You have hit your usage limit' }]);
});

test('a failed start becomes a clear error', async () => {
  const c = fakeCodex(() => [], { throwOnRun: new Error('spawn codex ENOENT') });
  const { s, events } = session(c);
  s.send('hi');
  await tick();
  expect(events.at(-1)).toMatchObject({ kind: 'turn_done', isError: true, errorText: "Codex isn't available: spawn codex ENOENT. Install it or log in (Settings → Accounts)." });
});

test('a resumed session continues its thread, and close drops queued messages', async () => {
  const c = fakeCodex(() => [], { hold: true });
  const events: SwarmEvent[] = [];
  const onEnd = vi.fn();
  const s = new CodexSession({ cwd: '/w', resumeId: 't9', instructions: '', sandboxMode: 'read-only', mcpServers: {}, onEvent: (e) => events.push(e), onEnd, codexFactory: () => c.codex });
  s.send('a');
  s.send('b');
  await tick();
  s.close();
  await tick();
  expect(c.started[0]).toMatchObject({ resume: 't9', sandboxMode: 'read-only' });
  expect(c.runs).toEqual(['a']);
  expect(onEnd).toHaveBeenCalled();
});
