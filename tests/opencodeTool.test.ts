import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crew } from './harness';
import { loadCharacters, saveCharacter } from '../src/core/crew/characters';
import { opencodeModels } from '../src/core/agents/models';

test('a dev on OpenCode works in its own worktree, sandboxed, with the crew tools and the egress proxy', async () => {
  const c = await crew({ opencodeCharacter: true });
  const [t] = c.team.proposePlan(c.projectId, 0, [c.draft('a', 'Ola')]);
  await c.team.approvePlan(c.projectId);
  await c.team.tick(c.projectId);
  const wt = c.store.getTicket(t.id)!.worktree!;
  const o = c.opencodeOpened.at(-1)!.opts;
  expect(o.cwd).toBe(wt);
  expect(o.model).toBe('opencode/deepseek-v4.1-flash-free');
  expect(o.writable).toEqual(expect.arrayContaining([wt]));
  expect(o.mcpServers).toContainEqual(expect.objectContaining({ type: 'http', name: 'crew', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//) }));
  expect(o.proxyUrl).toBe('http://127.0.0.1:9');
  expect(o.home).toBe(path.join(c.home, 'opencode')); // agents' own OpenCode home, never the user's
  expect(o.instructions).toContain('Ola is quick.');
  expect(o.env).toMatchObject({ CREWROOM_AGENT_BRANCH: expect.stringMatching(/^swarm\//) });
  expect(c.store.listSessions(c.projectId).find((s) => s.ticketId === t.id)!.provider).toBe('opencode');
});

test('a lead on OpenCode reads the project but writes nothing in it', async () => {
  const c = await crew({ opencodeCharacter: true });
  c.team.startPlan(c.projectId, 'Ola', 'Add search');
  const o = c.opencodeOpened.at(-1)!.opts;
  expect(o.cwd).toBe(c.proj);
  expect(o.writable).not.toContain(c.proj);
  expect(o.writable.some((w) => w.startsWith(c.proj))).toBe(false);
});

test('characters can be saved and loaded on OpenCode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chars-'));
  saveCharacter(dir, { name: 'Ola', tool: 'opencode', model: 'opencode/gpt-6.2-sol', roles: ['dev'], personality: 'Quick.' } as any);
  const [ola] = loadCharacters(dir).characters;
  expect(ola).toMatchObject({ name: 'Ola', tool: 'opencode', model: 'opencode/gpt-6.2-sol', unsupported: false });
});

test("OpenCode's models come from its own list, with its default first", async () => {
  const list = await opencodeModels(async () => 'opencode/deepseek-v4.1-flash-free\nopencode/gemini-4-neon\n\n');
  expect(list).toEqual([
    { value: '', name: "OpenCode's default", description: 'What OpenCode picks', more: false },
    { value: 'opencode/deepseek-v4.1-flash-free', name: 'deepseek-v4.1-flash-free', description: 'opencode', more: false },
    { value: 'opencode/gemini-4-neon', name: 'gemini-4-neon', description: 'opencode', more: false },
  ]);
});

test("a failed model list isn't kept", async () => {
  await expect(opencodeModels(async () => '')).rejects.toThrow();
});

test('take over refuses a branch that changes OpenCode project config (it would run unsandboxed)', async () => {
  const { opencodeConfigChanges } = await import('../src/core/agents/opencodeSession');
  const { git } = await import('./harness');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-take-'));
  git(d, ['init', '-q', '-b', 'main']); git(d, ['config', 'user.email', 't@t']); git(d, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(d, 'a.js'), 'a'); git(d, ['add', '-A']); git(d, ['commit', '-qm', 'a']);
  git(d, ['checkout', '-qb', 'swarm/1-x']);
  expect(await opencodeConfigChanges(d, 'main')).toEqual([]);
  fs.mkdirSync(path.join(d, '.opencode', 'plugin'), { recursive: true });
  fs.writeFileSync(path.join(d, '.opencode', 'plugin', 'x.js'), 'x');
  fs.writeFileSync(path.join(d, 'opencode.json'), '{}');
  git(d, ['add', '-A']); git(d, ['commit', '-qm', 'cfg']);
  expect(await opencodeConfigChanges(d, 'main')).toEqual(['.opencode/plugin/x.js', 'opencode.json']);
});
