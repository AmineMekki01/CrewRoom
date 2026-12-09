import fs from 'node:fs';
import path from 'node:path';
import { detectKind, findRepos } from '../src/core/workspace/repos';
import { tmp } from './harness';

const make = (root: string, name: string, files: Record<string, string>, git = true) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (git) fs.mkdirSync(path.join(dir, '.git'));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
};
const pkg = (o: object) => JSON.stringify(o);

test('the kind of a repo is read from its files', () => {
  const root = tmp('kinds-');
  expect(detectKind(make(root, 'web', { 'package.json': pkg({ scripts: { dev: 'vite' }, dependencies: { react: '18' } }) }))).toBe('app');
  expect(detectKind(make(root, 'api', { 'package.json': pkg({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }) }))).toBe('service');
  expect(detectKind(make(root, 'plain-api', { 'package.json': pkg({ scripts: { start: 'node server.js' } }) }))).toBe('service'); // no framework: the start script says it
  expect(detectKind(make(root, 'ai', { 'pyproject.toml': '' }))).toBe('service');
  expect(detectKind(make(root, 'go', { 'go.mod': '' }))).toBe('service');
  expect(detectKind(make(root, 'types', { 'package.json': pkg({ name: 'types', scripts: { build: 'tsc' } }) }))).toBe('library');
  expect(detectKind(make(root, 'deploy', { 'Chart.yaml': '' }))).toBe('config');
  expect(detectKind(make(root, 'overlays', { 'kustomization.yaml': '' }))).toBe('config');
  expect(detectKind(make(root, 'pipelines', { Jenkinsfile: '' }))).toBe('config');
  expect(detectKind(make(root, 'svc', { Jenkinsfile: '', 'pom.xml': '' }))).toBe('service'); // a Jenkinsfile beside code is not config
  expect(detectKind(make(root, 'notes', { 'README.md': '' }))).toBe('app');
});

test('a folder that holds git repos lists them with a name and a kind; a git repo lists none', () => {
  const root = tmp('acme-');
  make(root, 'web', { 'package.json': pkg({ scripts: { dev: 'vite' } }) });
  make(root, 'api', { 'pyproject.toml': '' });
  make(root, 'my deploy', { 'Chart.yaml': '' });
  make(root, 'notes', { 'README.md': '' }, false); // not a git repo
  make(root, '.cache', {}, true); // hidden
  expect(findRepos(root)).toEqual([
    { path: path.join(root, 'api'), name: 'api', kind: 'service' },
    { path: path.join(root, 'my deploy'), name: 'my-deploy', kind: 'config' },
    { path: path.join(root, 'web'), name: 'web', kind: 'app' },
  ]);
  expect(findRepos(path.join(root, 'web'))).toEqual([]);
  expect(findRepos(path.join(root, 'missing'))).toEqual([]);
});
