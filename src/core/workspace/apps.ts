import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { SECRET_HOME_PATHS } from '../safety/secrets';

const KEEP_LINES = 300;

interface App { proc: ChildProcess; cwd: string; lines: string[]; exited: boolean }

/** What an app's sandbox is built from. `hidden`: more it must never read (Crewroom's own accounts and database). */
export interface AppSandbox { hidden?: string[]; home?: string; sshAgent?: string }

/**
 * macOS sandbox profile for an agent's app, its tests and the checks at hand-in. An agent can edit what these run, so:
 * - writes: only its own folders, temp folders and tool caches (never the user's files, the project's .git or shell
 *   profiles);
 * - reads: everything except the user's credential folders and tool logins (ssh, cloud and GitHub logins, keychains,
 *   browser data, shell history) and what `hidden` lists. The project's own .env files stay readable: the app needs them;
 * - Docker and the ssh agent are out of reach: either one would hand over every file and key again.
 * The network stays open: apps and their tests call the services they are built on.
 */
export function appSandboxProfile(writable: string[], o: AppSandbox = {}): string {
  const home = o.home ?? os.homedir();
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const paths = (dirs: string[]) => [...new Set(dirs.flatMap((d) => [d, real(d)]))].map((d) => `(subpath ${JSON.stringify(d)})`).join(' ');
  const dirs = [...writable, '/private/tmp', '/private/var/folders', '/dev', path.join(home, '.expo'), path.join(home, '.cache')];
  const hidden = [...SECRET_HOME_PATHS.map((s) => path.join(home, s)), ...(o.hidden ?? [])];
  const agent = o.sshAgent ?? process.env.SSH_AUTH_SOCK;
  const sockets = ['/var/run/docker.sock', ...['.docker', '.colima', '.orbstack', '.rd', '.gnupg', 'Library/Containers/com.docker.docker'].map((d) => path.join(home, d)), ...(agent ? [agent] : [])];
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)', `(allow file-write* ${paths(dirs)})`,
    `(deny file-read* ${paths(hidden)})`,
    `(deny network-outbound (remote unix-socket ${paths(sockets)}))`,
  ].join('\n');
}

/** Names of environment variables that carry a secret: never handed to an agent's app. */
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH|COOKIE|SESSION/i;
/** A value with a login in it: scheme://user:password@host. */
const LOGIN_URL = /:\/\/[^/\s:@]+:[^/\s@]+@/;

/** Crewroom's environment without the secrets in it (tokens, keys, URLs with a password): what an agent's app starts with. */
export function appEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] != null && !SECRET_ENV.test(e[0]) && !LOGIN_URL.test(e[1])));
}

/**
 * Spec §28: runs a command (an agent's tests) to the end in the app sandbox, where ports and browsers work. Its whole
 * process group is killed at the timeout. Returns the exit code and the last lines of output.
 */
/**
 * Spec §30: the OpenCode agent's process. Writes: only its own folders (none in the project for a read-only role), its
 * own OpenCode home and /dev: no shared temp folders or tool caches. Reads: everything except the user's own OpenCode
 * (its background service's password, sessions, credentials), ssh keys and other tools' local tokens. Network: only
 * this machine's TCP ports (no local sockets: Docker, ssh-agent); out through Crewroom's egress proxy.
 */
export function opencodeSandboxProfile(writable: string[], agentHome: string): string {
  const home = os.homedir();
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const paths = (dirs: string[]) => [...new Set(dirs.flatMap((d) => [d, real(d)]))].map((d) => `(subpath ${JSON.stringify(d)})`).join(' ');
  const hidden = ['.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cache/opencode', '.ssh', '.claude/ide', '.config/gh', '.config/glab-cli', 'Library/Application Support/glab-cli'].map((d) => path.join(home, d));
  return [
    '(version 1)', '(allow default)',
    '(deny file-write*)', `(allow file-write* ${paths([...writable, agentHome, '/dev'])})`,
    `(deny file-read* ${paths(hidden)})`,
    '(deny network-outbound)', '(allow network-outbound (remote ip "localhost:*"))',
  ].join('\n');
}

/** Process groups of the test runs going now: stopped with the apps when Crewroom quits. */
const testRuns = new Set<number>();

export function runSandboxed(o: { cwd: string; command: string; env?: Record<string, string>; writable: string[]; timeoutMs: number } & AppSandbox): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/sandbox-exec', ['-p', appSandboxProfile([o.cwd, ...o.writable], o), '/bin/sh', '-c', o.command], {
      cwd: o.cwd, detached: true, env: { ...appEnv(), BROWSER: 'none', CI: '1', ...o.env },
    });
    if (proc.pid) testRuns.add(proc.pid);
    const lines: string[] = [];
    const keep = (d: Buffer) => {
      lines.push(...d.toString().split('\n'));
      if (lines.length > KEEP_LINES) lines.splice(0, lines.length - KEEP_LINES);
    };
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    let timedOut = false;
    let done = false;
    let code: number | null = null;
    // Ends when the command ends, even if something it left behind (in the background, or detached) holds the output.
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (proc.pid) testRuns.delete(proc.pid);
      killGroup(proc.pid!, 'SIGKILL'); // servers the tests started and left behind
      proc.stdout!.destroy();
      proc.stderr!.destroy();
      resolve({ code, output: lines.join('\n').trim(), timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(proc.pid!, 'SIGKILL'); setTimeout(finish, 1000); }, o.timeoutMs);
    proc.on('exit', (c) => { code = c; killGroup(proc.pid!, 'SIGKILL'); setTimeout(finish, 500); });
    proc.on('close', (c) => { code ??= c; finish(); });
    proc.on('error', (e) => { lines.push(e.message); finish(); });
  });
}

const sh = (cmd: string, args: string[]) => new Promise<string>((resolve) => execFile(cmd, args, (_e, out) => resolve(String(out ?? ''))));

/**
 * Spec §28: stops whatever listens on `port` if its working folder is inside one of `roots` (a ticket's own folders: a
 * server an agent left running). Anything else is left alone and reported.
 */
export async function freeOwnPort(port: number, roots: string[]): Promise<{ freed: number[]; others: number[] }> {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const inside = (dir: string) => roots.map(real).some((r) => dir === r || dir.startsWith(r + path.sep));
  const pids = (await sh('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).split('\n').map(Number).filter(Boolean);
  const freed: number[] = [];
  const others: number[] = [];
  for (const pid of [...new Set(pids)]) {
    const cwd = (await sh('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).split('\n').find((l) => l.startsWith('n'))?.slice(1);
    if (cwd && inside(real(cwd))) {
      try { process.kill(pid, 'SIGTERM'); freed.push(pid); } catch { /* already gone */ }
    } else others.push(pid);
  }
  const deadline = Date.now() + 5000;
  while (freed.length && (await portOpen(port)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (freed.length && (await portOpen(port))) for (const pid of freed) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return { freed, others };
}

/** Runs each worktree's app (dev server) on its own port and keeps its recent output. */
export class AppRunner {
  private apps = new Map<string, App>();
  private lastLogs = new Map<string, string[]>();

  /**
   * state: a file where the running apps are kept (process group and folder). An app left there by a Crewroom that
   * died (a crash, a hot reload in development) is stopped now, so it doesn't hold its port.
   */
  constructor(private state?: string) {
    if (!state || !fs.existsSync(state)) return;
    try {
      const left: { pid: number; cwd: string }[] = JSON.parse(fs.readFileSync(state, 'utf8'));
      for (const x of left) if (groupIn(x.pid, x.cwd)) killGroup(x.pid, 'SIGKILL');
    } catch (e) {
      console.error('stopping apps left running failed:', e);
    }
    this.save();
  }

  private save(): void {
    if (this.state) fs.writeFileSync(this.state, JSON.stringify([...this.apps.values()].map((a) => ({ pid: a.proc.pid, cwd: a.cwd }))));
  }

  async start(key: string, o: { cwd: string; command: string; port: number; timeoutMs?: number; sandbox?: { writable: string[]; npmCache?: string; hidden?: string[] }; ownRoots?: string[]; /** What the app is told (where the repos it runs with are). */ env?: Record<string, string> }): Promise<{ url: string }> {
    await this.stopAndWait(key, o.port);
    if (o.ownRoots && (await portOpen(o.port))) await freeOwnPort(o.port, o.ownRoots); // a server this ticket left behind
    if (await portOpen(o.port)) throw new Error(`The app didn't start: port ${o.port} is already in use by another program.`);
    const command = o.command.replaceAll('$PORT', String(o.port));
    // Own process group, so stopping it also stops npx/expo children.
    const [bin, args] = o.sandbox
      ? ['/usr/bin/sandbox-exec', ['-p', appSandboxProfile(o.sandbox.writable, o.sandbox), '/bin/sh', '-c', command]]
      : ['/bin/sh', ['-c', command]];
    const proc = spawn(bin, args, {
      cwd: o.cwd, detached: true,
      env: { ...(o.sandbox ? appEnv() : process.env), ...o.env, PORT: String(o.port), BROWSER: 'none', CI: '1', ...(o.sandbox?.npmCache ? { npm_config_cache: o.sandbox.npmCache } : {}) },
    });
    const app: App = { proc, cwd: o.cwd, lines: [], exited: false };
    this.apps.set(key, app);
    this.save();
    this.lastLogs.set(key, app.lines);
    const keep = (d: Buffer) => {
      app.lines.push(...d.toString().split('\n').filter(Boolean));
      if (app.lines.length > KEEP_LINES) app.lines.splice(0, app.lines.length - KEEP_LINES);
    };
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    proc.on('exit', () => { app.exited = true; });
    // Not even launched (its folder or sandbox-exec missing): fail now, not at the timeout.
    proc.on('error', (e) => { app.lines.push(e.message); app.exited = true; });

    const fail = (why: string) => {
      this.stop(key);
      return new Error(`The app didn't start: ${why}\n${app.lines.slice(-20).join('\n')}`);
    };
    const deadline = Date.now() + (o.timeoutMs ?? 120_000);
    for (;;) {
      if (app.exited) throw fail(`the command exited (${command}).`);
      if (await portOpen(o.port)) return { url: `http://localhost:${o.port}` };
      if (Date.now() > deadline) throw fail(`nothing answered on port ${o.port} in time.`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  stop(key: string): void {
    const app = this.apps.get(key);
    if (!app) return;
    this.apps.delete(key);
    this.save();
    killGroup(app.proc.pid!, 'SIGTERM'); // the whole group, even if sh already exited and left children
  }

  /** Stops the app at `key` and waits until it has exited and its port is free (SIGKILL after 5 s). */
  private async stopAndWait(key: string, port: number): Promise<void> {
    const app = this.apps.get(key);
    if (!app) return;
    this.stop(key);
    const deadline = Date.now() + 5000;
    while ((!app.exited || (await portOpen(port))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (!app.exited || (await portOpen(port))) {
      killGroup(app.proc.pid!, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  logs(key: string, lines = 80): string {
    return (this.lastLogs.get(key) ?? []).slice(-lines).join('\n');
  }

  running(key: string): boolean {
    const app = this.apps.get(key);
    return !!app && !app.exited;
  }

  stopAll(): void {
    for (const key of [...this.apps.keys()]) this.stop(key);
    for (const pid of testRuns) killGroup(pid, 'SIGKILL'); // test runs still going (Crewroom is quitting)
  }
}

/** True when a process of group `pgid` still runs in `cwd` (or a folder inside it): the app, and not a program that got its number since. */
function groupIn(pgid: number, cwd: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const root = real(cwd);
  const run = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { encoding: 'utf8' }); } catch (e) { return String((e as { stdout?: string }).stdout ?? ''); } };
  const pids = run('ps', ['-A', '-o', 'pid=,pgid=']).split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([, g]) => g === pgid).map(([p]) => p);
  return pids.some((pid) => {
    const dir = run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).split('\n').find((l) => l.startsWith('n'))?.slice(1);
    return !!dir && (real(dir) === root || real(dir).startsWith(root + path.sep));
  });
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

/** True when something accepts connections on the port, over IPv4 or IPv6 (Vite binds only ::1 on macOS). */
async function portOpen(port: number): Promise<boolean> {
  const probe = (host: string) => new Promise<boolean>((resolve) => {
    const s = net.connect({ port, host });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  return (await Promise.all([probe('127.0.0.1'), probe('::1')])).some(Boolean);
}

/** The command that starts this project's app on $PORT, read from package.json (no tokens spent guessing). */
export function detectDevCommand(projectPath: string): string | null {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (pkg.dependencies?.expo || pkg.devDependencies?.expo) return 'npx expo start --web --port $PORT';
  if (pkg.scripts?.dev) return 'npm run dev -- --port $PORT';
  if (pkg.scripts?.start) return 'PORT=$PORT npm start';
  return null;
}

/** The package.json scripts Crewroom runs itself before review, in this order: typecheck, build, test. */
export function checkScripts(dir: string): string[] {
  let scripts: Record<string, string> = {};
  try { scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {}; } catch { return []; }
  const typecheck = ['typecheck', 'type-check', 'check-types', 'tsc'].find((s) => Object.hasOwn(scripts, s));
  // npm init's placeholder test script always fails: it isn't a test.
  const test = Object.hasOwn(scripts, 'test') && !/no test specified/.test(scripts.test) ? 'test' : undefined;
  return [typecheck, Object.hasOwn(scripts, 'build') ? 'build' : undefined, test].filter((s): s is string => !!s);
}
