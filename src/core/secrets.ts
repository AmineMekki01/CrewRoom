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
