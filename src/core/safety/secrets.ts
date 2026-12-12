import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Folders and files under the home folder that hold credentials: agents never read them. */
export const SECRET_HOME_PATHS = [
  '.ssh', '.aws', '.config/gcloud', '.kube', '.docker/config.json', '.netrc', '.npmrc', '.gnupg', '.git-credentials',
  '.config/gh', '.config/glab-cli', '.pypirc', '.cargo/credentials.toml', '.azure', 'Library/Keychains',
  // The agent tools' own logins, browser data (cookies, saved logins) and shell history.
  '.codex', '.claude', '.claude.json', '.config/opencode', '.local/share/opencode', 'Library/Application Support', 'Library/Cookies',
  '.zsh_history', '.bash_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.lesshst',
];

/** Crewroom's own secrets in its home folder: the accounts' logins, the agents' OpenCode home and the database. */
export const crewroomSecrets = (crewroomHome: string) => ['accounts', 'opencode', 'swarm.db', 'swarm.db-wal', 'swarm.db-shm'].map((p) => path.join(crewroomHome, p));

/** The real path, following links, also for a file that doesn't exist yet (its nearest existing folder is resolved). */
export function realPath(p: string): string {
  let abs = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync(abs), ...rest.reverse()); } catch { /* go up */ }
    const up = path.dirname(abs);
    if (up === abs) return path.resolve(p);
    rest.push(path.basename(abs));
    abs = up;
  }
}

/** .env files hold a project's keys; .env.example and friends are the safe templates. */
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/;
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/;

/** Whether a path is a secret an agent must never read. */
export function isSecretPath(p: string, home = os.homedir(), extra: string[] = []): boolean {
  const abs = realPath(p);
  if (extra.map(realPath).some((s) => abs === s || abs.startsWith(s + path.sep))) return true;
  if (ENV_FILE.test(abs) && !ENV_TEMPLATE.test(abs)) return true;
  // Credential folders wherever they are (another user's home, a backup disk).
  if (/\/\.(ssh|aws|gnupg|kube|azure)(\/|$)/.test(abs)) return true;
  return SECRET_HOME_PATHS.some((s) => abs === path.join(home, s) || abs.startsWith(path.join(home, s) + path.sep));
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.expo', 'Pods']);

/** The project's .env files (not the templates), a few folders deep. */
export function envFiles(dir: string, depth = 3): string[] {
  let out: string[] = [];
  let entries: import('node:fs').Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !SKIP.has(e.name)) out = out.concat(envFiles(p, depth - 1)); }
    else if (ENV_FILE.test(p) && !ENV_TEMPLATE.test(p)) out.push(p);
  }
  return out;
}

/** What a sandbox denies reading: the credential folders, and the .env files in these folders. */
export function secretDenyRead(dirs: string[], extra: string[] = []): string[] {
  return [...SECRET_HOME_PATHS.map((s) => `~/${s}`), ...extra, ...new Set(dirs.flatMap((d) => envFiles(d)))];
}

/** Claude Code deny rules for the file tools (Read covers Grep and Glob too): .env files and the credential folders. */
export function secretReadRules(home = os.homedir(), extra: string[] = []): string[] {
  const env = ['.env', '.env.local', '.env.*.local', '.env.production', '.env.development', '.env.staging', '.env.test'].map((f) => `Read(**/${f})`);
  return [...env, ...[...SECRET_HOME_PATHS.map((s) => path.join(home, s)), ...extra].flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`])];
}
