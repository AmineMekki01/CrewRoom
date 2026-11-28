import os from 'node:os';
import path from 'node:path';
import { isSecretPath, realPath } from './secrets';

export type RuleKind = 'host' | 'read';
export interface RuleDraft { kind: RuleKind; value: string; label: string }

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
const NET_TOOLS = new Set(['SandboxNetworkAccess', 'WebFetch']);

/**
 * The rule an "Always" answer to this request would make, or null when none should: a website (reach it) or a folder
 * (read files in it). Shell commands, writes and secrets never become rules.
 */
export function ruleFor(toolName: string, input: Record<string, unknown>): RuleDraft | null {
  if (NET_TOOLS.has(toolName)) {
    let host = typeof input.host === 'string' ? input.host : '';
    if (!host && typeof input.url === 'string') { try { host = new URL(input.url).hostname; } catch { /* not a URL */ } }
    host = host.toLowerCase().replace(/:\d+$/, '');
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? { kind: 'host', value: host, label: `reach ${host}` } : null;
  }
  if (READ_TOOLS.has(toolName)) {
    const p = String(input.file_path ?? input.path ?? '');
    if (!path.isAbsolute(p) || isSecretPath(p)) return null;
    // The real folder (no "..", links followed), so a rule never reaches past it.
    const dir = realPath(toolName === 'Read' ? path.dirname(p) : p);
    if (tooBroad(dir)) return null;
    return { kind: 'read', value: dir, label: `read files in ${dir}` };
  }
  return null;
}

/** Folders too wide to allow reading as a whole: the disk, /Users, a volume, the home folder or anything above it. */
function tooBroad(dir: string): boolean {
  if (dir === path.parse(dir).root) return true;
  if (['/Users', '/Volumes', '/private', '/System', '/Library', '/Applications'].includes(dir)) return true;
  if (path.dirname(dir) === '/Volumes') return true; // a whole disk
  const home = realPath(os.homedir());
  return home === dir || home.startsWith(dir + path.sep);
}

/** Whether a stored rule covers this request. */
export function covers(rule: { kind: RuleKind; value: string }, draft: RuleDraft): boolean {
  if (rule.kind !== draft.kind) return false;
  return rule.kind === 'host' ? rule.value === draft.value : draft.value === rule.value || draft.value.startsWith(rule.value + path.sep);
}
