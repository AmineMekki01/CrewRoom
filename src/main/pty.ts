import { randomUUID } from 'node:crypto';
import os from 'node:os';
import * as pty from 'node-pty';

const terms = new Map<string, pty.IPty>();

/** A login shell in `cwd`; with `command`, the shell runs that command instead (built by main, never by the page). */
export function spawnPty(cwd: string, onData: (id: string, d: string) => void, onExit: (id: string, code: number) => void, command?: string, env?: Record<string, string>): string {
  const id = randomUUID();
  const shell = process.env.SHELL || (os.platform() === 'win32' ? 'powershell.exe' : '/bin/zsh');
  const args = os.platform() === 'win32' ? [] : command ? ['-l', '-c', command] : ['-l'];
  const t = pty.spawn(shell, args, {
    name: 'xterm-256color', cwd, cols: 100, rows: 24, env: { ...process.env, ...env } as Record<string, string>,
  });
  t.onData((d) => onData(id, d));
  t.onExit(({ exitCode }) => { terms.delete(id); onExit(id, exitCode); });
  terms.set(id, t);
  return id;
}

export const writePty = (id: string, data: string) => terms.get(id)?.write(data);
export const resizePty = (id: string, cols: number, rows: number) => terms.get(id)?.resize(Math.max(cols, 2), Math.max(rows, 1));
export function killPty(id: string): void {
  terms.get(id)?.kill();
  terms.delete(id);
}
export function killAllPty(): void {
  for (const id of [...terms.keys()]) killPty(id);
}
