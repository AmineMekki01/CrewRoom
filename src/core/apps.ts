import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const KEEP_LINES = 300;

interface App { proc: ChildProcess; lines: string[]; exited: boolean }

/**
 * Runs each worktree's app (dev server) on its own port and keeps its recent output.
 * ponytail: the app runs as the user, outside the agents' sandbox, and an agent can edit what it runs (package.json
 * scripts, app code). Same trust as running a teammate's branch locally. Upgrade path: run it under sandbox-exec with
 * the session's write rules (worktree, scratch, caches) once Expo/Metro is verified to work that way.
 */
export class AppRunner {
  private apps = new Map<string, App>();
  private lastLogs = new Map<string, string[]>();

  async start(key: string, o: { cwd: string; command: string; port: number; timeoutMs?: number }): Promise<{ url: string }> {
    await this.stopAndWait(key, o.port);
    if (await portOpen(o.port)) throw new Error(`The app didn't start: port ${o.port} is already in use by another program.`);
    const command = o.command.replaceAll('$PORT', String(o.port));
    // Own process group, so stopping it also stops npx/expo children.
    const proc = spawn('/bin/sh', ['-c', command], {
      cwd: o.cwd, detached: true, env: { ...process.env, PORT: String(o.port), BROWSER: 'none', CI: '1' },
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
