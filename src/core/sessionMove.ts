import fs from 'node:fs';
import path from 'node:path';

/** Where Claude Code keeps a session's transcript: <config>/projects/<cwd, non-alphanumerics → '-'>/<id>.jsonl. */
export function transcriptPath(configDir: string, cwd: string, nativeId: string): string {
  return path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${nativeId}.jsonl`);
}

/** The transcript file, at its usual place or (long paths are shortened by Claude Code) found by its id. */
function findTranscript(configDir: string, cwd: string, nativeId: string): string | null {
  const usual = transcriptPath(configDir, cwd, nativeId);
  if (fs.existsSync(usual)) return usual;
  const projects = path.join(configDir, 'projects');
  if (!fs.existsSync(projects)) return null;
  for (const d of fs.readdirSync(projects)) {
    const f = path.join(projects, d, `${nativeId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/**
 * Copies a session's transcript from one account's config dir to another's, so `resume` continues the same
 * conversation there (spec §23, no conversion). False when the source is missing.
 */
export function moveTranscript(fromDir: string, toDir: string, cwd: string, nativeId: string): boolean {
  const src = findTranscript(fromDir, cwd, nativeId);
  if (!src) return false;
  const dest = path.join(toDir, 'projects', path.basename(path.dirname(src)), `${nativeId}.jsonl`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

/** A Codex thread's log in this CODEX_HOME: sessions/YYYY/MM/DD/rollout-…-<thread id>.jsonl. */
function findCodexThread(codexHome: string, threadId: string): string | null {
  const root = path.join(codexHome, 'sessions');
  const walk = (dir: string, depth: number): string | null => {
    let names: string[];
    try { names = fs.readdirSync(dir).sort().reverse(); } catch { return null; }
    for (const n of names) {
      const p = path.join(dir, n);
      if (depth < 3) { const f = walk(p, depth + 1); if (f) return f; } else if (n.endsWith(`${threadId}.jsonl`)) return p;
    }
    return null;
  };
  return walk(root, 0);
}

/** Copies a Codex thread's log into another CODEX_HOME (same relative path), so `resume` finds it there. */
export function moveCodexThread(fromHome: string, toHome: string, threadId: string): boolean {
  const src = findCodexThread(fromHome, threadId);
  if (!src) return false;
  const dest = path.join(toHome, path.relative(fromHome, src));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

/** Whether this account's folder already has the session's conversation. */
export function hasThread(provider: 'claude-code' | 'codex' | 'opencode', dir: string, cwd: string, nativeId: string): boolean {
  if (provider === 'opencode') return true; // OpenCode keeps its sessions in its own database
  if (provider === 'codex') return findCodexThread(dir, nativeId) != null;
  if (fs.existsSync(transcriptPath(dir, cwd, nativeId))) return true;
  const projects = path.join(dir, 'projects');
  try {
    return fs.readdirSync(projects).some((d) => fs.existsSync(path.join(projects, d, `${nativeId}.jsonl`)));
  } catch {
    return false;
  }
}
