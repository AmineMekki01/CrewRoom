import fs from 'node:fs';
import path from 'node:path';
import { branchStatus, createDetachedWorktree, fetchBranch, shareNodeModules, pullFastForward, removeWorktree } from '../workspace/git';
import { consoleErrorLines, consoleErrorsWithSteps, evidenceDir, listProof, proofMarkdown, publishProof, shortenVideos, sweepProof, type Proof } from '../workspace/evidence';
import type { Team } from './team';
import { LARGE_CHANGE, packagesNote, sizeText } from '../../shared/review';
import type { ConsoleError, CriterionCheck, Handin, Project, Repo, ScenarioResult, Ticket, Verdict } from '../../shared/types';
import { appRepoOf, copyOf, needsQa, prsOf, repoOf, reposOf, wantsProof } from '../../shared/repos';

export const FAILURE_LIMIT = 3;
export const QA_PORT_OFFSET = 5;

/** What the dev reports when its work is ready for review. */
export type DevDone = Handin;

export interface VerdictFrom { sessionId: number; character: string; role: 'reviewer' | 'qa' }
export interface Finding { severity: 'blocking' | 'should_fix' | 'nit'; file?: string; line?: number; text: string }

/**
 * A verdict. A reviewer gives summary + findings (+ questions): it's "changes needed" exactly when a finding is
 * blocking. The older form (ok + notes) still works.
 */
export interface VerdictInput {
  ok?: boolean; notes?: string; scenarios?: { passed: number; total: number };
  summary?: string; findings?: Finding[]; questions?: string[];
  /** QA: the test plan's scenarios and their results, and what was skipped. */
  results?: ScenarioResult[]; skipped?: { name: string; reason: string }[];
  /** Spec §28: checks the acceptance criteria need that couldn't be run, even with run_tests, each with why. */
  unverified?: string[];
  /** Reviewer: each acceptance criterion, met or not, with what proves it. An unmet one counts as blocking. */
  criteria?: CriterionCheck[];
}

/** Spec §21 QA: verdict + count, one line of summary, failures with steps, passes, skipped, proof. */
export function qaBody(name: string, ok: boolean, summary: string, results: ScenarioResult[], skipped: { name: string; reason: string }[], proofs: Proof[]): string {
  const failed = results.filter((r) => !r.ok);
  const passed = results.filter((r) => r.ok);
  const fail = (r: ScenarioResult) => `- ${r.name}${r.steps ? ` — ${r.steps}` : ''}${r.expected || r.actual ? ` → expected ${r.expected ?? '?'} / got ${r.actual ?? '?'}` : ''}`;
  const section = (title: string, lines: string[]) => (lines.length ? ['', `**${title}**`, ...lines] : []);
  return [
    `🧪 QA by ${name}: ${ok ? '✅ approved' : '❌ changes needed'} (${passed.length}/${results.length} scenarios)`,
    summary.trim(),
    ...section('Failed', failed.map(fail)),
    ...section('Passed', passed.map((r) => `- ${r.name}`)),
    ...section('Skipped', skipped.map((s) => `- ${s.name} — ${s.reason}`)),
    ...(proofs.length ? ['', '**Proof**', proofMarkdown(proofs)] : []),
  ].join('\n');
}

/** Met and unverifiable criteria with their proof (unmet ones are already blocking findings). */
const criteriaText = (c?: CriterionCheck[]) => (c?.some((x) => x.met !== false) ? `\n\n**Acceptance criteria**\n${c.filter((x) => x.met !== false).map((x) => `- ${x.met === true ? '✅' : '❔'} ${x.criterion} — ${x.proof}`).join('\n')}` : '');


const unverifiedText = (u?: string[]) => (u?.length ? `\n\n**Couldn't verify**\n${u.map((x) => `- ${x}`).join('\n')}` : '');

const SEVERITY: Record<Finding['severity'], string> = { blocking: 'Blocking', should_fix: 'Should fix', nit: 'Nit' };
const findingLine = (f: Finding) => `**${SEVERITY[f.severity]}**${f.file ? ` · ${f.file}${f.line ? `:${f.line}` : ''}` : ''} — ${f.text}`;

/** Spec §21 review: a verdict line, one line of judgement, findings by severity, then questions. */
export function reviewBody(name: string, ok: boolean, summary: string, findings: Finding[], questions: string[] = [], head = '🔍 Review'): string {
  const order: Finding['severity'][] = ['blocking', 'should_fix', 'nit'];
  const sorted = [...findings].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  return [
    `${head} by ${name}: ${ok ? '✅ approved' : '❌ changes needed'}`,
    summary.trim(),
    ...(sorted.length ? ['', ...sorted.map(findingLine)] : []),
    ...(questions.length ? ['', '**Questions**', ...questions.map((q) => `- ${q}`)] : []),
  ].join('\n');
}

const scenarioText = (s?: { passed: number; total: number }) => (s ? ` (${s.passed}/${s.total} scenarios)` : '');

/** Spec §9.7 verdict comment, posted on the PR by the app. */
export function verdictComment(step: 'review' | 'qa', name: string, v: VerdictInput): string {
  const head = step === 'review' ? `🔍 Review by ${name}` : `🧪 QA by ${name}`;
  const result = v.ok ? `✅ approved${step === 'qa' ? scenarioText(v.scenarios) : ''}` : '❌ changes needed';
  const notes = (v.notes ?? '').trim();
  return `${head}: ${result}${notes ? `\n\n${notes}` : ''}`;
}

export const qaWorktree = (home: string, t: Ticket) => path.join(home, 'worktrees', String(t.projectId), `${t.id}-qa`);
export const reviewWorktree = (home: string, t: Ticket) => path.join(home, 'worktrees', String(t.projectId), `${t.id}-review`);
export const REVIEW_PORT_OFFSET = 7;
/** Where a review or QA copy takes its node_modules from: the dev's worktree (with the ticket's own dependencies), else the project. */
const depsOf = (t: Ticket, p: Project) => (t.worktree && fs.existsSync(path.join(t.worktree, 'node_modules')) ? t.worktree : repoOf(p, t).path);
export const scratchDir = (home: string, t: Ticket, suffix = '') => path.join(home, 'tmp', String(t.projectId), `${t.id}${suffix}`);

/**
 * Everything after a dev says "done" on a GitHub project: push and PR, the reviewer, QA in its own copy, verdicts,
 * the failure loop and ready-to-merge. Merging and closing out live here too (Task 8).
 */
export class Pipeline {
  constructor(private team: Team, private o: { home: string }) {}

  /** The dev is done: push the branch, open the PR (or reuse it), then start the review. */
  async devDone(ticketId: number, done: DevDone): Promise<Ticket> {
    const { team } = this;
    let t = team.assignReviewers(team.store.getTicket(ticketId)!);
    const p = team.store.getProject(t.projectId)!;
    if (t.parts.length > 1) return this.devDoneAcross(t, p, done);
    const repo = repoOf(p, t);
    await shortenVideos(evidenceDir(this.o.home, t, 'dev')); // outside the git lock: nothing here needs it
    try {
      const pr = await team.lock(p.id).run(async () => {
        const proofs = await publishProof({ home: this.o.home, projectId: p.id, projectPath: repo.path, repo: repo.githubRepo!, ticketId: t.id,
          round: t.round, role: 'dev', proofs: listProof(evidenceDir(this.o.home, t, 'dev')) });
        const body = prBody(t, done, proofs);
        await team.github.pushBranch(repo.path, t.branch!);
        // A PR closed on GitHub (and blocked, then retried) is replaced by a new one; an open one gets the new body.
        const open = t.pr != null && (await team.github.prState(repo.path, t.pr)).state === 'OPEN';
        if (open) await team.github.editPr(repo.path, t.pr!, body).catch((e) => console.error('PR body update failed:', e));
        return open ? t.pr! : team.github.createPr(repo.path, { head: t.branch!, base: repo.defaultBranch!, title: t.title, body });
      });
      team.store.updateTicket(t.id, { status: 'in_review', notes: done.what, pr });
      t = team.store.setPart(t.id, repo.id, { pr });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't push or open the PR: ${(e as Error).message}`);
      return team.store.getTicket(t.id)!;
    }
    team.resolveTicketItems(t.id);
    team.emit('ticket', t);
    await this.startReview(t, p);
    return team.store.getTicket(t.id)!;
  }

  /**
   * The dev of a ticket across repos is done: every repo it changed is pushed and gets a PR, in merge order. The PRs
   * are numbered ([1/2], [2/2]) and each one's text names the others; the last one closes the issue.
   */
  private async devDoneAcross(t: Ticket, p: Project, done: DevDone): Promise<Ticket> {
    const { team } = this;
    const repos = reposOf(p, t);
    const app = appRepoOf(p, t);
    await shortenVideos(evidenceDir(this.o.home, t, 'dev'));
    try {
      const changed: Repo[] = [];
      for (const r of repos) if ((await branchStatus(copyOf(t, t.worktree!, r), r.defaultBranch!, t.branch!)).ahead > 0) changed.push(r);
      const set: { repo: Repo; pr: number; reused: boolean }[] = [];
      await team.lock(p.id).run(async () => {
        // Proof is published once, where the app is; the other PRs point to it.
        const proofs = await publishProof({ home: this.o.home, projectId: p.id, projectPath: app.path, repo: app.githubRepo!, ticketId: t.id,
          round: t.round, role: 'dev', proofs: listProof(evidenceDir(this.o.home, t, 'dev')) });
        const shown = changed.includes(app) ? app : changed[0];
        const title = (i: number) => (changed.length > 1 ? `[${i + 1}/${changed.length}] ${t.title}` : t.title);
        const body = (repo: Repo) => {
          const ref = (r: Repo, n: number) => (r === repo ? `#${n}` : `${r.githubRepo}#${n}`);
          const shots = set.find((x) => x.repo === shown);
          return prBody(t, done, repo === shown ? proofs : [], {
            order: set.length > 1 ? set.map((x, i) => `${i + 1}. ${x.repo === repo ? `**${repo.name}** (this PR)` : `${x.repo.name}: ${x.repo.githubRepo}#${x.pr}`}`).join('\n') : undefined,
            issue: t.issue ? `${repo === changed.at(-1) ? 'Closes' : 'Part of'} ${ref(repos[0], t.issue)}` : undefined,
            proof: proofs.length && shots && shots.repo !== repo ? `In ${shots.repo.githubRepo}#${shots.pr}.` : undefined,
          });
        };
        for (const [i, repo] of changed.entries()) {
          await team.github.pushBranch(repo.path, t.branch!);
          // A PR closed on GitHub is replaced by a new one, as for a ticket in one repo.
          const had = t.parts.find((x) => x.repoId === repo.id)?.pr ?? null;
          const reused = had != null && (await team.github.prState(repo.path, had)).state === 'OPEN';
          const pr = reused ? had! : await team.github.createPr(repo.path, { head: t.branch!, base: repo.defaultBranch!, title: title(i), body: body(repo) });
          set.push({ repo, pr, reused });
          team.store.setPart(t.id, repo.id, { pr });
        }
        // Every PR has its number now: each one's text names the others, and a PR from an earlier round gets this round's text.
        for (const [i, x] of set.entries()) {
          if (set.length > 1 || x.reused) await team.github.editPr(x.repo.path, x.pr, body(x.repo), title(i)).catch((e) => console.error('PR body update failed:', e));
        }
      });
      const left = repos.filter((r) => !changed.includes(r));
      t = team.store.updateTicket(t.id, { status: 'in_review', pr: set[0].pr,
        notes: done.what + (left.length ? `\nNo change in ${left.map((r) => r.name).join(' or ')}: no PR there.` : '') });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't push or open the PRs: ${(e as Error).message}`);
      return team.store.getTicket(t.id)!;
    }
    team.resolveTicketItems(t.id);
    team.emit('ticket', t);
    // ponytail: the review of a ticket across repos is the next part to be built; until it is, the ticket waits here
    // with its PRs open (restartStalled picks it up once the review can start).
    team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, sessionIds: [],
      text: `#${t.id} "${t.title}" is handed in: ${prsOf(p, t).map((x) => `${x.repo.name} PR #${x.pr}`).join(', ')}. The review of a ticket across several repos isn't built yet, so it waits here.` });
    return t;
  }

  /**
   * On startup: a handoff saved the ticket's new step but Crewroom closed before that step's agent started (the review
   * after a hand-in, the design check or QA after a review). That step starts now. A step's agent counts only if its
   * session began after the ticket's last verdict (an older one belongs to an earlier step or round).
   */
  async restartStalled(): Promise<void> {
    const { team } = this;
    if (team.store.getSetting('resumeOnOpen') === 'false') return;
    for (const p of team.store.listProjects()) {
      const started: string[] = [];
      for (const t of team.store.listTickets(p.id)) {
        if (!repoOf(p, t).githubRepo || t.parts.length > 1) continue; // across repos: no review yet (see devDoneAcross)
        const last = t.verdicts.at(-1);
        const since = last?.at ?? 0;
        const has = (role: 'reviewer' | 'designer' | 'qa') => (team.store.sessionForTicket(t.id, role)?.createdAt ?? -1) >= since;
        try {
          // A passed review or design check whose next step never started; a newer reviewer means a re-review is on.
          if (t.status === 'in_review' && last?.step === 'review' && last.ok && !has('reviewer')) await this.afterReview(t, p);
          else if (t.status === 'in_design_check' && last?.step === 'design' && last.ok) await this.startQa(t, p);
          // No reviewer character: startReview moves the ticket on by itself.
          else if (t.status === 'in_review' && (!t.reviewer || !has('reviewer'))) await this.startReview(t, p);
          else if (t.status === 'in_design_check' && !has('designer')) await this.afterReview(t, p);
          else if (t.status === 'in_qa' && t.qa && !has('qa')) await this.startQa(t, p);
          else continue;
        } catch (e) {
          console.error(`restarting #${t.id}'s step failed:`, e);
          continue;
        }
        const now = team.store.getTicket(t.id)!;
        const step = { in_review: ['review', now.reviewer], in_design_check: ['design check', now.designer], in_qa: ['QA', now.qa] }[now.status as 'in_qa'];
        if (step) started.push(`${step[0]} of #${t.id} by ${step[1]}`);
      }
      if (started.length) team.addItem({ projectId: p.id, kind: 'resumed', ticketId: null, sessionIds: [],
        text: `Started the next step that didn't start before Crewroom closed: ${started.join(', ')}.` });
    }
  }

  /** A reviewer's or QA's verdict: posted on the PR, recorded, and the ticket moves on or goes back. */
  async verdict(ticketId: number, from: VerdictFrom, v: VerdictInput): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    const step = from.role === 'reviewer' ? 'review' : 'qa';
    const expected = step === 'review' ? 'in_review' : 'in_qa';
    if (t.status !== expected) throw new Error(`#${t.id} isn't waiting for ${step === 'review' ? 'a review' : 'QA'} right now.`);
    const p = team.store.getProject(t.projectId)!;
    const repo = repoOf(p, t);
    if (step === 'qa') team.ios.release(`${t.id}-qa`); // the verdict is in: the simulator is free for the next ticket
    const workdir = step === 'qa' ? qaWorktree(this.o.home, t) : reviewWorktree(this.o.home, t);
    if (fs.existsSync(workdir)) await sweepProof(workdir, evidenceDir(this.o.home, t, step));
    await shortenVideos(evidenceDir(this.o.home, t, step));
    const proofs = listProof(evidenceDir(this.o.home, t, step));
    if (step === 'review' && wantsProof(repo) && team.browser && !team.reviewerRan.has(`${t.id}:${t.round}`)) {
      throw new Error('Run the app first (start_app) and look at the change, then review.');
    }
    if (step === 'qa' && wantsProof(repo) && team.browser && !proofs.some((x) => x.kind === 'image')) {
      throw new Error('Attach proof: screenshots of key passes and every failure, with browser_take_screenshot (no filename).');
    }
    const published = await team.lock(p.id).run(() => publishProof({ home: this.o.home, projectId: p.id, projectPath: repo.path,
      repo: repo.githubRepo!, ticketId: t.id, round: t.round, role: step, proofs }));
    // Spec §29: errors the app logged while QA used it are reported whatever QA concluded, in either verdict form.
    const errors = step === 'qa' ? consoleErrorsWithSteps(evidenceDir(this.o.home, t, 'qa'), team.store.listEvents(from.sessionId)) : [];
    const errorsText = errors.length ? `\n\n**Errors in the app's console during QA**\n${consoleErrorLines(errors, from.character, { markdown: true })}` : '';
    const forDevErrors = errors.length ? `\nErrors in the app's console during QA:\n${consoleErrorLines(errors, from.character)}` : '';
    if (step === 'qa' && v.results) return this.qaVerdict(t, p, from, v, published, errors, errorsText, forDevErrors);
    const structured = step === 'review' && (v.summary != null || v.findings != null);
    v = { ...v, unverified: [...(v.unverified ?? []), ...(v.criteria ?? []).filter((c) => c.met === 'unverified').map((c) => `${c.criterion}: ${c.proof}`)] };
    const unmet = (v.criteria ?? []).filter((c) => c.met === false).map((c): Finding => ({ severity: 'blocking', text: `Not met: ${c.criterion} — ${c.proof}` }));
    const findings = [...unmet, ...(v.findings ?? [])];
    const ok = structured ? !findings.some((f) => f.severity === 'blocking') : v.ok ?? true;
    const notes = structured ? v.summary ?? '' : v.notes ?? '';
    const postFailed = (e: unknown) => team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't post ${from.character}'s verdict on PR #${t.pr}: ${(e as Error).message}` });
    if (structured) {
      const body = reviewBody(from.character, ok, notes, findings, v.questions) + criteriaText(v.criteria) + unverifiedText(v.unverified) + (published.length ? `\n\n**Proof**\n${proofMarkdown(published)}` : '');
      const comments = findings.filter((f) => f.file && f.line).map((f) => ({ path: f.file!, line: f.line!, body: `**${SEVERITY[f.severity]}**: ${f.text}` }));
      // A line outside the diff makes GitHub reject the whole review (422): post the same text as a plain comment.
      await team.github.review(repo.path, repo.githubRepo!, t.pr!, { body, comments })
        .catch(() => team.github.comment(repo.path, t.pr!, body)).catch(postFailed);
    } else {
      await team.github.comment(repo.path, t.pr!, verdictComment(step, from.character, { ...v, ok, notes }) + unverifiedText(v.unverified) + errorsText).catch(postFailed);
    }
    const record: Verdict = { by: from.character, step, ok, notes, scenarios: v.scenarios, at: Date.now(), proof: published, unverified: v.unverified, ...(step === 'qa' ? { consoleErrors: errors } : {}),
      ...(structured ? { summary: notes, findings, questions: v.questions ?? [] } : {}), ...(v.criteria?.length ? { criteria: v.criteria } : {}) };
    const updated = team.store.updateTicket(t.id, { verdicts: [...t.verdicts, record] });
    team.mgr.close(from.sessionId);
    if (!ok) {
      const forDev = structured ? findings.filter((f) => f.severity === 'blocking').map(findingLine).join('\n') || notes : notes;
      return this.fail(updated, from.character, step, forDev + forDevErrors);
    }
    if (step !== 'review') return this.ready(updated, p);
    const next = await this.afterReview(updated, p);
    return next;
  }

  private async qaVerdict(t: Ticket, p: Project, from: VerdictFrom, v: VerdictInput, proofs: Proof[], errors: ConsoleError[], errorsText: string, forDevErrors: string): Promise<Ticket> {
    const { team } = this;
    const repo = repoOf(p, t);
    const results = v.results ?? [];
    const ok = v.ok !== false && results.every((r) => r.ok);
    const summary = v.summary ?? v.notes ?? '';
    const body = qaBody(from.character, ok, summary, results, v.skipped ?? [], proofs) + unverifiedText(v.unverified) + errorsText;
    await team.github.comment(repo.path, t.pr!, body).catch((e) =>
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't post ${from.character}'s verdict on PR #${t.pr}: ${(e as Error).message}` }));
    const scenarios = { passed: results.filter((r) => r.ok).length, total: results.length };
    const record: Verdict = { by: from.character, step: 'qa', ok, notes: summary, scenarios, at: Date.now(), summary, results, skipped: v.skipped ?? [], proof: proofs, unverified: v.unverified, consoleErrors: errors };
    const updated = team.store.updateTicket(t.id, { verdicts: [...t.verdicts, record] });
    team.mgr.close(from.sessionId);
    team.apps.stop(`${t.id}-qa`);
    if (!ok) {
      const failed = results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.steps ?? ''} → expected ${r.expected ?? '?'} / got ${r.actual ?? '?'}`);
      return this.fail(updated, from.character, 'qa', (failed.join('\n') || summary) + forDevErrors);
    }
    return this.ready(updated, p);
  }

  /** The user's Merge: merge the PR on GitHub, then close out. A conflict sends the ticket back to its dev. */
  async merge(ticketId: number): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    if (t.status !== 'ready_to_merge' || !t.pr) throw new Error('Only tickets that passed review and QA can be merged here.');
    if (t.parts.length > 1) throw new Error('Merging a ticket across several repos in order is not built yet: merge its PRs on GitHub, in the order they give.');
    const p = team.store.getProject(t.projectId)!;
    const repo = repoOf(p, t);
    const state = await team.github.prState(repo.path, t.pr);
    if (state.state === 'MERGED') return this.closeOut(t.id);
    if (state.state === 'CLOSED') throw new Error(`PR #${t.pr} is closed on GitHub. Reopen it there, or abandon the ticket.`);
    if (state.mergeable === 'CONFLICTING') {
      const updated = team.store.updateTicket(t.id, { status: 'changes_needed', notes: `PR #${t.pr} conflicts with ${repo.defaultBranch}.`, round: t.round + 1 });
      team.emit('ticket', updated);
      team.resolveTicketItems(t.id);
      // The dev can't reach GitHub from its sandbox: fetch what GitHub has, so origin/<base> is current whatever the
      // project folder has checked out.
      const base = repo.defaultBranch!;
      await team.lock(p.id).run(() => fetchBranch(repo.path, base)).catch((e) =>
        team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't fetch ${base} from GitHub for #${t.id}'s rebase: ${(e as Error).message}` }));
      const dev = team.store.sessionForTicket(t.id);
      if (dev) {
        team.mgr.close(dev.id);
        team.mgr.deliver(dev.id, 'Crewroom', `${base} changed on GitHub and PR #${t.pr} now conflicts with it. ` +
          `Rebase your branch onto it (git rebase origin/${base}), resolve the conflicts keeping both changes working, ` +
          'run your checks again, commit, then call update_ticket with in_review.', { wake: true });
      }
      throw new Error(`PR #${t.pr} conflicts with ${repo.defaultBranch}, so it went back to ${t.assignee} to rebase. It comes back through review and QA.`);
    }
    try {
      await team.github.mergePr(repo.path, t.pr);
    } catch (e) {
      throw new Error(`GitHub couldn't merge PR #${t.pr}: ${(e as Error).message}`);
    }
    return this.closeOut(t.id);
  }

  /** Checks GitHub for PRs merged or closed outside the app (also run once at startup). Network errors are ignored. */
  poll(projectId?: number): Promise<void> {
    // One check at a time: an overlapping call (timer, "Check GitHub", startup) joins the one in flight.
    this.polling ??= this.pollOnce(projectId).finally(() => { this.polling = null; });
    return this.polling;
  }

  private polling: Promise<void> | null = null;

  private async pollOnce(projectId?: number): Promise<void> {
    const { team } = this;
    const projects = team.store.listProjects().filter((p) => projectId == null || p.id === projectId);
    for (const p of projects) {
      for (const t of team.store.listTickets(p.id)) {
        // Every open ticket with a PR: the user may merge on GitHub even a blocked or retried one (spec §9.11).
        // A ticket across repos is merged when each of its PRs is: they are picked up one by one.
        const prs = t.status === 'merged' ? [] : prsOf(p, t).filter((x) => x.repo.githubRepo);
        if (!prs.length) continue;
        let closed: (typeof prs)[number] | null = null;
        for (const x of prs) {
          if (x.mergedAt) continue;
          const state = await team.github.prState(x.repo.path, x.pr).catch(() => null);
          if (state?.state === 'MERGED') {
            x.mergedAt = Date.now();
            team.emit('ticket', team.store.setPart(t.id, x.repo.id, { mergedAt: x.mergedAt }));
          } else if (state?.state === 'CLOSED') closed ??= x;
        }
        if (prs.every((x) => x.mergedAt)) await this.closeOut(t.id).catch((e) => console.error(`close-out of #${t.id} failed:`, e));
        else if (closed && t.status !== 'blocked') team.blockTicket(t.id, `PR #${closed.pr}${prs.length > 1 ? ` (${closed.repo.name})` : ''} was closed without merging.`);
      }
    }
  }

  /** The PR merged: record it first, then clean up (best effort), update the local branch and start what waited. */
  async closeOut(ticketId: number): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    if (t.status === 'merged') return t;
    const p = team.store.getProject(t.projectId)!;
    const done = team.store.updateTicket(t.id, { status: 'merged', worktree: null, port: null });
    team.emit('ticket', done);
    team.resolveTicketItems(t.id);
    team.learning.afterMerge(t);
    await this.teardown(t, p, async () => {
      for (const repo of reposOf(p, t)) {
        const pulled = await pullFastForward(repo.path, repo.defaultBranch!).catch((e) => ({ updated: false, note: (e as Error).message }));
        if (pulled.note) team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `#${t.id} merged. ${pulled.note}` });
      }
    });
    void team.tick(p.id);
    return done;
  }

  /**
   * Everything a ticket leaves behind (spec §14: after a merge or discard), best effort: its dev, reviewer and QA
   * sessions, both apps, both worktrees, its branch and its scratch folders. `then` runs inside the git lock after.
   */
  async teardown(t: Ticket, p: Project, then?: () => Promise<void>): Promise<void> {
    const { team } = this;
    for (const role of ['dev', 'reviewer', 'qa'] as const) {
      const s = team.store.sessionForTicket(t.id, role);
      if (s) team.mgr.close(s.id);
    }
    // The designer may have two sessions on the ticket (brief, then check).
    for (const s of team.store.listSessions(t.projectId)) if (s.ticketId === t.id && s.role === 'designer') team.mgr.close(s.id);
    for (const app of ['dev', 'qa', 'review']) team.apps.stop(`${t.id}-${app}`);
    await team.stopStack(t, p).catch((e) => console.error(`stopping what #${t.id} ran with failed:`, (e as Error).message));
    team.ios.release(`${t.id}-qa`);
    await team.lock(p.id).run(async () => {
      try {
        const folders = [qaWorktree(this.o.home, t), reviewWorktree(this.o.home, t)];
        for (const repo of reposOf(p, t)) {
          if (t.worktree && t.branch) await removeWorktree(repo.path, copyOf(t, t.worktree, repo), t.branch);
          for (const f of folders) await removeWorktree(repo.path, copyOf(t, f, repo), '');
        }
        // A ticket across repos: the folders that held its worktrees side by side.
        if (t.parts.length > 1) for (const f of [t.worktree, ...folders]) if (f) fs.rmSync(f, { recursive: true, force: true });
        for (const suffix of ['', '-qa', '-review']) fs.rmSync(scratchDir(this.o.home, t, suffix), { recursive: true, force: true, maxRetries: 3 });
        fs.rmSync(`/tmp/crewroom-pw-${t.id}`, { recursive: true, force: true });
      } catch (e) {
        console.error(`cleanup of #${t.id} failed:`, (e as Error).message);
      }
      await then?.();
    });
  }

  /** The reviewer works in its own copy of the branch (spec §21), so it can run tests, builds and the app. */
  private async startReview(t: Ticket, p: Project): Promise<void> {
    const { team } = this;
    const repo = repoOf(p, t);
    if (!t.reviewer) {
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `No character has the reviewer role, so #${t.id} skipped review.` });
      await this.afterReview(t, p);
      return;
    }
    const wt = reviewWorktree(this.o.home, t);
    try {
      await team.lock(p.id).run(() => createDetachedWorktree(repo.path, wt, t.branch!));
      await shareNodeModules(depsOf(t, p), wt, { replace: true });
      await team.prepareCopy(t, repo, wt);
      fs.mkdirSync(scratchDir(this.o.home, t, '-review'), { recursive: true });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't prepare the reviewer's copy of the branch: ${(e as Error).message}`);
      return;
    }
    try {
      team.mgr.start({
        projectId: p.id, character: t.reviewer, role: 'reviewer', ticketId: t.id, cwd: wt,
        title: `Review #${t.id} ${t.title}`, prompt: `Review PR #${t.pr} for ticket #${t.id}: ${t.title}${sizeNote(t)}${t.handin?.checks ? `\nCrewroom already ran the project's checks on this branch: ${t.handin.checks}. Spend your time on what they can't catch.` : ''}`,
      });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't start the reviewer ${t.reviewer}: ${(e as Error).message}`);
    }
  }

  /** Spec §27: after the code review, work users see goes to its designer (when there is one), then QA. */
  private async afterReview(t: Ticket, p: Project): Promise<Ticket> {
    const { team } = this;
    const designer = t.needsDesign ? team.designerFor(t) : null;
    if (!designer) return this.startQa(t, p);
    const updated = team.store.updateTicket(t.id, { status: 'in_design_check', designer });
    team.emit('ticket', updated);
    try {
      team.mgr.start({ projectId: p.id, character: designer, role: 'designer', ticketId: t.id, cwd: t.worktree!,
        title: `Design check #${t.id} ${t.title}`, prompt: `Check the design of PR #${t.pr} for ticket #${t.id}: ${t.title}` });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't start the designer ${designer}: ${(e as Error).message}`);
    }
    return team.store.getTicket(t.id)!;
  }

  /** The designer's check: posted on the PR; a blocking finding sends the ticket back, otherwise QA starts. */
  async designVerdict(ticketId: number, from: { sessionId: number; character: string }, v: { summary: string; findings: Finding[] }): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    if (t.status !== 'in_design_check') throw new Error(`#${t.id} isn't waiting for a design check right now.`);
    const p = team.store.getProject(t.projectId)!;
    const repo = repoOf(p, t);
    const ok = !v.findings.some((f) => f.severity === 'blocking');
    await team.github.comment(repo.path, t.pr!, reviewBody(from.character, ok, v.summary, v.findings, [], '🎨 Design check')).catch((e) =>
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't post ${from.character}'s design check on PR #${t.pr}: ${(e as Error).message}` }));
    const record: Verdict = { by: from.character, step: 'design', ok, notes: v.summary, summary: v.summary, findings: v.findings, at: Date.now() };
    const updated = team.store.updateTicket(t.id, { verdicts: [...t.verdicts, record] });
    team.mgr.close(from.sessionId);
    if (!ok) return this.fail(updated, from.character, 'design', v.findings.filter((f) => f.severity === 'blocking').map(findingLine).join('\n'));
    return this.startQa(updated, p);
  }

  private async startQa(t: Ticket, p: Project): Promise<Ticket> {
    const { team } = this;
    const repo = repoOf(p, t);
    // A library or a config repo has nothing to run: the review and Crewroom's checks are its test.
    if (!needsQa(repo)) return this.ready(t, p);
    if (!t.qa) {
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `No character has the qa role, so #${t.id} skipped QA.` });
      return this.ready(t, p);
    }
    const wt = qaWorktree(this.o.home, t);
    try {
      await team.lock(p.id).run(() => createDetachedWorktree(repo.path, wt, t.branch!));
      await shareNodeModules(depsOf(t, p), wt, { replace: true });
      await team.prepareCopy(t, repo, wt);
      fs.mkdirSync(scratchDir(this.o.home, t, '-qa'), { recursive: true });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't prepare QA's copy of the branch: ${(e as Error).message}`);
      return team.store.getTicket(t.id)!;
    }
    const updated = team.store.updateTicket(t.id, { status: 'in_qa' });
    team.emit('ticket', updated);
    try {
      team.mgr.start({
        projectId: p.id, character: t.qa, role: 'qa', ticketId: t.id, cwd: wt,
        title: `QA #${t.id} ${t.title}`, prompt: `Test PR #${t.pr} for ticket #${t.id}: ${t.title}`,
      });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't start QA ${t.qa}: ${(e as Error).message}`);
    }
    return team.store.getTicket(t.id)!;
  }

  /** Whether the reviewer ran on the same tool and model as the ticket's dev (the same model tends to miss the same things). */
  private sameModel(t: Ticket, reviewerName: string): boolean {
    const sessions = this.team.store.listSessions(t.projectId).filter((s) => s.ticketId === t.id);
    const dev = sessions.find((s) => s.role === 'dev');
    const rev = [...sessions].reverse().find((s) => s.role === 'reviewer' && s.character === reviewerName);
    return !!dev && !!rev && dev.provider === rev.provider && (dev.model ?? '') === (rev.model ?? '');
  }

  private ready(t: Ticket, p: Project): Ticket {
    const { team } = this;
    const updated = team.store.updateTicket(t.id, { status: 'ready_to_merge' });
    team.emit('ticket', updated);
    team.resolveTicketItems(t.id);
    const review = [...t.verdicts].reverse().find((v) => v.step === 'review' && v.ok);
    const qa = [...t.verdicts].reverse().find((v) => v.step === 'qa' && v.ok);
    const parts = [`built by ${t.assignee}`];
    if (review) parts.push(`reviewed by ${review.by} ✅`);
    if (qa) parts.push(`QA by ${qa.by} ✅${scenarioText(qa.scenarios)}`);
    const repo = repoOf(p, t);
    if (!needsQa(repo)) parts.push(`no QA: a ${repo.kind} repo has nothing to run`);
    if (repo.mergingDeploys) parts.push(`⚠ merging deploys${p.repos.length > 1 ? ` (${repo.name})` : ''}`);
    const unverified = [review, qa].flatMap((v) => (v?.unverified ?? []).map((u) => `${u} (${v!.by})`));
    if (unverified.length) parts.push(`⚠ couldn't verify: ${unverified.join('; ')}`);
    if (t.size) parts.push(t.size.added + t.size.removed > LARGE_CHANGE ? `⚠ large change: ${sizeText(t.size)}` : sizeText(t.size));
    if (t.handin?.checks) parts.push(t.handin.checks);
    if (t.handin?.check?.trim()) parts.push(`check: ${t.handin.check.trim()}`);
    const pkgs = packagesNote(t.packages, p.safety);
    if (pkgs) parts.push(pkgs);
    if (review && this.sameModel(t, review.by)) parts.push('⚠ reviewed on the same model as the dev: another provider would catch different mistakes');
    // Older verdicts stored plain strings.
    const errs = (qa?.consoleErrors ?? []).map((e): ConsoleError => (typeof e === 'string' ? { errors: [e], after: [] } : e));
    if (errs.length) {
      const first = errs[0];
      parts.push(`⚠ the app logged errors during QA: ${first.errors[0]}${first.after.length ? ` (right after: ${first.after.at(-1)})` : ''}${errs.length > 1 ? ` and ${errs.length - 1} more (on the PR)` : ''}`);
    }
    const dev = team.store.sessionForTicket(t.id);
    team.addItem({ projectId: p.id, kind: 'review', ticketId: t.id, sessionIds: dev ? [dev.id] : [],
      text: `PR #${t.pr} "${t.title}" ready: ${parts.join(' · ')}` });
    return updated;
  }

  private fail(t: Ticket, by: string, step: 'review' | 'qa' | 'design', notes: string): Ticket {
    const label = { review: 'Review', qa: 'QA', design: 'Design check' }[step];
    const { team } = this;
    const failures = t.failures + 1;
    team.store.updateTicket(t.id, { failures });
    if (failures >= FAILURE_LIMIT) {
      team.blockTicket(t.id, `#${t.id} failed review, design check or QA ${FAILURE_LIMIT} times. Last notes: ${notes}`);
      return team.store.getTicket(t.id)!;
    }
    // A new round: the dev runs the app and takes proof again.
    const updated = team.store.updateTicket(t.id, { status: 'changes_needed', notes: `${label} by ${by}: ${notes}`, round: t.round + 1 });
    team.emit('ticket', updated);
    const dev = team.store.sessionForTicket(t.id);
    if (dev) {
      team.mgr.close(dev.id); // reopens for the new round, so its browser saves proof to the new round's folder
      team.mgr.deliver(dev.id, by, `${label} by ${by} asked for changes: ${notes}. ` +
        'Fix them, commit, then call update_ticket with in_review.', { wake: true });
    }
    return updated;
  }
}

/** For the reviewer: how big the change is, and for a large one, the question whether it should have been split. */
function sizeNote(t: Ticket): string {
  if (!t.size) return '';
  const n = t.size.added + t.size.removed;
  return `\n\nThe change: ${sizeText(t.size)} (${n} changed lines, lockfiles aside).` +
    (n > LARGE_CHANGE ? ` That's over ${LARGE_CHANGE}: say in your summary whether it should have been split, and into what.` : '');
}

/** Spec §21: What changed, How I tested, Proof, Acceptance criteria, Closes #issue. */
function prBody(t: Ticket, done: DevDone, proofs: Proof[], across?: { /** The set's PRs in merge order. */ order?: string; issue?: string; /** Where the proof is, when it's on another PR. */ proof?: string }): string {
  return [
    `## What changed\n${done.what.trim()}`,
    ...(across?.order ? [`## Merge in this order\n${across.order}`] : []),
    ...(done.why?.trim() ? [`## Why\n${done.why.trim()}`] : []),
    `## How I tested\n${done.howTested.trim() || '(not described)'}`,
    ...(done.checks ? [`## Checked by Crewroom\n${done.checks}`] : []),
    ...(done.check?.trim() ? [`## What to check\n${done.check.trim()}`] : []),
    ...(done.decisions?.length ? [`## Decisions\n${done.decisions.map((d) => `- ${d}`).join('\n')}`] : []),
    ...(proofs.length ? [`## Proof\n${proofMarkdown(proofs)}`] : across?.proof ? [`## Proof\n${across.proof}`] : []),
    `## Acceptance criteria\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`,
    ...(across ? (across.issue ? [across.issue] : []) : t.issue ? [`Closes #${t.issue}`] : []),
  ].join('\n\n');
}
