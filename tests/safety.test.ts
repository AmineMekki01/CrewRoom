import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { crew, git } from './harness';

const proofOf = (c: any, ticketId: number) => path.join(c.home, 'evidence', String(c.projectId), String(ticketId));

describe('step 1: no prompts for what is safe', () => {
  test("a dev reads its own ticket's screenshots without asking", async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    expect(amine.opts.additionalDirectories).toEqual(expect.arrayContaining([proofOf(c, a.id)]));
    expect(fs.existsSync(proofOf(c, a.id))).toBe(true);
    // Read-only: proof can't be edited or replaced (QA's screenshots are evidence).
    const shot = path.join(proofOf(c, a.id), 'r1-qa', 'x.png');
    expect(amine.opts.preCheck!('Write', { file_path: shot })).toMatch(/read-only/);
    expect(amine.opts.preCheck!('Edit', { file_path: shot })).toMatch(/read-only/);
    expect(amine.opts.preCheck!('Read', { file_path: shot })).toBeNull();
  });
});

describe('step 1: read-only work runs without asking', () => {
  test("the lead's and the designer's shell commands run in a read-only sandbox: no prompt, no writes, no network", async () => {
    const c = await crew({ designer: true });
    c.team.startPlan(c.projectId, 'Lea', 'Archive view');
    const lead = c.opened.at(-1)!.opts;
    expect(lead.sandbox).toMatchObject({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } });
    // Claude Code makes the working folder writable on its own: the user's checkout is denied explicitly.
    expect(lead.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([c.proj]));
    expect(lead.sandbox!.filesystem!.allowWrite).toEqual([lead.env!.TMPDIR]);
  });
});

test("Expo's servers are allowed for devs (npx expo install), with the package registries", async () => {
  const c = await crew();
  const { amine } = await c.twoDevs();
  expect(amine.opts.sandbox!.network!.allowedDomains).toEqual(expect.arrayContaining(['registry.npmjs.org', 'api.expo.dev', 'exp.host']));
});

describe('step 1: "Always for this project"', () => {
  const ask = (c: any, sessionId: number, requestId: string, toolName: string, input: Record<string, unknown>) =>
    c.mgr.emit('permission', { requestId, sessionId, toolName, input });

  test('a website request says where, and "Always" makes a rule that also answers the same requests waiting now', async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
    const resolved: [string, string][] = [];
    c.mgr.resolvePermission = (rid: string, d: string) => { resolved.push([rid, d]); };
    ask(c, dev.id, 'r1', 'SandboxNetworkAccess', { host: 'registry.yarnpkg.com' });
    ask(c, dev.id, 'r2', 'SandboxNetworkAccess', { host: 'registry.yarnpkg.com' });
    const item = c.store.openInbox(c.projectId).find((i: any) => i.requestId === 'r1')!;
    expect(item.text).toBe('Amine wants to reach registry.yarnpkg.com');
    expect(item.options).toEqual(['Always allow: reach registry.yarnpkg.com']);
    c.team.allowAlways('r1');
    expect(resolved).toEqual([['r1', 'allow'], ['r2', 'allow']]);
    expect(c.team.rules(c.projectId)).toEqual([expect.objectContaining({ kind: 'host', value: 'registry.yarnpkg.com' })]);
    // Next time: allowed on its own, nothing in the Inbox.
    ask(c, dev.id, 'r3', 'SandboxNetworkAccess', { host: 'registry.yarnpkg.com' });
    expect(resolved.at(-1)).toEqual(['r3', 'allow']);
    expect(c.store.openInbox(c.projectId).some((i: any) => i.requestId === 'r3')).toBe(false);
  });

  test('a read outside the project can be allowed for its folder; shell commands never become rules', async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
    c.mgr.resolvePermission = () => undefined;
    ask(c, dev.id, 'r1', 'Read', { file_path: '/Users/me/designs/logo.png' });
    expect(c.store.openInbox(c.projectId).find((i: any) => i.requestId === 'r1')!.options).toEqual(['Always allow: read files in /Users/me/designs']);
    ask(c, dev.id, 'r2', 'Bash', { command: 'rm -rf build' });
    expect(c.store.openInbox(c.projectId).find((i: any) => i.requestId === 'r2')!.options).toBeNull();
    c.team.allowAlways('r1');
    c.team.removeRule(c.team.rules(c.projectId)[0].id);
    expect(c.team.rules(c.projectId)).toEqual([]);
  });

  test('a rule never covers secrets', async () => {
    const { ruleFor } = await import('../src/core/safety/rules');
    expect(ruleFor('Read', { file_path: path.join(os.homedir(), '.ssh/id_ed25519') })).toBeNull();
    expect(ruleFor('Read', { file_path: '/Volumes/backup/home/.aws/credentials' })).toBeNull();
    expect(ruleFor('Read', { file_path: '/Users/me/app/.env' })).toBeNull();
  });
});

describe('step 2: secrets are never read', () => {
  test("shell commands can't read credentials or the project's .env; the file tools refuse them too", async () => {
    const c = await crew();
    fs.writeFileSync(path.join(c.proj, '.env'), 'API_KEY=x');
    fs.writeFileSync(path.join(c.proj, '.env.example'), 'API_KEY=');
    git(c.proj, ['add', '.env.example']);
    git(c.proj, ['commit', '-qm', 'example']);
    const { a, amine } = await c.twoDevs();
    const wt = c.store.getTicket(a.id)!.worktree!;
    fs.writeFileSync(path.join(wt, '.env.local'), 'TOKEN=y');
    const deny = amine.opts.sandbox!.filesystem!.denyRead!;
    expect(deny).toEqual(expect.arrayContaining(['~/.ssh', '~/.aws', '~/.npmrc', '~/.config/gh', '~/.config/glab-cli', path.join(c.proj, '.env')]));
    expect(amine.opts.disallowedTools).toEqual(expect.arrayContaining(['Read(**/.env)', 'Read(**/.env.local)', `Read(/${os.homedir()}/.ssh/**)`]));
    expect(amine.opts.preCheck!('Read', { file_path: path.join(wt, '.env.local') })).toMatch(/secret/);
    expect(amine.opts.preCheck!('Read', { file_path: path.join(wt, '.env.example') })).toBeNull();
  });

  test('the read-only roles and the reviewer are held to the same', async () => {
    const c = await crew();
    c.team.startPlan(c.projectId, 'Lea', 'x');
    expect(c.opened.at(-1)!.opts.sandbox!.filesystem!.denyRead).toEqual(expect.arrayContaining(['~/.ssh', '~/.aws']));
    expect(c.opened.at(-1)!.opts.disallowedTools).toEqual(expect.arrayContaining(['Read(**/.env)']));
  });
});

describe('step 3: how much agents ask, per project', () => {
  test('Careful: package registries only; Balanced (default): also known dev sites; Hands-off: any website, never secrets', async () => {
    const c = await crew();
    expect(c.store.getProject(c.projectId)!.safety).toBe('balanced');
    let { amine } = await c.twoDevs();
    expect(amine.opts.sandbox!.network!.allowedDomains).toEqual(expect.arrayContaining(['registry.npmjs.org', 'api.expo.dev']));
    const c2 = await crew();
    c2.team.setSafety(c2.projectId, 'careful');
    ({ amine } = await c2.twoDevs());
    expect(amine.opts.sandbox!.network!.allowedDomains).toContain('registry.npmjs.org');
    expect(amine.opts.sandbox!.network!.allowedDomains).not.toContain('api.expo.dev');
    expect(amine.opts.sandbox!.filesystem!.denyRead).toEqual(expect.arrayContaining(['~/.ssh']));
  });

  test('Hands-off answers website requests itself; secrets stay blocked whatever the level', async () => {
    const c = await crew();
    c.team.setSafety(c.projectId, 'handsoff');
    const { a, amine } = await c.twoDevs();
    const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
    const resolved: string[] = [];
    c.mgr.resolvePermission = (rid: string, d: string) => { resolved.push(`${rid}:${d}`); };
    c.mgr.emit('permission', { requestId: 'r1', sessionId: dev.id, toolName: 'SandboxNetworkAccess', input: { host: 'docs.example.org' } });
    expect(resolved).toEqual(['r1:allow']);
    expect(c.store.openInbox(c.projectId).some((i: any) => i.requestId === 'r1')).toBe(false);
    expect(amine.opts.sandbox!.filesystem!.denyRead).toEqual(expect.arrayContaining(['~/.ssh', '~/.aws']));
  });

  test('Careful lists every new package on Ready to merge, not only the odd ones', async () => {
    const { packagesNote } = await import('../src/shared/review');
    const pk = [{ name: 'expo-image', flags: [] as string[] }, { name: 'reqeust', flags: ['name close to request'] }];
    expect(packagesNote(pk, 'balanced')).toBe('⚠ new packages to check: reqeust (name close to request)');
    expect(packagesNote(pk, 'careful')).toBe('⚠ new packages to check: expo-image; reqeust (name close to request)');
    expect(packagesNote(pk, 'handsoff')).toBeNull();
  });

  test('recent decisions: what was allowed or denied, by whom', async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
    c.store.appendEvent(dev.id, { kind: 'permission', requestId: 'x', toolName: 'SandboxNetworkAccess', input: { host: 'a.dev' }, decision: 'allow', by: 'rule' } as any);
    c.store.appendEvent(dev.id, { kind: 'permission', requestId: 'y', toolName: 'Bash', input: { command: 'rm -rf build' }, decision: 'deny' } as any);
    expect(c.team.recentDecisions(c.projectId).map((d: any) => [d.character, d.what, d.decision])).toEqual([
      ['Amine', 'Bash: rm -rf build', 'denied by you'], ['Amine', 'reach a.dev', 'allowed by your rule'],
    ]);
  });
});

describe('review fixes', () => {
  test('C1: a folder rule covers only that folder (no .., no links out), and broad folders never become rules', async () => {
    const { ruleFor, covers } = await import('../src/core/safety/rules');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rule-')));
    fs.mkdirSync(path.join(base, 'designs'));
    fs.mkdirSync(path.join(base, 'other'));
    fs.symlinkSync(path.join(base, 'other'), path.join(base, 'designs', 'link'));
    const rule = ruleFor('Read', { file_path: path.join(base, 'designs', 'logo.png') })!;
    expect(rule.value).toBe(path.join(base, 'designs'));
    expect(covers(rule, ruleFor('Read', { file_path: path.join(base, 'designs', '..', 'other', 'x.txt') })!)).toBe(false);
    expect(covers(rule, ruleFor('Read', { file_path: path.join(base, 'designs', 'link', 'x.txt') })!)).toBe(false);
    expect(covers(rule, ruleFor('Read', { file_path: path.join(base, 'designs', 'sub', 'x.txt') })!)).toBe(true);
    expect(ruleFor('Read', { file_path: path.join(os.homedir(), '.zshrc') })).toBeNull();
    expect(ruleFor('Glob', { path: '/Users' })).toBeNull();
    expect(ruleFor('Glob', { path: '/Volumes/Backup' })).toBeNull();
  });

  test('C2: logins of Crewroom and the agent tools, shell history and browser data count as secrets', async () => {
    const { isSecretPath } = await import('../src/core/safety/secrets');
    for (const p of ['.codex/auth.json', '.claude/.credentials.json', '.config/opencode/x', '.local/share/opencode/auth.json', '.zsh_history',
      'Library/Application Support/Google/Chrome/Default/Cookies', 'Library/Cookies/Cookies.binarycookies']) {
      expect(isSecretPath(path.join(os.homedir(), p))).toBe(true);
    }
    const c = await crew();
    const { amine } = await c.twoDevs();
    expect(amine.opts.sandbox!.filesystem!.denyRead).toEqual(expect.arrayContaining([path.join(c.home, 'accounts'), path.join(c.home, 'swarm.db'), '~/.codex']));
    expect(amine.opts.preCheck!('Read', { file_path: path.join(c.home, 'accounts', '1', '.credentials.json') })).toMatch(/secret/);
  });

  test('C2: Hands-off answers website requests only for devs and QA (the read-only roles have no network)', async () => {
    const c = await crew();
    c.team.setSafety(c.projectId, 'handsoff');
    const lead = c.team.startPlan(c.projectId, 'Lea', 'x');
    const resolved: string[] = [];
    c.mgr.resolvePermission = (rid: string, d: string) => { resolved.push(`${rid}:${d}`); };
    c.mgr.emit('permission', { requestId: 'r1', sessionId: lead.id, toolName: 'SandboxNetworkAccess', input: { host: 'evil.example' } });
    expect(resolved).toEqual([]);
    expect(c.store.openInbox(c.projectId).some((i: any) => i.requestId === 'r1')).toBe(true);
  });

  test("I1/I2: the proof is read-only for the shell too, and never given to Codex or OpenCode as a folder they can write", async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    expect(amine.opts.sandbox!.filesystem!.denyWrite).toEqual(expect.arrayContaining([proofOf(c, a.id)]));
    const setup = c.team.sessionSetup(c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!);
    expect(setup.readOnlyDirs).toEqual([proofOf(c, a.id)]);
  });
});

test("I8: a request a rule answers at once doesn't leave the agent shown as waiting for you", async () => {
  const c = await crew();
  const { a } = await c.twoDevs();
  const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
  c.store.addRule(c.projectId, 'host', 'registry.yarnpkg.com');
  expect(c.store.getSession(dev.id)!.status).toBe('running');
  const answer = await (c.mgr as any).ask(dev.id, 'SandboxNetworkAccess', { host: 'registry.yarnpkg.com' }, new AbortController().signal);
  expect(answer).toBe('allow');
  expect(c.store.getSession(dev.id)!.status).toBe('running');
});
