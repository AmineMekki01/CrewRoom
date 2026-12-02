import fs from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from './asyncQueue';
import type { ModelChoice } from '../../shared/types';

/** How many models Claude Code shows before "More models". */
const MAIN = 5;
/** What Codex agents use when no model is set (spec §24). */
export const CODEX_DEFAULT = 'gpt-reserve';

type ClaudeModel = { value: string; displayName: string; description: string };

/** Claude Code's own list (same names and order as its model picker), with no prompt and no tokens. */
async function sdkModels(configDir?: string): Promise<ClaudeModel[]> {
  const input = new AsyncQueue<never>();
  const q = query({ prompt: input, options: { settingSources: [], persistSession: false, tools: [],
    ...(configDir ? { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } as Record<string, string> } : {}) } });
  try {
    return await Promise.race([q.supportedModels(), new Promise<never>((_, no) => setTimeout(() => no(new Error('model list timed out')), 10_000))]);
  } finally {
    input.end();
    q.close();
  }
}

/** The models Claude Code offers, as it names them; "default" is stored as no model (Claude Code decides). */
export async function claudeModels(list?: () => Promise<ClaudeModel[]>, configDir?: string): Promise<ModelChoice[]> {
  list ??= () => sdkModels(configDir);
  return (await list()).map((m, i) => ({ value: m.value === 'default' ? '' : m.value, name: m.displayName, description: m.description, more: i >= MAIN }));
}

/** The models Codex offers on this login, from its own cache (`models_cache.json`): listed ones first. */
export function codexModels(codexHome: string): ModelChoice[] {
  let models: { slug: string; display_name?: string; description?: string; visibility?: string }[] = [];
  try {
    models = (JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8')) as { models?: typeof models }).models ?? [];
  } catch { /* no cache yet: only the default */ }
  const name = (slug: string) => models.find((m) => m.slug === slug)?.display_name ?? slug;
  const usable = models.filter((m) => !/review/i.test(m.slug));
  return [
    { value: '', name: `Default (${name(CODEX_DEFAULT)})`, description: 'What Crewroom uses for Codex agents', more: false },
    ...usable.filter((m) => m.visibility !== 'hide').map((m) => ({ value: m.slug, name: m.display_name ?? m.slug, description: m.description ?? '', more: false })),
    ...usable.filter((m) => m.visibility === 'hide').map((m) => ({ value: m.slug, name: m.display_name ?? m.slug, description: m.description ?? '', more: true })),
  ];
}

/** The models OpenCode offers on this sign-in (`opencode models`: one provider/model per line), its default first. */
export async function opencodeModels(list: () => Promise<string>): Promise<ModelChoice[]> {
  const ids = (await list()).split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
  if (!ids.length) throw new Error("OpenCode didn't list any models"); // not kept: asked again next time
  return [
    { value: '', name: "OpenCode's default", description: 'What OpenCode picks', more: false },
    ...ids.map((id) => ({ value: id, name: id.slice(id.indexOf('/') + 1), description: id.slice(0, id.indexOf('/')), more: false })),
  ];
}

/**
 * `opencode models` as the agents see it: their own OpenCode home, standalone (never the user's background service,
 * which runs outside any sandbox: spec §30).
 */
export async function agentOpencodeModels(home: string): Promise<ModelChoice[]> {
  const { execFile } = await import('node:child_process');
  const { opencodeBinary, opencodeHomeEnv } = await import('./opencodeSession');
  return opencodeModels(() => new Promise((resolve) => execFile(opencodeBinary(), ['--standalone', 'models'],
    { timeout: 20_000, env: { ...process.env, ...opencodeHomeEnv(home) } }, (_e, out) => resolve(String(out ?? '')))));
}
