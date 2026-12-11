import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Approval, PrCheck, PrComment } from '../../shared/types';

/** Runs a command and returns stdout; rejects with stderr in the message. */
export type Exec = (cmd: string, args: string[], cwd: string) => Promise<string>;

/** head: the PR's last commit. checks: its CI checks (left out when GitHub wasn't asked). review: the approval the repo's rules ask for, where they do. */
export interface PrState { state: 'OPEN' | 'MERGED' | 'CLOSED'; mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; head?: string; checks?: PrCheck[]; review?: Approval }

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
  /** The end of what a failed check printed, from its link ('' when there is none to get: only GitHub Actions jobs have one). */
  checkLog(projectPath: string, link: string): Promise<string>;
  /** What people wrote on the PR that nobody answered yet: comments on lines, and reviews' own text. Not Crewroom's own. */
  prComments(projectPath: string, repo: string, pr: number): Promise<PrComment[]>;
  /** Answers one of them: in its thread, or under the PR (quoting it) for a review's own text. */
  reply(projectPath: string, repo: string, pr: number, to: PrComment, text: string): Promise<void>;
}

// Agents post as the user, so the author can't tell Crewroom's words from the user's own: Crewroom's carry a hidden mark.
const MARK = '<!-- crewroom -->';
/** Crewroom's own text: marked, or a verdict from before the mark existed. */
const ours = (body: string | null | undefined) => !!body && (body.includes('<!-- crewroom') || /^.{1,40} by [^\n]+: (✅ approved|❌ changes needed)/.test(body));
const COMMENTS = `query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){
reviewThreads(first:100){nodes{isResolved comments(first:100){nodes{databaseId body path line originalLine state authorAssociation author{login __typename} pullRequestReview{body}}}}}
reviews(first:100){nodes{databaseId body state authorAssociation author{login __typename}}}
comments(last:100){nodes{body}}}}}`;
type Said = { databaseId: number; body: string; path?: string; line?: number | null; originalLine?: number | null; state: string; authorAssociation: string; author: { login: string; __typename: string } | null; pullRequestReview?: { body: string } | null };
/** A PR's threads, reviews and comments as what is left to answer. */
export function toComments(pull: { reviewThreads: { nodes: { isResolved: boolean; comments: { nodes: Said[] } }[] }; reviews: { nodes: Said[] }; comments: { nodes: { body: string }[] } }): PrComment[] {
  // Only people who can push to the repo: on a public one anybody can comment, and what is kept here is handed to an agent.
  const human = (c: Said) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.authorAssociation) && c.author?.__typename !== 'Bot' && !ours(c.body) && !ours(c.pullRequestReview?.body);
  // A thread waits for an answer when the last word in it is a person's. A draft only its author sees is not said yet.
  const lines = pull.reviewThreads.nodes.flatMap((t): PrComment[] => {
    const said = t.comments.nodes.filter((c) => c.state !== 'PENDING');
    const last = said.at(-1);
    if (t.isResolved || !last || !human(last)) return [];
    const line = said[0].line ?? said[0].originalLine;
    return [{ id: said[0].databaseId, by: last.author?.login ?? 'someone', text: last.body, file: said[0].path, ...(line ? { line } : {}) }];
  });
  // A review's own text has no thread: Crewroom's answer under the PR names the review.
  const answered = pull.comments.nodes.map((c) => c.body).join('\n');
  const reviews = pull.reviews.nodes.filter((r) => ['CHANGES_REQUESTED', 'COMMENTED'].includes(r.state) && r.body.trim() && human(r) && !answered.includes(`<!-- crewroom:re:${r.databaseId} -->`))
    .map((r): PrComment => ({ id: r.databaseId, by: r.author?.login ?? 'someone', text: r.body, review: true }));
  return [...reviews, ...lines];
}

const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE'];
// Skipped or cancelled says nothing about the change (a newer push cancels the older run).
const NO_RESULT = ['NEUTRAL', 'SKIPPED', 'STALE', 'CANCELLED'];
/** GitHub's statusCheckRollup (check runs and commit statuses) as checks that passed, failed or are still running. */
export function toChecks(rollup: Record<string, string>[] | null | undefined): PrCheck[] {
  return (rollup ?? []).flatMap((c) => {
    const result = c.__typename === 'StatusContext' ? c.state : c.status === 'COMPLETED' ? c.conclusion : 'PENDING';
    if (NO_RESULT.includes(result)) return [];
    return [{ name: c.name ?? c.context, state: result === 'SUCCESS' ? 'pass' as const : FAILED.includes(result) ? 'fail' as const : 'pending' as const, link: c.detailsUrl || c.targetUrl || null }];
  });
}
const LOG_LINES = 60;
/** The last lines of `gh run view --log-failed`, without the job, step and time that start each one. */
export const tidyLog = (out: string): string =>
  out.replace(/\uFEFF|\x1b\[[\d;]*m/g, '').trimEnd().split('\n').slice(-LOG_LINES).map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^\S*\d{4}-\d\d-\d\dT[\d:.]+Z /, '')).join('\n').slice(-6000);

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
      const j = JSON.parse(await gh(p, 'pr', 'view', String(pr), '--json', 'state,mergeable,headRefOid,statusCheckRollup,reviewDecision'));
      const review = ({ REVIEW_REQUIRED: 'needed', APPROVED: 'approved', CHANGES_REQUESTED: 'changes' } as Record<string, Approval>)[j.reviewDecision];
      return { state: j.state, mergeable: j.mergeable, head: j.headRefOid, checks: toChecks(j.statusCheckRollup), ...(review ? { review } : {}) };
    },
    mergePr: async (p, pr) => void (await gh(p, 'pr', 'merge', String(pr), '--merge')),
    checkLog: async (p, link) => {
      const m = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(link);
      return m ? tidyLog(await gh(p, 'run', 'view', ...(m[2] ? ['--job', m[2]] : [m[1]]), '--log-failed')) : '';
    },
    review: async (p, repo, pr, r) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-review-'));
      const file = path.join(dir, 'review.json');
      fs.writeFileSync(file, JSON.stringify({ body: `${r.body}\n${MARK}`, event: 'COMMENT', comments: r.comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: `${c.body}\n${MARK}` })) }));
      try {
        await gh(p, 'api', '--method', 'POST', `repos/${repo}/pulls/${pr}/reviews`, '--input', file);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    prComments: async (p, repo, pr) => {
      const [owner, name] = repo.split('/');
      return toComments(JSON.parse(await gh(p, 'api', 'graphql', '-f', `query=${COMMENTS}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `pr=${pr}`)).data.repository.pullRequest);
    },
    // -f sends the text as it is (-F would read a file for a value starting with @).
    reply: async (p, repo, pr, to, text) => void (await (to.review
      ? gh(p, 'pr', 'comment', String(pr), '--body', `${to.text.trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n${text}\n<!-- crewroom:re:${to.id} -->`)
      : gh(p, 'api', '--method', 'POST', `repos/${repo}/pulls/${pr}/comments/${to.id}/replies`, '-f', `body=${text}\n${MARK}`))),
    editPr: async (p, pr, body, title) => void (await gh(p, 'pr', 'edit', String(pr), '--body', body, ...(title ? ['--title', title] : []))),
    closePr: async (p, pr, comment) => void (await gh(p, 'pr', 'close', String(pr), '--delete-branch', '--comment', comment)),
  };
}
