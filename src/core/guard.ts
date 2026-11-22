import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';

const GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const RESET_MODES = new Set(['--hard', '--soft', '--mixed', '--keep', '--merge']);
const HEADISH = /^HEAD([~^]\d*)*$/;

/**
 * Why a shell line must not run (spec §12: agents never push or move refs they don't own), or null.
 * Best effort: splits on && || ; | and newlines and looks at each `git` segment. A false alarm only denies.
 */
export function deniedGitCommand(command: string): string | null {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const words = segment.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, '')).filter(Boolean);
    while (words.length && /^\w+=/.test(words[0])) words.shift(); // FOO=bar git …
    if (words[0] !== 'git') continue;
    let i = 1;
    while (i < words.length && words[i].startsWith('-')) i += GLOBAL_WITH_VALUE.has(words[i]) ? 2 : 1;
    const sub = words[i];
    const args = words.slice(i + 1);
    const has = (...f: string[]) => args.some((a) => f.includes(a));
    if (sub === 'push') return 'Agents never push; Crewroom pushes your branch for you.';
    if (sub === 'update-ref') return 'Changing refs directly is not allowed.';
    if (sub === 'worktree') return 'Crewroom manages worktrees.';
    if (sub === 'branch' && (has('-D', '-f', '--force') || (has('--delete', '-d') && has('--force')))) {
      return 'Force-deleting or moving branches is not allowed.';
    }
    if (sub === 'reset' && args.some((a) => RESET_MODES.has(a))) {
      const target = args.find((a) => !a.startsWith('-'));
      if (target && !HEADISH.test(target)) return `Resetting to ${target} is not allowed; reset within your own branch (HEAD, HEAD~n).`;
    }
    if ((sub === 'checkout' && has('-B')) || (sub === 'switch' && has('-C', '--force-create'))) {
      return 'Force-creating branches is not allowed.';
    }
    if (sub === 'config' && args.some((a) => a.toLowerCase() === 'core.hookspath')) return 'Changing git hooks is not allowed.';
  }
  return null;
}

/** Claude Code sandbox for a dev: writes only in its worktree, its scratch folder, the shared .git (minus hooks) and package caches. */
export function devSandbox(o: { worktree: string; gitDir: string; tmpDir: string }): SandboxSettings {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: ['registry.npmjs.org', '*.npmjs.org', 'registry.yarnpkg.com'], allowLocalBinding: true },
    filesystem: { allowWrite: [o.worktree, o.tmpDir, o.gitDir, '~/.npm', '~/.cache'], denyWrite: [`${o.gitDir}/hooks`] },
  };
}
