import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { Character, CharacterError, Tool } from '../shared/types';

const TOOLS: Tool[] = ['claude-code', 'codex', 'opencode'];

const DEFAULT_AMINE = `---
name: Amine
tool: claude-code
model: sonnet
roles: [dev]
---
Amine is a careful full-stack dev. Explains what they are about to do in one line, keeps changes small,
runs the tests before saying something is done.
`;

function parseFile(file: string): Character {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error('missing --- front matter --- header');
  const meta = (parse(m[1]) ?? {}) as Record<string, unknown>;
  if (typeof meta.name !== 'string' || !meta.name.trim()) throw new Error('`name` is required');
  const tool = (meta.tool ?? 'claude-code') as Tool;
  if (!TOOLS.includes(tool)) throw new Error(`unknown tool "${tool}" (use ${TOOLS.join(', ')})`);
  return {
    name: meta.name.trim(),
    tool,
    model: meta.model == null ? undefined : String(meta.model),
    account: meta.account == null ? undefined : String(meta.account),
    roles: Array.isArray(meta.roles) ? meta.roles.map(String) : ['dev'],
    personality: m[2].trim(),
    file,
    unsupported: tool !== 'claude-code',
  };
}

export function loadCharacters(dir: string): { characters: Character[]; errors: CharacterError[] } {
  const characters: Character[] = [];
  const errors: CharacterError[] = [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const c = parseFile(file);
      if (characters.some((x) => x.name === c.name)) throw new Error(`duplicate name "${c.name}"`);
      characters.push(c);
    } catch (e) {
      errors.push({ file, message: (e as Error).message });
    }
  }
  return { characters, errors };
}

export function ensureDefaultCharacter(dir: string): void {
  if (fs.readdirSync(dir).some((f) => f.endsWith('.md'))) return;
  fs.writeFileSync(path.join(dir, 'Amine.md'), DEFAULT_AMINE);
}
