import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpencodeSession } from '../src/core/agents/opencodeSession';
import type { SwarmEvent } from '../src/shared/types';

const FAKE = [process.execPath, path.join(__dirname, 'fixtures', 'fake-acp.mjs')];

function open(o: Partial<ConstructorParameters<typeof OpencodeSession>[0]> = {}) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-')), 'log.jsonl');
  const events: SwarmEvent[] = [];
  let ended: string | undefined | null = null;
  const s = new OpencodeSession({
    cwd: os.tmpdir(), instructions: 'You are Ola, a dev.', writable: [], mcpServers: [{ type: 'http', name: 'crew', url: 'http://127.0.0.1:1/mcp/x', headers: [] }],
    command: FAKE, sandbox: false, home: fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-')), env: { FAKE_LOG: log, SSH_AUTH_SOCK: '/tmp/agent.sock' },
    onEvent: (e) => events.push(e), onEnd: (err) => { ended = err; }, ...o,
  });
  const sent = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const done = (n = 1) => vi.waitFor(() => expect(events.filter((e) => e.kind === 'turn_done')).toHaveLength(n), { timeout: 5000 });
  return { s, events, sent, done, ended: () => ended };
}

test('a turn: instructions on the first message, the model set, text gathered, tools and usage reported', async () => {
  const t = open({ model: 'opencode/deepseek-v4.1-flash-free' });
  t.s.send('Add search.');
  await t.done();
  t.s.send('Thanks.');
  await t.done(2);
  expect(t.events.slice(0, 6)).toEqual([
    { kind: 'session_started', nativeId: 'ses_new', model: 'opencode/deepseek-v4.1-flash-free' },
    { kind: 'assistant_text', text: 'Hello world.' },
    { kind: 'tool_call', toolUseId: 't1', name: 'shell', input: { command: 'ls' } },
    { kind: 'tool_result', toolUseId: 't1', isError: false, text: 'a.txt' },
    { kind: 'assistant_text', text: 'Done.' },
    { kind: 'turn_done', isError: false, costUsd: 0.002, inputTokens: 10, outputTokens: 5, stopped: false },
  ]);
  const log = t.sent();
  expect(log.find((m) => m.method === 'session/new').params).toMatchObject({ cwd: os.tmpdir(), mcpServers: [{ type: 'http', name: 'crew' }] });
  expect(log.find((m) => m.method === 'session/set_config_option').params).toEqual({ sessionId: 'ses_new', configId: 'model', value: 'opencode/deepseek-v4.1-flash-free' });
  const prompts = log.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text);
  expect(prompts[0]).toMatch(/^<crewroom-instructions>\nYou are Ola, a dev\.\n<\/crewroom-instructions>\n\nAdd search\.$/);
  expect(prompts[1]).toBe('Thanks.');
  t.s.close();
});

test('resuming loads the session without replaying its history into Crewroom', async () => {
  const t = open({ resumeId: 'ses_old' });
  t.s.send('Go on.');
  await t.done();
  expect(t.events.some((e) => e.kind === 'assistant_text' && e.text.includes('OLD HISTORY'))).toBe(false);
  expect(t.sent().find((m) => m.method === 'session/load').params).toMatchObject({ sessionId: 'ses_old', cwd: os.tmpdir() });
  t.s.close();
});

test('permission requests go to the user', async () => {
  const onPermission = vi.fn(async () => 'deny' as const);
  const t = open({ onPermission });
  t.s.send('ASK');
  await t.done();
  expect(onPermission).toHaveBeenCalledWith('read', { filePath: '.env' }, expect.anything());
  expect(t.events).toContainEqual({ kind: 'assistant_text', text: 'rejected' });
  t.s.close();
});

test('a running turn can be stopped', async () => {
  const t = open();
  t.s.send('SLOW');
  await vi.waitFor(() => expect(t.sent().some((m) => m.method === 'session/prompt')).toBe(true));
  await t.s.interrupt();
  await t.done();
  expect(t.events.at(-1)).toMatchObject({ kind: 'turn_done', stopped: true, isError: false });
  t.s.close();
});

test('not signed in, or the process dying, ends the turn with a clear error', async () => {
  const a = open();
  a.s.send('FAIL');
  await a.done();
  expect(a.events.at(-1)).toMatchObject({ kind: 'turn_done', isError: true, errorText: expect.stringContaining('opencode auth login') });
  a.s.close();
  const b = open();
  b.s.send('DIE');
  await b.done();
  expect(b.events.at(-1)).toMatchObject({ kind: 'turn_done', isError: true, errorText: expect.stringContaining('OpenCode stopped') });
  await vi.waitFor(() => expect(b.ended()).toMatch(/OpenCode stopped/));
});

test("the agent's OpenCode runs in its own home, with its own temp folder and no ssh agent", async () => {
  const t = open();
  t.s.send('Hi.');
  await t.done();
  const env = t.sent().find((m) => m.method === 'initialize' && m.env).env;
  const home = (t.s as any).o.home;
  expect(env).toMatchObject({ XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'), XDG_CONFIG_HOME: path.join(home, 'config') });
  expect(env.TMPDIR.startsWith(path.join(home, 'tmp'))).toBe(true);
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  t.s.close();
});

test('cost is what OpenCode reports for the session so far', async () => {
  const t = open();
  t.s.send('One.');
  await t.done();
  t.s.send('Two.');
  await t.done(2);
  expect(t.events.filter((e) => e.kind === 'turn_done').map((e: any) => e.costUsd)).toEqual([0.002, 0.002]);
  t.s.close();
});

test('without the egress proxy a sandboxed session refuses to start, with a clear reason', async () => {
  const t = open({ sandbox: true, proxyUrl: undefined });
  t.s.send('Hi.');
  await t.done();
  expect(t.events.at(-1)).toMatchObject({ kind: 'turn_done', isError: true, errorText: expect.stringContaining("network proxy isn't running") });
});

test("a session OpenCode lost starts fresh, and says so", async () => {
  const t = open({ resumeId: 'ses_gone' });
  t.s.send('Go on.');
  await t.done();
  expect(t.sent().some((m) => m.method === 'session/new')).toBe(true);
  expect(t.events).toContainEqual(expect.objectContaining({ kind: 'note', text: expect.stringContaining("couldn't reopen") }));
  t.s.close();
});

test('a turn that ignores Stop is ended, and a crash withdraws pending questions', async () => {
  const a = open({ cancelGraceMs: 200 });
  a.s.send('DEAF');
  await vi.waitFor(() => expect(a.sent().some((m) => m.method === 'session/prompt')).toBe(true));
  await a.s.interrupt();
  await a.done();
  expect(a.events.at(-1)).toMatchObject({ kind: 'turn_done', stopped: true });
  let signal!: AbortSignal;
  const b = open({ onPermission: (_n, _i, s) => { signal = s; return new Promise(() => {}); } });
  b.s.send('ASKDIE');
  await vi.waitFor(() => expect(signal).toBeDefined());
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});
