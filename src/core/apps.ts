import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';

const KEEP_LINES = 300;

interface App { proc: ChildProcess; lines: string[]; exited: boolean }

/**
 * macOS sandbox profile for an agent's app: anything is allowed except file writes outside its own folders, temp
 * folders and tool caches. An agent can edit what the app runs, so the app must not write the user's files, the
 * project's .git (hooks, config) or shell profiles.
 */
export function appSandboxProfile(writable: string[]): string {
  const home = os.homedir();
  const dirs = [...writable, '/private/tmp', '/private/var/folders', '/dev', path.join(home, '.expo'), path.join(home, '.cache')];
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  const subpaths = [...new Set(dirs.flatMap((d) => [d, real(d)]))].map((d) => `(subpath ${JSON.stringify(d)})`).join(' ');
  return `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* ${subpaths})`;
}

/** Runs each worktree's app (dev server) on its own port and keeps its recent output. */
export class AppRunner {
  private apps = new Map<string, App>();
  private lastLogs = new Map<string, string[]>();

  async start(key: string, o: { cwd: string; command: string; port: number; timeoutMs?: number; sandbox?: { writable: string[]; npmCache?: string } }): Promise<{ url: string }> {
    await this.stopAndWait(key, o.port);
    if (await portOpen(o.port)) throw new Error(`The app didn't start: port ${o.port} is already in use by another program.`);
    const command = o.command.replaceAll('$PORT', String(o.port));
    // Own process group, so stopping it also stops npx/expo children.
    const [bin, args] = o.sandbox
      ? ['/usr/bin/sandbox-exec', ['-p', appSandboxProfile(o.sandbox.writable), '/bin/sh', '-c', command]]
      : ['/bin/sh', ['-c', command]];
    const proc = spawn(bin, args, {
      cwd: o.cwd, detached: true,
      env: { ...process.env, PORT: String(o.port), BROWSER: 'none', CI: '1', ...(o.sandbox?.npmCache ? { npm_config_cache: o.sandbox.npmCache } : {}) },
    });
    const app: App = { proc, lines: [], exited: false };
    this.apps.set(key, app);
    this.lastLogs.set(key, app.lines);
    const keep = (d: Buffer) => {
      app.lines.push(...d.toString().split('\n').filter(Boolean));
      if (app.lines.length > KEEP_LINES) app.lines.splice(0, app.lines.length - KEEP_LINES);
    };
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    proc.on('exit', () => { app.exited = true; });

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
  }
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
