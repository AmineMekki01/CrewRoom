import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { claudeModels, codexModels } from '../src/core/agents/models';

test("Claude Code's own model list, with its names and descriptions, the main ones first", async () => {
  const fake = async () => [
    { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
    { value: 'opus', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
    { value: 'sonnet', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
    { value: 'fable', displayName: 'Fable 5.2', description: 'For your toughest challenges' },
    { value: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
    { value: 'claude-opus-5', displayName: 'Opus 5', description: 'Best for everyday, complex tasks' },
  ];
  const list = await claudeModels(fake);
  expect(list.map((m) => [m.value, m.name, m.more])).toEqual([
    ['', 'Default (recommended)', false], ['opus', 'Opus 5.5', false], ['sonnet', 'Sonnet 5.5', false],
    ['fable', 'Fable 5.2', false], ['haiku', 'Haiku 5.5', false], ['claude-opus-5', 'Opus 5', true],
  ]);
  expect(list[0].description).toBe('Opus 5.5 · Best for everyday, complex tasks');
});

test("Codex's model list from its own cache: listed ones first, and the one agents use by default", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cxm-'));
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-reserve', display_name: 'GPT-Reserve', description: 'Fast and affordable agentic coding model.', visibility: 'hide' },
    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', description: 'Fast and affordable model for easier tasks.', visibility: 'list' },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', description: 'Automatic approval review model for Codex.', visibility: 'hide' },
  ] }));
  expect(codexModels(home).map((m) => [m.value, m.name, m.more])).toEqual([
    ['', 'Default (GPT-Reserve)', false], ['gpt-6-luna', 'GPT-6-Luna', false], ['gpt-reserve', 'GPT-Reserve', true],
  ]);
  expect(codexModels(fs.mkdtempSync(path.join(os.tmpdir(), 'cxm-'))).map((m) => m.value)).toEqual(['']);
});
