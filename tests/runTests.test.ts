import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runSandboxed, freeOwnPort } from '../src/core/workspace/apps';
import { crew, git } from './harness';
import { handlers } from '../src/core/crew/teamTools';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'run-'));
const port = () => 20000 + Math.floor(Math.random() * 20000);
const listening = (p: number) => new Promise<boolean>((r) => { const s = require('node:net').connect(p, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });

describe('runSandboxed', () => {
  const probe = path.join(os.homedir(), 'crewroom-run-test');
  afterEach(() => fs.rmSync(probe, { force: true }));

  test('runs a command in the app sandbox and returns its output and exit code', async () => {
    const dir = tmp();
    const r = await runSandboxed({ cwd: dir, command: `echo hello $PORT; touch "$HOME/crewroom-run-test"; echo inside > in.txt; exit 3`, env: { PORT: '4321' }, writable: [dir], timeoutMs: 15000 });
    expect(r).toMatchObject({ code: 3, timedOut: false });
    expect(r.output).toContain('hello 4321');
    expect(fs.existsSync(probe)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'in.txt'))).toBe(true);
  });

  test('a run that hangs ends at the timeout', async () => {
    const t0 = Date.now();
    const r = await runSandboxed({ cwd: tmp(), command: 'sleep 30', writable: [], timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

test("a leftover server from this ticket's folders is stopped; anything else is left alone", async () => {
  const mine = tmp(); const other = tmp(); const p = port();
  const proc = spawn('node', ['-e', `require('http').createServer((q,s)=>s.end('x')).listen(${p})`], { cwd: mine, detached: true, stdio: 'ignore' });
  try {
    await vi.waitFor(async () => expect(await listening(p)).toBe(true), { timeout: 5000 });
    expect(await freeOwnPort(p, [other])).toEqual({ freed: [], others: [proc.pid] });
    expect(await listening(p)).toBe(true);
    expect(await freeOwnPort(p, [mine])).toEqual({ freed: [proc.pid], others: [] });
    expect(await listening(p)).toBe(false);
  } finally { try { process.kill(proc.pid!, 'SIGKILL'); } catch { /* gone */ } }
});

describe('the run_tests tool', () => {
  test("runs a package.json script in the caller's own folder on its port", async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const t = c.store.getTicket(a.id)!;
    fs.writeFileSync(path.join(t.worktree!, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'echo ran-on-$PORT-ci-$CI' } }));
    const dev = c.store.listSessions(c.projectId).find((s) => s.ticketId === t.id && s.role === 'dev')!;
    const ctx = { team: c.team, sessionId: dev.id, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: t.id };
    const out = await handlers.run_tests(ctx, { script: 'test:e2e' });
    expect(out).toMatch(/^npm run test:e2e → exit 0/);
    expect(out).toContain(`ran-on-${t.port}-ci-1`);
  }, 60000);

  test("refuses scripts that aren't in package.json, and roles without a folder to test", async () => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const t = c.store.getTicket(a.id)!;
    fs.writeFileSync(path.join(t.worktree!, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok' } }));
    const ctx = { team: c.team, sessionId: 1, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: t.id };
    expect(await handlers.run_tests(ctx, { script: 'rm -rf /' })).toMatch(/^Error: no script "rm -rf \/" in package\.json\. Scripts: test/);
    expect(await handlers.run_tests({ ...ctx, role: 'lead' as const }, { script: 'test' })).toMatch(/^Error/);
  });
});

describe('runs end when the command ends', () => {
  test('something left running in the background does not hold the result', async () => {
    const t0 = Date.now();
    const r = await runSandboxed({ cwd: tmp(), command: 'sleep 30 & echo done; exit 0', writable: [], timeoutMs: 60000 });
    expect(r).toMatchObject({ code: 0, timedOut: false, output: 'done' });
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test('a detached process holding the output still ends at the timeout', async () => {
    const t0 = Date.now();
    const r = await runSandboxed({ cwd: tmp(), command: `perl -MPOSIX -e 'POSIX::setsid(); exec "sleep","30"' & sleep 30`, writable: [], timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
  });
});

test('a second run_tests while one is going is refused', async () => {
  const c = await crew();
  const { a } = await c.twoDevs();
  const t = c.store.getTicket(a.id)!;
  fs.writeFileSync(path.join(t.worktree!, 'package.json'), JSON.stringify({ scripts: { test: 'sleep 1; echo ok' } }));
  const ctx = { team: c.team, sessionId: 1, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: t.id };
  const [one, two] = await Promise.all([handlers.run_tests(ctx, { script: 'test' }), handlers.run_tests(ctx, { script: 'test' })]);
  expect([one, two].filter((x) => x.startsWith('npm run test → exit 0'))).toHaveLength(1);
  expect([one, two].filter((x) => x.includes('a run is already going'))).toHaveLength(1);
}, 30000);

test('an app started before run_tests is running again after it, and the result says so', async () => {
  const c = await crew();
  const { a } = await c.twoDevs();
  const t = c.store.getTicket(a.id)!;
  c.store.updateProject(c.projectId, { devCommand: `node -e "require('http').createServer((q,s)=>s.end('x')).listen(Number(process.argv[1]))" $PORT` });
  fs.writeFileSync(path.join(t.worktree!, 'package.json'), JSON.stringify({ scripts: { test: 'echo ok' } }));
  const dev = c.store.listSessions(c.projectId).find((s) => s.ticketId === t.id && s.role === 'dev')!;
  const ctx = { team: c.team, sessionId: dev.id, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: t.id };
  try {
    expect(await handlers.start_app(ctx, {})).toMatch(/running at/);
    const out = await handlers.run_tests(ctx, { script: 'test' });
    expect(out).toMatch(/^npm run test → exit 0/);
    expect(out).toContain(`started again at http://localhost:${t.port}`);
    expect(await listening(t.port!)).toBe(true);
  } finally { c.team.stopApp(ctx); }
}, 60000);

describe('Crewroom checks the work at hand-in', () => {
  const handIn = async (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const c = await crew();
    const { a } = await c.twoDevs();
    const t = c.store.getTicket(a.id)!;
    fs.writeFileSync(path.join(t.worktree!, 'package.json'), JSON.stringify({ scripts }));
    git(t.worktree!, ['add', '-A']); git(t.worktree!, ['commit', '-qm', 'work']);
    const dev = c.store.listSessions(c.projectId).find((s) => s.ticketId === t.id && s.role === 'dev')!;
    const ctx = { team: c.team, sessionId: dev.id, character: 'Amine', role: 'dev' as const, projectId: c.projectId, ticketId: t.id };
    const out = await handlers.update_ticket(ctx, { id: t.id, status: 'in_review', what: 'x', how_tested: 'y', ...extra });
    return { out, t: c.store.getTicket(t.id)! };
  };

  test('typecheck, build and test run in order; the result is kept for the reviewer and the user', async () => {
    const { out, t } = await handIn({ build: 'echo b >> order', typecheck: 'echo t >> order', test: 'echo x >> order', lint: 'exit 1' });
    expect(out).toMatch(/is now in_review/);
    expect(fs.readFileSync(path.join(t.worktree!, 'order'), 'utf8')).toBe('t\nb\nx\n');
    expect(t.handin?.checks).toBe('typecheck, build and test passed');
  }, 60000);

  test('a failing check sends the work back with its output, and nothing moves', async () => {
    const { out, t } = await handIn({ typecheck: 'echo ok', build: 'echo "src/a.ts(3,1): error TS2304"; exit 2', test: 'echo never > ran' });
    expect(out).toMatch(/^Error: .*npm run build failed \(exit 2\)/s);
    expect(out).toContain('error TS2304');
    expect(t.status).toBe('in_progress');
    expect(fs.existsSync(path.join(t.worktree!, 'ran'))).toBe(false);
  }, 60000);

  test("npm's placeholder test script doesn't count; no scripts means no check", async () => {
    const { out, t } = await handIn({ test: 'echo "Error: no test specified" && exit 1' });
    expect(out).toMatch(/is now in_review/);
    expect(t.handin?.checks).toBeUndefined();
  }, 60000);

  test('a check that also fails without the change can be skipped, with the reason shown', async () => {
    const { out, t } = await handIn({ build: 'exit 1', test: 'echo ok' }, { skip_checks: [{ script: 'build', why: 'fails on main too (missing env)' }] });
    expect(out).toMatch(/is now in_review/);
    expect(t.handin?.checks).toBe('test passed · ⚠ build skipped: fails on main too (missing env)');
  }, 60000);
});
