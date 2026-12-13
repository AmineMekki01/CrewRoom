import type { Approval, PrCheck, Project, Repo, Ticket } from './types';

/** The repo a ticket's work happens in. */
export const repoOf = (p: Pick<Project, 'repos'>, t: Pick<Ticket, 'repoId'>): Repo => p.repos.find((r) => r.id === t.repoId) ?? p.repos[0];

/** The repos a ticket changes, in merge order. Nearly always one. */
export const reposOf = (p: Pick<Project, 'repos'>, t: Pick<Ticket, 'parts'>): Repo[] => {
  const repos = t.parts.map((x) => p.repos.find((r) => r.id === x.repoId)).filter((r): r is Repo => !!r);
  return repos.length ? repos : [p.repos[0]];
};

/**
 * Where a repo's checkout sits in one of a ticket's folders (the dev's, the reviewer's, QA's): the folder itself, or
 * one folder per repo, side by side, when the ticket changes several.
 */
export const copyOf = (t: Pick<Ticket, 'parts'>, folder: string, repo: Pick<Repo, 'name'>): string => (t.parts.length > 1 ? `${folder}/${repo.name}` : folder);

/** A ticket's open or merged PRs with their repos, in merge order. */
export const prsOf = (p: Pick<Project, 'repos'>, t: Pick<Ticket, 'parts' | 'pr' | 'repoId'>): { repo: Repo; pr: number; mergedAt: number | null }[] =>
  t.parts.length > 1
    ? t.parts.flatMap((x) => { const repo = p.repos.find((r) => r.id === x.repoId); return repo && x.pr != null ? [{ repo, pr: x.pr, mergedAt: x.mergedAt }] : []; })
    : t.pr != null ? [{ repo: repoOf(p, t), pr: t.pr, mergedAt: t.parts[0]?.mergedAt ?? null }] : [];

/**
 * What Merge does next on a ticket: the PRs it merges now, in order, and the one it stops before. It goes through the
 * first PR that is left (the user just confirmed that one) and stops before any later repo whose merge deploys.
 */
export const mergeStep = (p: Pick<Project, 'repos'>, t: Pick<Ticket, 'parts' | 'pr' | 'repoId'>) => {
  const prs = prsOf(p, t);
  const left = prs.filter((x) => !x.mergedAt);
  const stop = left.findIndex((x, i) => i > 0 && x.repo.mergingDeploys);
  return { prs, left, now: stop < 0 ? left : left.slice(0, stop), stopsAt: stop < 0 ? null : left[stop] };
};

/** A PR's CI checks in a few words, the worst first: failing, then still running, then all passed. Null when it has none. */
export const checksLabel = (checks: PrCheck[] | null | undefined): { state: PrCheck['state']; text: string; title: string; link: string | null } | null => {
  if (!checks?.length) return null;
  const fail = checks.filter((c) => c.state === 'fail');
  const pending = checks.filter((c) => c.state === 'pending');
  const names = (cs: PrCheck[]) => cs.map((c) => c.name).join(', ');
  if (fail.length) return { state: 'fail', text: `✗ ${fail.length} failing`, title: `Failing: ${names(fail)}`, link: fail[0].link };
  if (pending.length) return { state: 'pending', text: 'checks running', title: `Still running: ${names(pending)}`, link: pending[0].link };
  return { state: 'pass', text: '✓ checks', title: `Passed: ${names(checks)}`, link: null };
};
/** The same for a whole ticket: the checks of every PR of it that isn't merged. */
export const ticketChecks = (t: Pick<Ticket, 'parts'>) => checksLabel(t.parts.filter((x) => x.pr != null && !x.mergedAt).flatMap((x) => x.checks ?? []));

/** A screenshot proves the change: only for something people open, that Crewroom can start. */
export const wantsProof = (r: Repo): boolean => r.kind === 'app' && !!r.startCommand;
/** QA runs it: an app or a service. A library or a config repo has nothing to run. */
export const needsQa = (r: Repo): boolean => r.kind === 'app' || r.kind === 'service';

/** The repo of a ticket that gets started and looked at: its app, else its first with a Start command, else its first. */
export const appRepoOf = (p: Pick<Project, 'repos'>, t: Pick<Ticket, 'parts'>): Repo => {
  const repos = reposOf(p, t);
  return repos.find(wantsProof) ?? repos.find((r) => r.startCommand) ?? repos[0];
};
/** The comments on the ticket's PRs its dev was sent to answer, numbered as the dev was given them. */
export const commentsOf = (t: Pick<Ticket, 'parts'>) => t.parts.filter((x) => x.pr != null && !x.mergedAt)
  .flatMap((x) => (x.comments ?? []).map((c) => ({ ...c, repoId: x.repoId, pr: x.pr! }))).map((c, i) => ({ ...c, n: i + 1 }));
/** What GitHub says of teammates' approval of the ticket's PRs still to merge, the worst first. Null where none is asked for. */
export const approvalOf = (t: Pick<Ticket, 'parts'>): Approval | null => {
  const all = t.parts.filter((x) => x.pr != null && !x.mergedAt).map((x) => x.approval);
  return (['changes', 'needed', 'approved'] as const).find((a) => all.includes(a)) ?? null;
};
/** Passed review and QA here, and GitHub still wants a teammate's approval: nothing is left for the user to do but wait. */
export const waitsForTeammate = (t: Pick<Ticket, 'parts' | 'status'>): boolean => t.status === 'ready_to_merge' && ['changes', 'needed'].includes(approvalOf(t) ?? '');

type Hosted = Pick<Repo, 'githubRepo' | 'host'>;
/** Where a repo's PRs are: GitHub, or GitLab (where a PR is a merge request, written !7). */
export const hostName = (r: Pick<Repo, 'host'>) => (r.host ? 'GitLab' : 'GitHub');
export const prWord = (r: Pick<Repo, 'host'>) => (r.host ? 'MR !' : 'PR #');
/** The repo's own page on GitHub or GitLab. */
export const repoUrl = (r: Hosted) => `https://${r.host ?? 'github.com'}/${r.githubRepo}`;
export const prUrl = (r: Hosted, pr: number) => `${repoUrl(r)}${r.host ? '/-/merge_requests/' : '/pull/'}${pr}`;
export const issueUrl = (r: Hosted, issue: number) => `${repoUrl(r)}${r.host ? '/-' : ''}/issues/${issue}`;
/** A PR named from another repo's text. */
export const prRef = (r: Hosted, pr: number) => `${r.githubRepo}${r.host ? '!' : '#'}${pr}`;
/** A file on a branch, as a link that shows the file itself. */
export const rawUrl = (r: Hosted, branch: string, file: string) => {
  const f = file.split('/').map(encodeURIComponent).join('/'); // a name with spaces, # or ? stays one link
  return r.host ? `${repoUrl(r)}/-/raw/${branch}/${f}` : `${repoUrl(r)}/blob/${branch}/${f}?raw=true`;
};
