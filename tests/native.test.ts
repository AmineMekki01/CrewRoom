import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNative, isMobileProject } from '../src/core/workspace/native';

const SIMS = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
  { name: 'iPad Air', udid: 'PAD', isAvailable: true },
  { name: 'iPhone 17 Pro', udid: 'C2E0', isAvailable: true },
] } });

/** A fake machine: `has` lists what's installed. */
const machine = (has: string[]) => ({
  exists: (p: string) => (p === '/Applications/Xcode.app' && has.includes('xcode')) || (p.endsWith('/.maestro/bin/maestro') && has.includes('maestro-home')),
  run: async (cmd: string, args: string[]) => {
    if (cmd === 'xcode-select') return has.includes('xcode-select') ? '/Applications/Xcode.app/Contents/Developer' : '/Library/Developer/CommandLineTools';
    if (cmd === 'xcrun' && has.includes('xcode')) return has.includes('sims') ? SIMS : JSON.stringify({ devices: {} });
    if (cmd === 'which' && args[0] === 'maestro' && has.includes('maestro')) return '/opt/homebrew/bin/maestro';
    if (cmd === 'which' && args[0] === 'adb' && has.includes('adb')) return '/opt/homebrew/bin/adb';
    if (cmd === 'adb' && has.includes('phone')) return 'List of devices attached\nR58M123\tdevice\n';
    if (cmd === 'adb') return 'List of devices attached\n';
    throw new Error(`not found: ${cmd}`);
  },
});

test('a project is a phone app when it uses React Native or Expo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-'));
  expect(isMobileProject(dir)).toBe(false);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { react: '18', vite: '5' } }));
  expect(isMobileProject(dir)).toBe(false);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '^51.0.0' } }));
  expect(isMobileProject(dir)).toBe(true);
});

test('iPhone testing is ready with Xcode (even when the command line points elsewhere), an iPhone simulator and Maestro', async () => {
  const r = await checkNative(machine(['xcode', 'sims', 'maestro']));
  expect(r.ios).toMatchObject({ ready: true, developerDir: '/Applications/Xcode.app/Contents/Developer', simulator: { name: 'iPhone 17 Pro', udid: 'C2E0' }, missing: [] });
  expect(r.maestro).toBe('/opt/homebrew/bin/maestro');
});

test('what is missing comes with how to get it', async () => {
  const none = await checkNative(machine([]));
  expect(none.ios.ready).toBe(false);
  expect(none.ios.missing.map((m) => m.what)).toEqual(['Xcode', 'Maestro']);
  expect(none.ios.missing[1].command).toBe('brew tap mobile-dev-inc/tap && brew install maestro');
  const noSim = await checkNative(machine(['xcode', 'maestro']));
  expect(noSim.ios.missing.map((m) => m.what)).toEqual(['An iPhone simulator']);
  expect(none.android.missing.map((m) => m.what)).toEqual(['Android tools (adb)', 'An Android phone or emulator', 'Maestro']);
});

test('Android is ready with a phone plugged in (or an emulator running) and Maestro', async () => {
  const r = await checkNative(machine(['adb', 'phone', 'maestro-home']));
  expect(r.android).toMatchObject({ ready: true, device: 'R58M123', missing: [] });
  expect(r.maestro).toMatch(/\.maestro\/bin\/maestro$/);
});

test("a project's testing choice is saved; native testing is only for phone apps", async () => {
  const { crew } = await import('./harness');
  const c = await crew();
  expect(c.store.getProject(c.projectId)!.repos[0].testing).toBe('web');
  expect(() => c.team.setTesting(c.projectId, 'ios')).toThrow(/only for phone apps/);
  fs.writeFileSync(path.join(c.proj, 'package.json'), JSON.stringify({ dependencies: { expo: '^51.0.0' } }));
  expect(c.team.setTesting(c.projectId, 'ios').repos[0].testing).toBe('ios');
  expect(c.team.setTesting(c.projectId, 'web').repos[0].testing).toBe('web');
  expect(() => c.team.setTesting(c.projectId, 'android')).toThrow(/Android .*not yet/);
});

test('the lead marks tickets that need a phone check only when the project tests natively', async () => {
  const { buildSystemPrompt } = await import('../src/core/crew/prompts');
  const repo = { id: 1, projectId: 1, name: 'p', path: '/p', kind: 'app' as const, defaultBranch: 'main', githubRepo: null, host: null, startCommand: null, testing: 'web' as 'web' | 'ios', position: 0, copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false, runsWith: [], appEnv: [] };
  const project = { id: 1, path: '/p', name: 'p', createdAt: 0, maxConcurrent: 3, safety: 'balanced' as const, repos: [repo] };
  const ch = { name: 'Lea', roles: ['lead'], tool: 'claude-code', personality: 'Lea.' } as any;
  expect(buildSystemPrompt({ character: ch, role: 'lead', project, devs: ['Amine'], roster: [] })).not.toMatch(/needsNative/);
  const ios = buildSystemPrompt({ character: ch, role: 'lead', project: { ...project, repos: [{ ...repo, testing: 'ios' }] }, devs: ['Amine'], roster: [] });
  expect(ios).toMatch(/needsNative/);
  expect(ios).toMatch(/iPhone Simulator/);
  expect(ios).toMatch(/keyboard/);
});

test("a ticket keeps the lead's phone-check mark, and the user can switch it off before approving", async () => {
  const { crew } = await import('./harness');
  const c = await crew();
  const [t] = c.team.proposePlan(c.projectId, 0, [{ ...c.draft('a'), needsNative: true }]);
  expect(c.store.getTicket(t.id)!.needsNative).toBe(true);
  expect(c.team.editTicket(t.id, { needsNative: false }).needsNative).toBe(false);
});

test('QA gets the phone guide only on a ticket with a phone check', async () => {
  const { buildSystemPrompt } = await import('../src/core/crew/prompts');
  const project = { id: 1, path: '/p', name: 'p', createdAt: 0, maxConcurrent: 3, safety: 'balanced' as const, repos: [{ id: 1, projectId: 1, name: 'p', path: '/p', kind: 'app' as const, defaultBranch: 'main', githubRepo: null, host: null, startCommand: 'x', testing: 'ios' as const, position: 0, copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false, runsWith: [], appEnv: [] }] };
  const ch = { name: 'Kai', roles: ['qa'], tool: 'codex', personality: 'Kai.' } as any;
  const ticket = { id: 9, title: 't', spec: 's', acceptance: ['a'], branch: 'b', port: 4100, parts: [] } as any;
  expect(buildSystemPrompt({ character: ch, role: 'qa', project, ticket, devs: [], roster: [] })).not.toMatch(/start_native/);
  const p = buildSystemPrompt({ character: ch, role: 'qa', project, ticket, devs: [], roster: [], phone: 'ios' });
  expect(p).toMatch(/## Phone check/);
  expect(p).toMatch(/start_native/);
  expect(p).toMatch(/\.\*/); // text is matched in full: the .* tip
  expect(p).toMatch(/On iPhone:/);
  expect(p).toMatch(/phone_appearance/);
  expect(p).toMatch(/runs hidden.*never ask the user to touch it/s);
});
