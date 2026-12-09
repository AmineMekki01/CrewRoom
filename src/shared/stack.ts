import type { Project, Repo } from './types';

/** {api.url} or {api.port} in a line of a repo's "Env for the app". */
const PLACEHOLDER = /\{([\w.-]+?)\.(\w+)\}/g;
/** How many other repos one app can run with: a ticket has 10 ports, and its own apps use some. */
export const MAX_RUNS_WITH = 4;

/** Refuses lines that aren't NAME=value, and placeholders that name no repo or ask for something unknown. */
export function checkAppEnv(lines: string[], repos: Repo[]): void {
  for (const line of lines) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) throw new Error(`"${line}": write each line as NAME=value, like API_URL={api.url}.`);
    for (const [, name, what] of line.matchAll(PLACEHOLDER)) {
      if (!repos.some((r) => r.name === name)) throw new Error(`"${line}": no repo "${name}" in this project (${repos.map((r) => r.name).join(', ')}).`);
      if (what !== 'url' && what !== 'port') throw new Error(`"${line}": use {${name}.url} or {${name}.port}.`);
    }
  }
}

/** The repos an app needs running, the ones those need included, in a steady order. Never the repo itself. */
export function runsWith(p: Project, repo: Repo): Repo[] {
  const out: Repo[] = [];
  const visit = (r: Repo) => {
    for (const id of r.runsWith) {
      const o = p.repos.find((x) => x.id === id);
      if (!o || o.id === repo.id || out.includes(o)) continue;
      out.push(o);
      visit(o);
    }
  };
  visit(repo);
  return out;
}

/** A repo's "Env for the app" with each placeholder filled from where the repos run. */
export function fillAppEnv(repo: Repo, where: Map<string, { url: string; port: number }>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of repo.appEnv) {
    const i = line.indexOf('=');
    env[line.slice(0, i)] = line.slice(i + 1).replace(PLACEHOLDER, (_m, name: string, what: 'url' | 'port') => {
      const at = where.get(name);
      if (!at) throw new Error(`${line}: ${name} is not started with ${repo.name}. Add it under Runs with (Project settings, Repos, ${repo.name}), or take it out of Env for the app.`);
      return String(at[what]);
    });
  }
  return env;
}
