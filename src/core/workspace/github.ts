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

/** What Crewroom does on GitHub, or on GitLab (where a PR is a merge request). Only the app pushes and writes there, never the agents. */
export interface GitHub {
  /** The repo's name on its host, and the host when it is a GitLab one. Null: no remote there, or not signed in. */
  repoOf(projectPath: string): Promise<{ repo: string; host: string | null } | null>;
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
  out.replace(/\uFEFF|\x1b\[[\d;]*[A-Za-z]|section_(start|end):\d+:\S*\r?/g, '').trimEnd().split('\n').slice(-LOG_LINES).map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^\S*\d{4}-\d\d-\d\dT[\d:.]+Z /, '')).join('\n').slice(-6000);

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

/** Runs `send` with the body in a file, for a CLI's --input: nothing in the text is read as a flag, a file name or a placeholder. */
async function withJson<T>(body: unknown, send: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-body-'));
  const file = path.join(dir, 'body.json');
  fs.writeFileSync(file, JSON.stringify(body));
  try {
    return await send(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function ghCli(exec: Exec = defaultExec): GitHub {
  const gh = (cwd: string, ...args: string[]) => exec('gh', args, cwd);
  return {
    repoOf: (p) => gh(p, 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner').then((s) => (s.trim() ? { repo: s.trim(), host: null } : null), () => null),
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
    review: async (p, repo, pr, r) => void (await withJson({ body: `${r.body}\n${MARK}`, event: 'COMMENT', comments: r.comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: `${c.body}\n${MARK}` })) },
      (file) => gh(p, 'api', '--method', 'POST', `repos/${repo}/pulls/${pr}/reviews`, '--input', file))),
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

type Job = { name: string; status: string; allow_failure: boolean; web_url?: string };
/** A pipeline's jobs as checks. Cancelled, skipped, manual, or allowed to fail: they say nothing about the change. */
export const toJobChecks = (jobs: Job[]): PrCheck[] => jobs.flatMap((j) => (['canceled', 'skipped', 'manual'].includes(j.status) || (j.status === 'failed' && j.allow_failure) ? []
  : [{ name: j.name, state: j.status === 'success' ? 'pass' as const : j.status === 'failed' ? 'fail' as const : 'pending' as const, link: j.web_url ?? null }]));

type Note = { system: boolean; resolvable: boolean; resolved?: boolean; body: string; author: { username: string }; position?: { new_path?: string; new_line?: number | null; old_line?: number | null } | null };
/**
 * A merge request's discussions as what is left to answer: open threads whose last word is a person's who can push
 * (Developer and up). A plain comment is not a thread, as on GitHub.
 */
export function toThreads(threads: { id: string; notes: Note[] }[], canPush: string[]): PrComment[] {
  return threads.flatMap((t): PrComment[] => {
    const said = t.notes.filter((n) => !n.system);
    const last = said.at(-1);
    if (!last || !said[0].resolvable || said[0].resolved || ours(last.body) || !canPush.includes(last.author.username)) return [];
    const at = said[0].position;
    const line = at?.new_line ?? at?.old_line;
    return [{ id: t.id, by: last.author.username, text: last.body, ...(at?.new_path ? { file: at.new_path } : {}), ...(line ? { line } : {}) }];
  });
}

/**
 * The same on GitLab, through its CLI's `api` command (the REST API: steadier than the CLI's own commands). A PR is a
 * merge request there, checks are the jobs of its pipeline. glab finds the project and the host from the folder's remote.
 */
export function glabCli(exec: Exec = defaultExec): GitHub {
  const P = 'projects/:fullpath';
  const mr = (pr: number) => `${P}/merge_requests/${pr}`;
  const api = async (cwd: string, method: string, endpoint: string, body?: unknown): Promise<any> => {
    const args = ['api', '--method', method, endpoint];
    const out = body === undefined ? await exec('glab', args, cwd) : await withJson(body, (file) => exec('glab', [...args, '--input', file], cwd));
    return out.trim() ? JSON.parse(out) : null;
  };
  return {
    // The host is read from the project's own address: it can sit under a path, and differ from the one git pushes to.
    repoOf: (p) => api(p, 'GET', P).then((j) => ({ repo: j.path_with_namespace as string, host: (j.web_url as string).replace(/^https?:\/\//, '').slice(0, -(j.path_with_namespace.length + 1)) }), () => null),
    createIssue: async (p, title, body) => (await api(p, 'POST', `${P}/issues`, { title, description: body })).iid,
    closeIssue: async (p, issue, comment) => {
      await api(p, 'POST', `${P}/issues/${issue}/notes`, { body: comment });
      await api(p, 'PUT', `${P}/issues/${issue}`, { state_event: 'close' });
    },
    pushBranch: async (p, branch) => void (await exec('git', ['push', '--force-with-lease', '-u', 'origin', branch], p)),
    createPr: async (p, o) => (await api(p, 'POST', `${P}/merge_requests`, { source_branch: o.head, target_branch: o.base, title: o.title, description: o.body })).iid,
    comment: async (p, pr, body) => void (await api(p, 'POST', `${mr(pr)}/notes`, { body })),
    prState: async (p, pr) => {
      const j = await api(p, 'GET', mr(pr));
      const run = j.head_pipeline;
      const jobs = run ? await api(p, 'GET', `projects/${run.project_id}/pipelines/${run.id}/jobs?per_page=100`) : [];
      // ponytail: "approved" is not read (it needs one more request a minute per merge request): a wait that ends just stops showing.
      const review = ({ not_approved: 'needed', requested_changes: 'changes' } as Record<string, Approval>)[j.detailed_merge_status];
      return { state: j.state === 'merged' ? 'MERGED' : j.state === 'closed' ? 'CLOSED' : 'OPEN',
        mergeable: j.has_conflicts ? 'CONFLICTING' : j.detailed_merge_status === 'mergeable' ? 'MERGEABLE' : 'UNKNOWN', head: j.sha, checks: toJobChecks(jobs), ...(review ? { review } : {}) };
    },
    mergePr: async (p, pr) => void (await api(p, 'PUT', `${mr(pr)}/merge`, {})),
    closePr: async (p, pr, comment) => {
      await api(p, 'POST', `${mr(pr)}/notes`, { body: comment });
      const closed = await api(p, 'PUT', mr(pr), { state_event: 'close' });
      if (closed?.source_branch) await api(p, 'DELETE', `${P}/repository/branches/${encodeURIComponent(closed.source_branch)}`);
    },
    editPr: async (p, pr, body, title) => void (await api(p, 'PUT', mr(pr), { description: body, ...(title ? { title } : {}) })),
    review: async (p, _repo, pr, r) => {
      const refs = (await api(p, 'GET', mr(pr))).diff_refs;
      // A line GitLab takes no comment on (outside the diff) is left out: every finding is in the review's text too.
      for (const c of r.comments) {
        await api(p, 'POST', `${mr(pr)}/discussions`, { body: `${c.body}\n${MARK}`, position: { position_type: 'text', ...refs, old_path: c.path, new_path: c.path, new_line: c.line } }).catch(() => undefined);
      }
      await api(p, 'POST', `${mr(pr)}/notes`, { body: `${r.body}\n${MARK}` });
    },
    checkLog: async (p, link) => {
      const m = /\/-\/jobs\/(\d+)/.exec(link);
      return m ? tidyLog(await exec('glab', ['api', '--method', 'GET', `${P}/jobs/${m[1]}/trace`], p)) : '';
    },
    // ponytail: the first 100 threads and 100 members; page through them if a merge request or a project outgrows that.
    prComments: async (p, _repo, pr) => {
      const members: { username: string; access_level: number }[] = await api(p, 'GET', `${P}/members/all?per_page=100`);
      return toThreads(await api(p, 'GET', `${mr(pr)}/discussions?per_page=100`), members.filter((m) => m.access_level >= 30).map((m) => m.username));
    },
    reply: async (p, _repo, pr, to, text) => void (await api(p, 'POST', `${mr(pr)}/discussions/${to.id}/notes`, { body: `${text}\n${MARK}` })),
  };
}

/**
 * GitHub or GitLab for each repo, by where its `origin` points. github.com is GitHub's; any other host is GitLab's when
 * GitLab's CLI can read the project there (asked once per host), else GitHub's CLI as before (GitHub Enterprise).
 */
export function codeHost(exec: Exec = defaultExec): GitHub {
  const hub = ghCli(exec);
  const lab = glabCli(exec);
  const onGitLab = new Map<string, Promise<boolean>>();
  const pick = async (cwd: string): Promise<GitHub> => {
    const host = /^(?:\w+:\/\/)?(?:[^@/]+@)?([^:/]+)/.exec((await exec('git', ['remote', 'get-url', 'origin'], cwd).catch(() => '')).trim())?.[1];
    if (!host || host === 'github.com') return hub;
    if (!onGitLab.has(host)) onGitLab.set(host, lab.repoOf(cwd).then((r) => !!r));
    return (await onGitLab.get(host)) ? lab : hub;
  };
  return Object.fromEntries(Object.keys(hub).map((m) => [m, async (cwd: string, ...rest: unknown[]) => ((await pick(cwd)) as any)[m](cwd, ...rest)])) as unknown as GitHub;
}
