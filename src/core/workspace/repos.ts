import fs from 'node:fs';
import path from 'node:path';
import type { RepoDraft, RepoKind } from '../../shared/types';

const SERVERS = ['express', 'fastify', 'koa', 'hono', '@nestjs/core', '@hapi/hapi'];

/** What a repo is, from its files: a guess the user can change. */
export function detectKind(dir: string): RepoKind {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  if (has('Chart.yaml') || has('kustomization.yaml') || has('kustomization.yml')) return 'config';
  if (['pyproject.toml', 'requirements.txt', 'go.mod', 'pom.xml', 'build.gradle', 'Cargo.toml'].some(has)) return 'service';
  if (!has('package.json')) return has('Jenkinsfile') ? 'config' : 'app';
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string> } = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { /* unreadable: guess from nothing */ }
  if (SERVERS.some((d) => pkg.dependencies?.[d]) || /\bserver\b/.test(pkg.scripts?.start ?? '')) return 'service';
  return pkg.scripts?.dev || pkg.scripts?.start ? 'app' : 'library';
}

/** The git repos directly inside a folder (none when the folder is itself a repo), by name. */
export function findRepos(dir: string): RepoDraft[] {
  if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, '.git'))) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(dir, e.name, '.git')))
    .map((e) => ({ path: path.join(dir, e.name), name: e.name.replace(/[^\w.-]+/g, '-').slice(0, 40), kind: detectKind(path.join(dir, e.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
