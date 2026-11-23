import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpencodeSession } from '../src/core/opencodeSession';
import type { SwarmEvent } from '../src/shared/types';

const FAKE = [process.execPath, path.join(__dirname, 'fixtures', 'fake-acp.mjs')];

function open(o: Partial<ConstructorParameters<typeof OpencodeSession>[0]> = {}) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-')), 'log.jsonl');
  const events: SwarmEvent[] = [];
  let ended: string | undefined | null = null;
  const s = new OpencodeSession({
    cwd: os.tmpdir(), instructions: 'You are Ola, a dev.', writable: [], mcpServers: [{ type: 'http', name: 'crew', url: 'http://127.0.0.1:1/mcp/x', headers: [] }],
    command: FAKE, sandbox: false, env: { FAKE_LOG: log }, onEvent: (e) => events.push(e), onEnd: (err) => { ended = err; }, ...o,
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
