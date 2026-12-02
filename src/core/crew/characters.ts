import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { Character, CharacterError, Tool, Provider } from '../../shared/types';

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
    unsupported: false,
    backup: meta.backup === 'codex' || meta.backup === 'claude-code' || meta.backup === 'opencode' ? meta.backup : undefined,
    returnToMain: meta.return_to_main === 'asap' ? 'asap' : 'ticket-end',
    chatModel: meta.chat_model == null ? undefined : String(meta.chat_model),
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
      const chief = chiefOf(characters);
      if (chief && c.roles.includes('chief')) {
        c.roles = c.roles.filter((r) => r !== 'chief');
        errors.push({ file, message: `${chief.name} already has the chief role; only one character can have it.` });
      }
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

const ROLES = ['lead', 'dev', 'reviewer', 'qa', 'designer', 'chief'];

/** The one character who knows every project (spec 2026-12-02). */
export const chiefOf = (characters: Character[]): Character | undefined => characters.find((c) => c.roles.includes('chief'));

/** A character as edited in Settings (spec §23). */
export interface CharacterInput {
  name: string; tool?: Provider; model?: string; chatModel?: string; roles: string[]; personality: string; account?: number | null;
  backup?: Provider | null; returnToMain?: 'ticket-end' | 'asap';
}

/**
 * Writes a character file from the Settings form. Files stay the source of truth, so hand-edited ones keep
 * working. The name can't change once created: sessions, tickets and memory refer to characters by name.
 */
export function saveCharacter(dir: string, c: CharacterInput, originalName?: string): Character {
  const name = c.name.trim();
  if (!name) throw new Error('Give the character a name.');
  if (!/^[\p{L}\p{N} _-]+$/u.test(name)) throw new Error('Use letters, digits, spaces, - or _ in the name.');
  if (originalName != null && originalName !== name) throw new Error("A character's name can't change. Create a new character instead.");
  const { characters } = loadCharacters(dir);
  const same = characters.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (same && same.name !== originalName) throw new Error(`There is already a character called ${same.name}.`);
  if (!c.roles.length) throw new Error('Pick at least one role.');
  const wrong = c.roles.find((r) => !ROLES.includes(r));
  if (wrong) throw new Error(`Unknown role "${wrong}" (use ${ROLES.join(', ')}).`);
  const chief = chiefOf(characters);
  if (c.roles.includes('chief') && chief && chief.name !== originalName) throw new Error(`${chief.name} already has the chief role.`);
  if (!c.personality.trim()) throw new Error('Describe the personality in a line or two.');
  const file = same?.file ?? path.join(dir, `${name}.md`);
  // Written by hand to stay readable; the name is quoted so "007" stays a name, not a number.
  const tool: Provider = c.tool === 'codex' || c.tool === 'opencode' ? c.tool : 'claude-code';
  const backup = c.backup && c.backup !== tool ? c.backup : null;
  const header = [`name: ${JSON.stringify(name)}`, `tool: ${tool}`, ...(c.model ? [`model: ${JSON.stringify(c.model)}`] : []),
    ...(c.chatModel ? [`chat_model: ${JSON.stringify(c.chatModel)}`] : []), `roles: [${c.roles.join(', ')}]`, ...(c.account != null ? [`account: "${c.account}"`] : []),
    ...(backup ? [`backup: ${backup}`] : []), ...(backup && c.returnToMain === 'asap' ? ['return_to_main: asap'] : [])];
  fs.writeFileSync(file, `---\n${header.join('\n')}\n---\n${c.personality.trim()}\n`);
  return parseFile(file);
}

/** Removes a character's file; refused while they work on a ticket that isn't merged. */
export function deleteCharacter(dir: string, name: string, busy: boolean): void {
  if (busy) throw new Error(`${name} is working on a ticket. Delete them once their tickets are merged.`);
  const c = loadCharacters(dir).characters.find((x) => x.name === name);
  if (c) fs.rmSync(c.file);
}
