import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCharacters, ensureDefaultCharacter, chiefOf } from '../src/core/crew/characters';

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

test('opencode characters run since Stage 5c', () => {
  const d = tmp();
  write(d, 'Lina.md', '---\nname: Lina\ntool: opencode\n---\nx');
  expect(loadCharacters(d).characters[0]).toMatchObject({ tool: 'opencode', unsupported: false });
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

describe('characters from the app', async () => {
  const { saveCharacter, deleteCharacter, loadCharacters: load } = await import('../src/core/crew/characters');
  const dirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'chars-app-'));

  test('a character saved in the app loads back the same', () => {
    const dir = dirOf();
    saveCharacter(dir, { name: 'Sara', model: 'opus', roles: ['reviewer', 'qa'], personality: 'Sara reads every line.', account: 2 });
    const [c] = load(dir).characters;
    expect(c).toMatchObject({ name: 'Sara', tool: 'claude-code', model: 'opus', roles: ['reviewer', 'qa'], personality: 'Sara reads every line.', account: '2' });
    expect(c.file).toBe(path.join(dir, 'Sara.md'));
    saveCharacter(dir, { name: 'Sara', roles: ['reviewer'], personality: 'Sara is strict.' }, 'Sara');
    expect(load(dir).characters[0]).toMatchObject({ model: undefined, roles: ['reviewer'], personality: 'Sara is strict.', account: undefined });
  });

  test('invalid characters are refused with a clear message', () => {
    const dir = dirOf();
    saveCharacter(dir, { name: 'Sara', roles: ['dev'], personality: 'x' });
    const bad: [object, string][] = [
      [{ name: ' ', roles: ['dev'], personality: 'x' }, 'Give the character a name.'],
      [{ name: 'Sa/ra', roles: ['dev'], personality: 'x' }, 'Use letters, digits, spaces, - or _ in the name.'],
      [{ name: 'sara', roles: ['dev'], personality: 'x' }, 'There is already a character called Sara.'],
      [{ name: 'Tom', roles: [], personality: 'x' }, 'Pick at least one role.'],
      [{ name: 'Tom', roles: ['boss'], personality: 'x' }, 'Unknown role "boss" (use lead, dev, reviewer, qa, designer, chief).'],
      [{ name: 'Tom', roles: ['dev'], personality: '  ' }, 'Describe the personality in a line or two.'],
    ];
    for (const [input, msg] of bad) expect(() => saveCharacter(dir, input as any)).toThrow(msg);
  });

  test('only one character can have the chief role', () => {
    const dir = dirOf();
    saveCharacter(dir, { name: 'Sara', roles: ['chief'], personality: 'x' });
    expect(() => saveCharacter(dir, { name: 'Tom', roles: ['dev', 'chief'], personality: 'x' })).toThrow('Sara already has the chief role.');
    saveCharacter(dir, { name: 'Sara', roles: ['chief', 'dev'], personality: 'y' }, 'Sara');
  });

  test("names can't change once created", () => {
    const dir = dirOf();
    saveCharacter(dir, { name: 'Sara', roles: ['dev'], personality: 'x' });
    expect(() => saveCharacter(dir, { name: 'Sarah', roles: ['dev'], personality: 'x' }, 'Sara')).toThrow("A character's name can't change. Create a new character instead.");
  });

  test("a busy character can't be deleted", () => {
    const dir = dirOf();
    saveCharacter(dir, { name: 'Sara', roles: ['dev'], personality: 'x' });
    expect(() => deleteCharacter(dir, 'Sara', true)).toThrow('Sara is working on a ticket. Delete them once their tickets are merged.');
    deleteCharacter(dir, 'Sara', false);
    expect(load(dir).characters).toEqual([]);
  });
});

test('a number-like name stays a name', async () => {
  const { saveCharacter } = await import('../src/core/crew/characters');
  const d = tmp();
  saveCharacter(d, { name: '007', model: 'haiku', roles: ['dev', 'qa'], personality: 'Bond.' });
  expect(fs.readFileSync(path.join(d, '007.md'), 'utf8')).toBe('---\nname: "007"\ntool: claude-code\nmodel: "haiku"\nroles: [dev, qa]\n---\nBond.\n');
  expect(loadCharacters(d).characters[0].name).toBe('007');
});

test('a character can use Codex with Claude as backup and saves back the same', async () => {
  const { saveCharacter } = await import('../src/core/crew/characters');
  const d = tmp();
  saveCharacter(d, { name: 'Lina', tool: 'codex', model: 'gpt-6-luna', roles: ['reviewer'], personality: 'Lina reviews.', backup: 'claude-code', returnToMain: 'asap' });
  const [c] = loadCharacters(d).characters;
  expect(c).toMatchObject({ name: 'Lina', tool: 'codex', model: 'gpt-6-luna', backup: 'claude-code', returnToMain: 'asap', unsupported: false });
  saveCharacter(d, { name: 'Lina', tool: 'codex', roles: ['reviewer'], personality: 'Lina reviews.' }, 'Lina');
  expect(loadCharacters(d).characters[0]).toMatchObject({ backup: undefined, returnToMain: 'ticket-end' });
  write(d, 'Oz.md', '---\nname: Oz\ntool: claude-code\nbackup: opencode\n---\nOz.');
  expect(loadCharacters(d).characters.find((x) => x.name === 'Oz')!.backup).toBe('opencode');
});

test('a chat model is saved and loaded with the character', async () => {
  const { saveCharacter } = await import('../src/core/crew/characters');
  const d = tmp();
  saveCharacter(d, { name: 'Sara', model: 'sonnet', chatModel: 'opus', roles: ['dev'], personality: 'Sara.' });
  expect(loadCharacters(d).characters[0]).toMatchObject({ model: 'sonnet', chatModel: 'opus' });
});

test('a second character with the chief role is an error naming its file; the first keeps it', () => {
  const d = tmp();
  write(d, 'A.md', '---\nname: A\nroles: [chief]\n---\nA.\n');
  write(d, 'B.md', '---\nname: B\nroles: [dev, chief]\n---\nB.\n');
  const { characters, errors } = loadCharacters(d);
  expect(chiefOf(characters)?.name).toBe('A');
  expect(characters.find((c) => c.name === 'B')?.roles).toEqual(['dev']);
  expect(errors).toEqual([{ file: path.join(d, 'B.md'), message: expect.stringContaining('A already has the chief role') }]);
});
