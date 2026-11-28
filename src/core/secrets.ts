import os from 'node:os';
import path from 'node:path';

/** Folders and files under the home folder that hold credentials: agents never read them. */
export const SECRET_HOME_PATHS = [
  '.ssh', '.aws', '.config/gcloud', '.kube', '.docker/config.json', '.netrc', '.npmrc', '.gnupg', '.git-credentials',
  '.config/gh', '.pypirc', '.cargo/credentials.toml', '.azure', 'Library/Keychains',
];

/** .env files hold a project's keys; .env.example and friends are the safe templates. */
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/;
const ENV_TEMPLATE = /(^|\/)\.env\.(example|sample|template|dist)$/;

/** Whether a path is a secret an agent must never read. */
export function isSecretPath(p: string, home = os.homedir()): boolean {
  const abs = path.resolve(p);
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
  try { entries = require('node:fs').readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !SKIP.has(e.name)) out = out.concat(envFiles(p, depth - 1)); }
    else if (ENV_FILE.test(p) && !ENV_TEMPLATE.test(p)) out.push(p);
  }
  return out;
}

/** What a sandbox denies reading: the credential folders, and the .env files in these folders. */
export function secretDenyRead(dirs: string[]): string[] {
  return [...SECRET_HOME_PATHS.map((s) => `~/${s}`), ...new Set(dirs.flatMap((d) => envFiles(d)))];
}

/** Claude Code deny rules for the file tools (Read covers Grep and Glob too): .env files and the credential folders. */
export function secretReadRules(home = os.homedir()): string[] {
  const env = ['.env', '.env.local', '.env.*.local', '.env.production', '.env.development', '.env.staging', '.env.test'].map((f) => `Read(**/${f})`);
  return [...env, ...SECRET_HOME_PATHS.flatMap((s) => [`Read(/${home}/${s})`, `Read(/${home}/${s}/**)`])];
}
