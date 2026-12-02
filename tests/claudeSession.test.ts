import { vi } from 'vitest';
import { ClaudeSession, type ClaudeSessionOpts } from '../src/core/agents/claudeSession';
import type { SwarmEvent } from '../src/shared/types';

type Script = (prompt: AsyncIterable<any>, params: any) => AsyncGenerator<any>;

function fakeQuery(script: Script) {
  const calls: any[] = [];
  const interrupt = vi.fn(async () => undefined);
  const fn = ((params: any) => {
    calls.push(params);
    return Object.assign(script(params.prompt, params), { interrupt });
  }) as any;
  return { fn, calls, interrupt };
}

// Echoes each user message: init once, then assistant text + result per message.
const echo: Script = async function* (prompt) {
  let first = true;
  for await (const u of prompt) {
    if (first) yield { type: 'system', subtype: 'init', session_id: 'native-1', model: 'sonnet' };
    first = false;
    yield { type: 'assistant', message: { content: [{ type: 'text', text: `echo:${u.message.content}` }] } };
    yield { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } };
  }
};

function make(over: Partial<ClaudeSessionOpts> = {}, script: Script = echo) {
  const q = fakeQuery(script);
  const events: SwarmEvent[] = [];
  let endResolve!: (e?: string) => void;
  const ended = new Promise<string | undefined>((r) => (endResolve = r));
  const s = new ClaudeSession({
    cwd: '/proj',
    model: 'sonnet',
    systemPromptAppend: 'Be Amine.',
    onEvent: (e) => events.push(e),
    onPermission: async () => 'allow',
    onEnd: (e) => endResolve(e),
    queryFn: q.fn,
    ...over,
  });
  return { s, q, events, ended };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

test('passes cwd, model, resume, preset prompt with personality, acceptEdits', () => {
  const { q } = make({ resumeId: 'old-1' });
  const o = q.calls[0].options;
  expect(o.cwd).toBe('/proj');
  expect(o.model).toBe('sonnet');
  expect(o.resume).toBe('old-1');
  expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'Be Amine.' });
  expect(o.permissionMode).toBe('acceptEdits');
  expect(o.settingSources).toEqual(['user', 'project']);
});

test('sets CLAUDE_CONFIG_DIR only when configDir given', () => {
  expect(make().q.calls[0].options.env).toBeUndefined();
  expect(make({ configDir: '/acc/claude-2' }).q.calls[0].options.env.CLAUDE_CONFIG_DIR).toBe('/acc/claude-2');
});

test('send() delivers user messages in order, stamped human', async () => {
  const seen: any[] = [];
  const { s } = make({}, async function* (prompt) { for await (const u of prompt) seen.push(u); });
  s.send('one');
  s.send('two');
  await tick();
  expect(seen.map((u) => u.message.content)).toEqual(['one', 'two']);
  expect(seen[0]).toMatchObject({ type: 'user', parent_tool_use_id: null, origin: { kind: 'human' }, message: { role: 'user' } });
});

test('normalized events reach onEvent', async () => {
  const { s, events, ended } = make();
  s.send('hi');
  await tick();
  s.close();
  await ended;
  expect(events.map((e) => e.kind)).toEqual(['session_started', 'assistant_text', 'turn_done']);
});

test('canUseTool routes to onPermission', async () => {
  const allow = make({ onPermission: async () => 'allow' }).q.calls[0].options.canUseTool;
  expect(await allow('Bash', { command: 'ls' }, { signal: new AbortController().signal })).toEqual({
    behavior: 'allow', updatedInput: { command: 'ls' },
  });
  const deny = make({ onPermission: async () => 'deny' }).q.calls[0].options.canUseTool;
  expect((await deny('Bash', {}, { signal: new AbortController().signal })).behavior).toBe('deny');
});

test('queryFn throwing yields error event and onEnd(message)', async () => {
  const { events, ended } = make({}, async function* () { throw new Error('Not logged in'); });
  expect(await ended).toBe('Not logged in');
  expect(events).toEqual([{ kind: 'error', text: 'Not logged in' }]);
});

test('interrupt() calls query.interrupt', async () => {
  const { s, q } = make();
  await s.interrupt();
  expect(q.interrupt).toHaveBeenCalled();
});

test('close() aborts without recording an error', async () => {
  const { s, events, ended, q } = make({}, async function* (_p, params) {
    await new Promise((_, rej) => params.options.abortController.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  });
  s.close();
  expect(await ended).toBeUndefined();
  expect(events).toEqual([]);
  expect(q.calls[0].options.abortController.signal.aborted).toBe(true);
});

test('options carry role setup', () => {
  const crew = { type: 'sdk', name: 'crew', instance: {} } as any;
  const { q } = make({
    cwd: '/w/1', env: { PORT: '4100' }, mcpServers: { crew }, sandbox: { enabled: true },
    disallowedTools: ['Write'], permissionMode: 'default', additionalDirectories: ['/h/tmp/1/1'],
  });
  expect(q.calls[0].options.additionalDirectories).toEqual(['/h/tmp/1/1']);
  const o = q.calls[0].options;
  expect(o.cwd).toBe('/w/1');
  expect(o.sandbox.enabled).toBe(true);
  expect(o.mcpServers.crew).toBe(crew);
  expect(o.env.PORT).toBe('4100');
  expect(o.env.PATH).toBe(process.env.PATH);
  expect(o.allowedTools).toContain('mcp__crew');
  expect(o.disallowedTools).toEqual(['Write']);
  expect(o.permissionMode).toBe('default');
});

test('preCheck denies without asking', async () => {
  const onPermission = vi.fn(async () => 'allow' as const);
  const { q } = make({ onPermission, preCheck: (t, i) => (t === 'Bash' && String(i.command).includes('push') ? 'no pushing' : null) });
  const can = q.calls[0].options.canUseTool;
  const signal = new AbortController().signal;
  expect(await can('Bash', { command: 'git push' }, { signal })).toEqual({ behavior: 'deny', message: 'no pushing' });
  expect(onPermission).not.toHaveBeenCalled();
  expect(await can('Bash', { command: 'ls' }, { signal })).toMatchObject({ behavior: 'allow' });
});

test('agent commits and PRs carry no tool attribution', () => {
  expect(make().q.calls[0].options.settings).toEqual({ attribution: { commit: '', pr: '' } });
});

test("shell commands in a sandbox with no escape are allowed without asking; Crewroom's checks still run first", async () => {
  const onPermission = vi.fn(async () => 'deny' as const);
  const strict = { enabled: true, allowUnsandboxedCommands: false } as any;
  const signal = new AbortController().signal;
  const can = make({ onPermission, sandbox: strict, preCheck: (t, i) => (String(i.command).includes('push') ? 'no pushing' : null) }).q.calls[0].options.canUseTool;
  expect(await can('Bash', { command: "cat > a.js <<'EOF'\nx\nEOF" }, { signal })).toMatchObject({ behavior: 'allow' });
  expect(await can('Bash', { command: 'git push' }, { signal })).toEqual({ behavior: 'deny', message: 'no pushing' });
  expect(onPermission).not.toHaveBeenCalled();
  // Anything else, or a sandbox that could be escaped, still asks the user.
  expect((await can('SandboxNetworkAccess', { host: 'example.com' }, { signal })).behavior).toBe('deny');
  const loose = make({ onPermission, sandbox: { enabled: true } as any }).q.calls[0].options.canUseTool;
  expect((await loose('Bash', { command: 'ls' }, { signal })).behavior).toBe('deny');
  expect(onPermission).toHaveBeenCalledTimes(2);
});

test("shell commands still ask when the user's own rules want a prompt, or their settings take commands out of the sandbox", async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const signal = new AbortController().signal;
  const strict = { enabled: true, allowUnsandboxedCommands: false } as any;
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const excluding = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  fs.writeFileSync(path.join(excluding, 'settings.json'), JSON.stringify({ sandbox: { excludedCommands: ['docker:*'] } }));
  const onPermission = vi.fn(async () => 'deny' as const);
  const can = make({ onPermission, sandbox: strict, configDir: plain }).q.calls[0].options.canUseTool;
  expect((await can('Bash', { command: 'ls' }, { signal, matchedAskRule: { source: 'userSettings', toolName: 'Bash' } })).behavior).toBe('deny');
  expect((await can('Bash', { command: 'ls' }, { signal })).behavior).toBe('allow');
  const ex = make({ onPermission, sandbox: strict, configDir: excluding }).q.calls[0].options.canUseTool;
  expect((await ex('Bash', { command: 'docker ps' }, { signal })).behavior).toBe('deny');
  expect(onPermission).toHaveBeenCalledTimes(2);
});

test("Crewroom's checks also run as a hook on every tool call, even ones Claude allows without asking (edits in acceptEdits)", async () => {
  const { q } = make({ onPermission: vi.fn(async () => 'allow' as const), preCheck: (t, i) => (t === 'Edit' && String(i.file_path).startsWith('/proof/') ? 'read-only' : null) });
  const hook = q.calls[0].options.hooks.PreToolUse[0].hooks[0];
  const signal = new AbortController().signal;
  expect(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/proof/r1-qa/x.png' } }, 't1', { signal }))
    .toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'read-only' } });
  expect(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: '/wt/a.js' } }, 't2', { signal })).toEqual({});
});
