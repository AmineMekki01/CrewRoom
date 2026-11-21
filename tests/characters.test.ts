import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCharacters, ensureDefaultCharacter } from '../src/core/characters';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'chars-'));
const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);

test('parses front matter and body', () => {
  const d = tmp();
  write(d, 'Amine.md', '---\nname: Amine\ntool: claude-code\nmodel: sonnet\nroles: [dev, qa]\naccount: claude-2\n---\nAmine is careful.\n');
  const { characters, errors } = loadCharacters(d);
  expect(errors).toEqual([]);
  expect(characters[0]).toMatchObject({
    name: 'Amine', tool: 'claude-code', model: 'sonnet', roles: ['dev', 'qa'], account: 'claude-2', unsupported: false,
  });
  expect(characters[0].personality.startsWith('Amine is')).toBe(true);
  expect(characters[0].file).toBe(path.join(d, 'Amine.md'));
});

test('defaults tool and roles', () => {
  const d = tmp();
  write(d, 'Josh.md', '---\nname: Josh\n---\nJosh.');
  expect(loadCharacters(d).characters[0]).toMatchObject({ tool: 'claude-code', roles: ['dev'] });
});

test('bad yaml and missing name go to errors, good files still load', () => {
  const d = tmp();
  write(d, 'Good.md', '---\nname: Good\n---\nok');
  write(d, 'BadYaml.md', '---\nname: [unclosed\n---\nx');
  write(d, 'NoName.md', '---\ntool: codex\n---\nx');
  write(d, 'notes.txt', 'ignored');
  const { characters, errors } = loadCharacters(d);
  expect(characters.map((c) => c.name)).toEqual(['Good']);
  expect(errors.map((e) => path.basename(e.file)).sort()).toEqual(['BadYaml.md', 'NoName.md']);
});

test('unknown tool and duplicate name are errors', () => {
  const d = tmp();
  write(d, 'A.md', '---\nname: Same\n---\nx');
  write(d, 'B.md', '---\nname: Same\n---\nx');
  write(d, 'C.md', '---\nname: C\ntool: gemini\n---\nx');
  const { characters, errors } = loadCharacters(d);
  expect(characters.map((c) => c.name)).toEqual(['Same']);
  expect(errors.map((e) => path.basename(e.file)).sort()).toEqual(['B.md', 'C.md']);
});

test('codex character loads as unsupported', () => {
  const d = tmp();
  write(d, 'Lina.md', '---\nname: Lina\ntool: codex\n---\nx');
  expect(loadCharacters(d).characters[0].unsupported).toBe(true);
});

test('ensureDefaultCharacter writes once and never overwrites', () => {
  const d = tmp();
  ensureDefaultCharacter(d);
  const f = path.join(d, 'Amine.md');
  expect(loadCharacters(d).characters[0].name).toBe('Amine');
  fs.writeFileSync(f, '---\nname: Amine\n---\nedited');
  ensureDefaultCharacter(d);
  expect(fs.readFileSync(f, 'utf8')).toContain('edited');
});
