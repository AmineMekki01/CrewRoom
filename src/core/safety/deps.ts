import { execFile } from 'node:child_process';
import type { PackageCheck } from '../../shared/types';

/** A package in package.json and how it is asked for ("^1.2.0", "npm:other@1", "github:x/y", "workspace:*"). */
export interface NewPackage { name: string; spec: string }

/** What a version spec points to: a registry alias, a remote source (git, GitHub, a URL) or a local folder. */
function specKind(spec: string): { alias?: string; remote?: boolean; local?: boolean } {
  const alias = /^npm:((?:@[^/@]+\/)?[^@]+)/.exec(spec)?.[1];
  if (alias) return { alias };
  if (/^(workspace:|file:|link:|portal:)/.test(spec)) return { local: true };
  if (/^(github:|gitlab:|bitbucket:|git\+|git:\/\/|https?:\/\/)/.test(spec) || /^[\w.-]+\/[\w.-]+(#.*)?$/.test(spec)) return { remote: true };
  return {};
}

/** GET a JSON document; null when it isn't there (404). */
export type FetchJson = (url: string) => Promise<any | null>;

const realFetch: FetchJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
};

/** Well-known packages a look-alike name would imitate (plus the project's own). */
const POPULAR = ['react', 'react-dom', 'react-native', 'expo', 'next', 'vue', 'angular', 'svelte', 'express', 'lodash', 'axios',
  'request', 'moment', 'dayjs', 'chalk', 'commander', 'debug', 'dotenv', 'uuid', 'zod', 'yup', 'jest', 'vitest', 'mocha',
  'typescript', 'eslint', 'prettier', 'webpack', 'vite', 'babel-core', 'rollup', 'esbuild', 'electron', 'socket.io',
  'mongoose', 'prisma', 'sequelize', 'pg', 'mysql', 'redis', 'jsonwebtoken', 'bcrypt', 'cors', 'body-parser', 'node-fetch',
  'cross-env', 'rimraf', 'nodemon', 'colors', 'classnames', 'styled-components', 'tailwindcss', 'redux', 'zustand'];

function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  // Same length: one substitution or two swapped neighbours; otherwise one insertion.
  if (a.length === b.length) {
    const diff = [...a].map((ch, i) => (ch !== b[i] ? i : -1)).filter((i) => i >= 0);
    return diff.length === 1 || (diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]);
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
  return false;
}

/**
 * What Crewroom finds out about each new package on npm (no agent involved): its age, weekly downloads, install
 * scripts, and whether its name is one letter off a popular or already used package. Flags say what to look at.
 */
export async function checkPackages(entries: (string | NewPackage)[], existing: string[], get: FetchJson = realFetch): Promise<PackageCheck[]> {
  return Promise.all(entries.map(async (entry): Promise<PackageCheck> => {
    const { name, spec = '' } = typeof entry === 'string' ? { name: entry } : entry;
    const kind = specKind(spec);
    if (kind.local) return { name, downloads: null, ageDays: null, flags: [], note: `local package (${spec})` };
    if (kind.remote) return { name, downloads: null, ageDays: null, flags: [`installed from ${spec}, not npm`] };
    // An alias ("lodash": "npm:evil-pkg") installs another package under this name: check that one.
    const target = kind.alias ?? name;
    const aliasFlag = kind.alias && kind.alias !== name ? [`installs ${kind.alias} under another name`] : [];
    try {
      const doc = await get(`https://registry.npmjs.org/${encodeURIComponent(target).replace('%40', '@')}`);
      if (!doc) return { name, downloads: null, ageDays: null, flags: [...aliasFlag, 'not on npm'] };
      const dl = await get(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(target).replace('%40', '@')}`).catch(() => null);
      const downloads = typeof dl?.downloads === 'number' ? dl.downloads : null;
      const ageDays = doc.time?.created ? Math.floor((Date.now() - Date.parse(doc.time.created)) / 86400_000) : null;
      const latest = doc.versions?.[doc['dist-tags']?.latest];
      const scripts = ['preinstall', 'install', 'postinstall'].filter((s) => latest?.scripts?.[s]);
      const twin = [...POPULAR, ...existing].find((p) => oneEditApart(target, p));
      const flags = [
        ...aliasFlag,
        ...(ageDays != null && ageDays < 30 ? [`new on npm (${ageDays} days)`] : []),
        ...(downloads != null && downloads < 1000 ? [`few downloads (${downloads} a week)`] : []),
        ...(scripts.length ? [`runs a script when installed (${scripts.join(', ')})`] : []),
        ...(twin ? [`name close to ${twin}`] : []),
      ];
      return { name, downloads, ageDays, flags };
    } catch (e) {
      return { name, downloads: null, ageDays: null, flags: [], note: `couldn't check: ${(e as Error).message}` };
    }
  }));
}

function gitText(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => execFile('git', args, { cwd }, (e, out) => resolve(e ? '' : String(out))));
}

const deps = (json: string): Record<string, string> => {
  try {
    const p = JSON.parse(json);
    return { ...p.dependencies, ...p.devDependencies, ...p.optionalDependencies };
  } catch {
    return {};
  }
};

/**
 * Packages the branch adds to package.json, against the base (origin/<base> when there is one), and existing ones it
 * switches to an alias or a remote source.
 */
export async function newPackages(wt: string, base: string): Promise<NewPackage[]> {
  const ref = (await gitText(wt, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}`])).trim() ? `origin/${base}` : base;
  const before = deps(await gitText(wt, ['show', `${ref}:package.json`]));
  const after = deps(await gitText(wt, ['show', 'HEAD:package.json']));
  return Object.entries(after)
    .filter(([n, spec]) => !(n in before) || (before[n] !== spec && (specKind(spec).alias || specKind(spec).remote)))
    .map(([name, spec]) => ({ name, spec: String(spec) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The project's packages on the base, so a look-alike of one of them is caught. */
export async function basePackages(wt: string, base: string): Promise<string[]> {
  const ref = (await gitText(wt, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}`])).trim() ? `origin/${base}` : base;
  return Object.keys(deps(await gitText(wt, ['show', `${ref}:package.json`])));
}
