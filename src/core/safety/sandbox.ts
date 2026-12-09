import { DEV_HOSTS, PACKAGE_REGISTRIES } from './registries';
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';

const GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const RESET_MODES = new Set(['--hard', '--soft', '--mixed', '--keep', '--merge']);
const HEADISH = /^HEAD([~^]\d*)*$/;
// Environment the hooks and git rely on: an agent must not set, export or unset it.
const PROTECTED_ENV = /\b(CREWROOM_\w*|GIT_CONFIG\w*|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)\b/;

/** Why the git command in `args` (everything after the `git` word) must not run, or null. */
function deniedGitArgs(args: string[]): string | null {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const opt = args[i];
    const value = GLOBAL_WITH_VALUE.has(opt) ? args[i + 1] ?? '' : opt.includes('=') ? opt : '';
    if (opt.startsWith('--config-env') || ((opt === '-c' || opt.startsWith('-c')) && /hookspath/i.test(value || opt))) {
      return 'Overriding git config for hooks is not allowed.';
    }
    i += GLOBAL_WITH_VALUE.has(opt) ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const has = (...f: string[]) => rest.some((a) => f.includes(a));
  if (sub === 'push') return 'Agents never push; Crewroom pushes your branch for you.';
  if (sub === 'update-ref') return 'Changing refs directly is not allowed.';
  if (sub === 'worktree') return 'Crewroom manages worktrees.';
  if (sub === 'branch' && (has('-D', '-f', '--force') || (has('--delete', '-d') && has('--force')))) {
    return 'Force-deleting or moving branches is not allowed.';
  }
  if (sub === 'reset' && rest.some((a) => RESET_MODES.has(a))) {
    const target = rest.find((a) => !a.startsWith('-'));
    if (target && !HEADISH.test(target)) return `Resetting to ${target} is not allowed; reset within your own branch (HEAD, HEAD~n).`;
  }
  if ((sub === 'checkout' && has('-B')) || (sub === 'switch' && has('-C', '--force-create'))) return 'Force-creating branches is not allowed.';
  if ((sub === 'fetch' || sub === 'pull') && (has('--update-head-ok') || rest.some((a) => !a.startsWith('-') && a.includes(':')))) {
    return 'Fetching into local branches is not allowed; fetch without a "src:dst" refspec.';
  }
  if (sub === 'config' && rest.some((a) => /hookspath/i.test(a))) return 'Changing git hooks is not allowed.';
  return null;
}

/**
 * Why a shell line must not run (spec §12: agents never push or move refs they don't own), or null.
 * Best effort and deliberately strict: it finds `git` anywhere in the line (after env/command/sh -c, a full path or
 * a parenthesis). A false alarm only denies. The sandbox is the real boundary; this catches honest mistakes early.
 */
export function deniedGitCommand(command: string): string | null {
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    if (PROTECTED_ENV.test(segment) && /(^|[\s(])(unset|export|env)\b|\b[A-Z_]+=/.test(segment)) {
      return "Changing Crewroom's or git's environment is not allowed.";
    }
    const words = segment.replace(/[()`$]/g, ' ').trim().split(/\s+/).map((w) => w.replace(/^['"]+|['"]+$/g, '')).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      if (words[i] !== 'git' && !words[i].endsWith('/git')) continue;
      const reason = deniedGitArgs(words.slice(i + 1));
      if (reason) return reason;
    }
  }
  return null;
}

/**
 * Claude Code sandbox for a dev. It may write its worktree, its scratch folder, package caches and the parts of the
 * shared .git a commit or rebase on its own branch needs. The user's branches (every local branch outside swarm/),
 * the main checkout's HEAD and index, tags, packed refs, config and hooks are denied.
 */
export function devSandbox(o: { worktree: string; gitDir: string; worktreeGitDir: string; tmpDir: string; userBranches: string[]; noRefs?: boolean; agentCache?: string; /** Websites it may reach (default: package registries and known dev sites). */ hosts?: string[] }): SandboxSettings {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    // Package registries, plus Playwright's browser downloads (devs set up and run browser tests, spec §21).
    network: {
      allowedDomains: o.hosts ?? [...PACKAGE_REGISTRIES, ...DEV_HOSTS],
      allowLocalBinding: true,
    },
    filesystem: {
      allowWrite: [
        // Agents get their own npm/Playwright cache: ~/.npm holds code Crewroom itself runs (npx), so it stays read-only.
        o.worktree, o.tmpDir, '~/.cache', ...(o.agentCache ? [o.agentCache] : []),
        `${o.gitDir}/objects`, `${o.gitDir}/logs`, o.worktreeGitDir, ...(o.noRefs ? [] : [`${o.gitDir}/refs/heads/swarm`]),
      ],
      // Claude Code makes a worktree's main .git writable on its own (git needs it), so allow-lists can't protect
      // the user's branches; explicit denies do (deny wins; verified live).
      denyWrite: [
        `${o.gitDir}/hooks`, `${o.gitDir}/config`, `${o.gitDir}/packed-refs`, `${o.gitDir}/refs/tags`,
        `${o.gitDir}/HEAD`, `${o.gitDir}/index`, ...o.userBranches.map((b) => `${o.gitDir}/refs/heads/${b}`),
        ...(o.noRefs ? [`${o.gitDir}/refs`] : []), // QA never commits: no branch of anyone's is writable
      ],
    },
  };
}

/**
 * Sandbox for a reviewer: it works in its own copy of the branch (so it can run tests and builds), but never writes the
 * dev's worktree or the shared git data (refs, hooks, config), which the app later uses outside any sandbox.
 */
/** One sandbox for a session that works in several repos at once: everything each one allows and denies. */
export function joinSandboxes(all: SandboxSettings[]): SandboxSettings {
  const list = (pick: (s: SandboxSettings) => string[] | undefined) => [...new Set(all.flatMap((s) => pick(s) ?? []))];
  return { ...all[0], filesystem: { ...all[0].filesystem, allowWrite: list((s) => s.filesystem?.allowWrite), denyWrite: list((s) => s.filesystem?.denyWrite) } };
}

export function reviewSandbox(o: { worktree: string; ownCopy: string; ownGitDir: string; tmpDir: string; gitDir: string; devGitDir: string; agentCache?: string }): SandboxSettings {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: [] },
    filesystem: {
      // Its own copy (tests, builds) and scratch folder; never the dev's worktree.
      allowWrite: [o.tmpDir, o.ownCopy, o.ownGitDir, ...(o.agentCache ? [o.agentCache] : [])],
      // Claude Code makes the cwd and its repo's .git writable on its own: deny the whole shared git data explicitly,
      // since the app later runs .git/hooks and .git/config outside any sandbox.
      denyWrite: [
        o.worktree, o.devGitDir, `${o.gitDir}/objects`, `${o.gitDir}/hooks`, `${o.gitDir}/config`, `${o.gitDir}/HEAD`, `${o.gitDir}/index`,
        `${o.gitDir}/packed-refs`, `${o.gitDir}/refs`, `${o.gitDir}/info`,
      ],
    },
  };
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * Why a file tool or shell line must not run, or null: git commands that touch others' refs (deniedGitCommand) and
 * writes into folders the agent may only read (its ticket's proof).
 */
export function toolGuard(o: { readOnly?: string[]; why?: string } = {}) {
  return (tool: string, input: Record<string, unknown>): string | null => {
    if (tool === 'Bash') return deniedGitCommand(String(input.command ?? ''));
    const file = String(input.file_path ?? input.notebook_path ?? '');
    if (WRITE_TOOLS.has(tool) && file && (o.readOnly ?? []).some((d) => file === d || file.startsWith(d + '/'))) {
      return `${file} is read-only for you (${o.why ?? "the ticket's proof"}).`;
    }
    return null;
  };
}

/**
 * Sandbox for roles that only read (lead, designer, chats, meetings, helpers): their shell commands run without a
 * question, can write only a scratch folder and can't reach the network. Claude Code makes the working folder
 * writable on its own, so the project (the user's own checkout, or a ticket's worktree) is denied explicitly.
 */
export function readOnlySandbox(o: { tmpDir: string; deny: string[] }): SandboxSettings {
  return {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: [] },
    filesystem: { allowWrite: [o.tmpDir], denyWrite: o.deny },
  };
}
