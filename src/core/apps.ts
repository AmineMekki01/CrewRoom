import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const KEEP_LINES = 300;

interface App { proc: ChildProcess; lines: string[]; exited: boolean }

/** Runs each worktree's app (dev server) on its own port and keeps its recent output. */
export class AppRunner {
  private apps = new Map<string, App>();
  private lastLogs = new Map<string, string[]>();

  async start(key: string, o: { cwd: string; command: string; port: number; timeoutMs?: number }): Promise<{ url: string }> {
    this.stop(key);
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
    if (!app.exited) {
      try { process.kill(-app.proc.pid!, 'SIGTERM'); } catch { /* already gone */ }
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

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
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
