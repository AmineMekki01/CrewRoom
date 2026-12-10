import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** Runs a command and returns stdout; rejects with stderr in the message. */
export type Exec = (cmd: string, args: string[], cwd: string) => Promise<string>;

export interface PrState { state: 'OPEN' | 'MERGED' | 'CLOSED'; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' }

/** What Crewroom does on GitHub. Only the app pushes and writes there, never the agents. */
export interface GitHub {
  repoOf(projectPath: string): Promise<string | null>;
  createIssue(projectPath: string, title: string, body: string): Promise<number>;
  closeIssue(projectPath: string, issue: number, comment: string): Promise<void>;
  pushBranch(projectPath: string, branch: string): Promise<void>;
  createPr(projectPath: string, o: { head: string; base: string; title: string; body: string }): Promise<number>;
  comment(projectPath: string, pr: number, body: string): Promise<void>;
  prState(projectPath: string, pr: number): Promise<PrState>;
  mergePr(projectPath: string, pr: number): Promise<void>;
  closePr(projectPath: string, pr: number, comment: string): Promise<void>;
  editPr(projectPath: string, pr: number, body: string, title?: string): Promise<void>;
  /** A GitHub review (event COMMENT: agents push as the user, who can't approve their own PR) with line comments. */
  review(projectPath: string, repo: string, pr: number, r: { body: string; comments: { path: string; line: number; body: string }[] }): Promise<void>;
}

const run = promisify(execFile);

/**
 * Runs gh/git for the app. A hung call (network drop, a credential prompt) is killed after `timeoutMs`, so it can't hold
 * a project's git lock forever. CREWROOM_APP lets the app's own pushes through the guard hooks.
 */
export function makeExec(timeoutMs = 120_000): Exec {
  return async (cmd, args, cwd) => {
    try {
      return (await run(cmd, args, {
        cwd, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, CREWROOM_APP: '1', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
      })).stdout;
    } catch (e) {
      const err = e as Error & { stderr?: string; killed?: boolean; signal?: string };
      if (err.killed || err.signal === 'SIGKILL') throw new Error(`${cmd} ${args[0]} took too long and was stopped (over ${Math.round(timeoutMs / 1000)} s).`);
      throw new Error((err.stderr || err.message).trim().split('\n').slice(-3).join(' '));
    }
  };
}
const defaultExec = makeExec();

/** The number at the end of an issue or PR URL, as printed by `gh issue/pr create`. */
export function numberFromUrl(url: string): number {
  const m = /\/(\d+)\s*$/.exec(url.trim());
  if (!m) throw new Error(`Unexpected GitHub output: ${url.trim().slice(0, 200)}`);
  return Number(m[1]);
}

export function ghCli(exec: Exec = defaultExec): GitHub {
  const gh = (cwd: string, ...args: string[]) => exec('gh', args, cwd);
  return {
    repoOf: (p) => gh(p, 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner').then((s) => s.trim() || null, () => null),
    createIssue: async (p, title, body) => numberFromUrl(await gh(p, 'issue', 'create', '--title', title, '--body', body)),
    closeIssue: async (p, issue, comment) => void (await gh(p, 'issue', 'close', String(issue), '--comment', comment)),
    pushBranch: async (p, branch) => void (await exec('git', ['push', '--force-with-lease', '-u', 'origin', branch], p)),
    createPr: async (p, o) => numberFromUrl(await gh(p, 'pr', 'create', '--head', o.head, '--base', o.base, '--title', o.title, '--body', o.body)),
    comment: async (p, pr, body) => void (await gh(p, 'pr', 'comment', String(pr), '--body', body)),
    prState: async (p, pr) => {
      const j = JSON.parse(await gh(p, 'pr', 'view', String(pr), '--json', 'state,mergeable'));
      return { state: j.state, mergeable: j.mergeable };
    },
    mergePr: async (p, pr) => void (await gh(p, 'pr', 'merge', String(pr), '--merge')),
    review: async (p, repo, pr, r) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-review-'));
      const file = path.join(dir, 'review.json');
      fs.writeFileSync(file, JSON.stringify({ body: r.body, event: 'COMMENT', comments: r.comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body })) }));
      try {
        await gh(p, 'api', '--method', 'POST', `repos/${repo}/pulls/${pr}/reviews`, '--input', file);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    editPr: async (p, pr, body, title) => void (await gh(p, 'pr', 'edit', String(pr), '--body', body, ...(title ? ['--title', title] : []))),
    closePr: async (p, pr, comment) => void (await gh(p, 'pr', 'close', String(pr), '--delete-branch', '--comment', comment)),
  };
}
