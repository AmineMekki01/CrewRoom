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
