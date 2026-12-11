import fs from 'node:fs';
import path from 'node:path';
import { crew, fakeGitHub, git, tmp } from './harness';
import type { ToolCtx } from '../src/core/crew/teamTools';

/** A crew with a second project, "acme", made of two repos: api (a service) and web (an Expo app). */
export async function acme(o: { github?: boolean; browser?: null; designer?: boolean } = {}) {
  const github = fakeGitHub({ repo: o.github === false ? null : 'me/notes' });
  if (o.github !== false) github.gh.repoOf = async (dir: string) => ({ repo: `me/${path.basename(dir)}`, host: null });
  const c = await crew({ github, designer: o.designer, ...(o.browser === null ? { browser: null } : {}) });
  const root = tmp('acme-');
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'init']);
    return dir;
  };
  const apiDir = mk('api', { 'server.py': 'api', 'pyproject.toml': '' });
  const webDir = mk('web', { 'App.js': 'web', 'package.json': JSON.stringify({ dependencies: { expo: '51' } }) });
  const p = c.store.addProject(root, [{ path: apiDir, name: 'api', kind: 'service' }, { path: webDir, name: 'web', kind: 'app' }]);
  const { project } = await c.team.setupProject(p.id);
  const [api, web] = project.repos;
  const draft = (key: string, repo: string, dependsOn: string[] = [], assignee = 'Amine') => ({ ...c.draft(key, assignee, dependsOn), repo });
  const ctx = (sessionId: number, extra: Partial<ToolCtx> = {}): ToolCtx => {
    const s = c.store.getSession(sessionId)!;
    return { team: c.team, sessionId, character: s.character, role: s.role, projectId: s.projectId, ticketId: s.ticketId, ...extra } as ToolCtx;
  };
  return { ...c, root, acmeId: p.id, api, web, apiDir, webDir, draft, ctx, github };
}
