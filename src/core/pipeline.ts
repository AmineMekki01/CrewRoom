import fs from 'node:fs';
import path from 'node:path';
import { createDetachedWorktree, fetchBranch, shareNodeModules, pullFastForward, removeWorktree } from './git';
import { evidenceDir, listProof, proofMarkdown, publishProof, type Proof } from './evidence';
import type { Team } from './team';
import type { Project, Ticket, Verdict } from '../shared/types';

export const FAILURE_LIMIT = 3;
export const QA_PORT_OFFSET = 5;

/** What the dev reports when its work is ready for review. */
export interface DevDone { what: string; howTested: string }

export interface VerdictFrom { sessionId: number; character: string; role: 'reviewer' | 'qa' }
export interface VerdictInput { ok: boolean; notes: string; scenarios?: { passed: number; total: number } }

const scenarioText = (s?: { passed: number; total: number }) => (s ? ` (${s.passed}/${s.total} scenarios)` : '');

/** Spec §9.7 verdict comment, posted on the PR by the app. */
export function verdictComment(step: 'review' | 'qa', name: string, v: VerdictInput): string {
  const head = step === 'review' ? `🔍 Review by ${name}` : `🧪 QA by ${name}`;
  const result = v.ok ? `✅ approved${step === 'qa' ? scenarioText(v.scenarios) : ''}` : '❌ changes needed';
  return `${head}: ${result}${v.notes.trim() ? `\n\n${v.notes.trim()}` : ''}`;
}

export const qaWorktree = (home: string, t: Ticket) => path.join(home, 'worktrees', String(t.projectId), `${t.id}-qa`);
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
    try {
      const pr = await team.lock(p.id).run(async () => {
        const proofs = await publishProof({ home: this.o.home, projectId: p.id, projectPath: p.path, repo: p.githubRepo!, ticketId: t.id,
          round: t.round, role: 'dev', proofs: listProof(evidenceDir(this.o.home, t, 'dev')) });
        const body = prBody(t, done, proofs);
        await team.github.pushBranch(p.path, t.branch!);
        // A PR closed on GitHub (and blocked, then retried) is replaced by a new one; an open one gets the new body.
        const open = t.pr != null && (await team.github.prState(p.path, t.pr)).state === 'OPEN';
        if (open) await team.github.editPr(p.path, t.pr!, body).catch((e) => console.error('PR body update failed:', e));
        return open ? t.pr! : team.github.createPr(p.path, { head: t.branch!, base: p.defaultBranch!, title: t.title, body });
      });
      t = team.store.updateTicket(t.id, { status: 'in_review', notes: done.what, pr, round: t.round + 1 });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't push or open the PR: ${(e as Error).message}`);
      return team.store.getTicket(t.id)!;
    }
    team.resolveTicketItems(t.id);
    team.emit('ticket', t);
    this.startReview(t, p);
    return team.store.getTicket(t.id)!;
  }

  /** A reviewer's or QA's verdict: posted on the PR, recorded, and the ticket moves on or goes back. */
  async verdict(ticketId: number, from: VerdictFrom, v: VerdictInput): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    const step = from.role === 'reviewer' ? 'review' : 'qa';
    const expected = step === 'review' ? 'in_review' : 'in_qa';
    if (t.status !== expected) throw new Error(`#${t.id} isn't waiting for ${step === 'review' ? 'a review' : 'QA'} right now.`);
    const p = team.store.getProject(t.projectId)!;
    await team.github.comment(p.path, t.pr!, verdictComment(step, from.character, v)).catch((e) =>
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't post ${from.character}'s verdict on PR #${t.pr}: ${(e as Error).message}` }));
    const record: Verdict = { by: from.character, step, ok: v.ok, notes: v.notes, scenarios: v.scenarios, at: Date.now() };
    const updated = team.store.updateTicket(t.id, { verdicts: [...t.verdicts, record] });
    team.mgr.close(from.sessionId);
    if (!v.ok) return this.fail(updated, from.character, step, v.notes);
    if (step === 'review') return this.startQa(updated, p);
    return this.ready(updated, p);
  }

  /** The user's Merge: merge the PR on GitHub, then close out. A conflict sends the ticket back to its dev. */
  async merge(ticketId: number): Promise<Ticket> {
    const { team } = this;
    const t = team.store.getTicket(ticketId)!;
    if (t.status !== 'ready_to_merge' || !t.pr) throw new Error('Only tickets that passed review and QA can be merged here.');
    const p = team.store.getProject(t.projectId)!;
    const state = await team.github.prState(p.path, t.pr);
    if (state.state === 'MERGED') return this.closeOut(t.id);
    if (state.state === 'CLOSED') throw new Error(`PR #${t.pr} is closed on GitHub. Reopen it there, or abandon the ticket.`);
    if (state.mergeable === 'CONFLICTING') {
      const updated = team.store.updateTicket(t.id, { status: 'changes_needed', notes: `PR #${t.pr} conflicts with ${p.defaultBranch}.` });
      team.emit('ticket', updated);
      team.resolveTicketItems(t.id);
      // The dev can't reach GitHub from its sandbox: fetch what GitHub has, so origin/<base> is current whatever the
      // project folder has checked out.
      const base = p.defaultBranch!;
      await team.lock(p.id).run(() => fetchBranch(p.path, base)).catch((e) =>
        team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `Couldn't fetch ${base} from GitHub for #${t.id}'s rebase: ${(e as Error).message}` }));
      const dev = team.store.sessionForTicket(t.id);
      if (dev) {
        team.mgr.close(dev.id);
        team.mgr.deliver(dev.id, 'Crewroom', `${base} changed on GitHub and PR #${t.pr} now conflicts with it. ` +
          `Rebase your branch onto it (git rebase origin/${base}), resolve the conflicts keeping both changes working, ` +
          'run your checks again, commit, then call update_ticket with in_review.', { wake: true });
      }
      throw new Error(`PR #${t.pr} conflicts with ${p.defaultBranch}, so it went back to ${t.assignee} to rebase. It comes back through review and QA.`);
    }
    try {
      await team.github.mergePr(p.path, t.pr);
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
    const projects = team.store.listProjects().filter((p) => p.githubRepo && (projectId == null || p.id === projectId));
    for (const p of projects) {
      for (const t of team.store.listTickets(p.id)) {
        // Every open ticket with a PR: the user may merge on GitHub even a blocked or retried one (spec §9.11).
        if (!t.pr || t.status === 'merged') continue;
        const state = await team.github.prState(p.path, t.pr).catch(() => null);
        if (state?.state === 'MERGED') await this.closeOut(t.id).catch((e) => console.error(`close-out of #${t.id} failed:`, e));
        else if (state?.state === 'CLOSED' && t.status !== 'blocked') team.blockTicket(t.id, `PR #${t.pr} was closed without merging.`);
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
    await this.teardown(t, p, async () => {
      const pulled = await pullFastForward(p.path, p.defaultBranch!).catch((e) => ({ updated: false, note: (e as Error).message }));
      if (pulled.note) team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `#${t.id} merged. ${pulled.note}` });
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
    team.apps.stop(`${t.id}-dev`);
    team.apps.stop(`${t.id}-qa`);
    await team.lock(p.id).run(async () => {
      try {
        if (t.worktree && t.branch) await removeWorktree(p.path, t.worktree, t.branch);
        await removeWorktree(p.path, qaWorktree(this.o.home, t), '');
        for (const suffix of ['', '-qa', '-review']) fs.rmSync(scratchDir(this.o.home, t, suffix), { recursive: true, force: true, maxRetries: 3 });
        fs.rmSync(`/tmp/crewroom-pw-${t.id}`, { recursive: true, force: true });
      } catch (e) {
        console.error(`cleanup of #${t.id} failed:`, (e as Error).message);
      }
      await then?.();
    });
  }

  private startReview(t: Ticket, p: Project): void {
    const { team } = this;
    if (!t.reviewer) {
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `No character has the reviewer role, so #${t.id} skipped review.` });
      void this.startQa(t, p);
      return;
    }
    try {
      team.mgr.start({
        projectId: p.id, character: t.reviewer, role: 'reviewer', ticketId: t.id, cwd: t.worktree!,
        title: `Review #${t.id} ${t.title}`, prompt: `Review PR #${t.pr} for ticket #${t.id}: ${t.title}`,
      });
    } catch (e) {
      team.blockTicket(t.id, `Couldn't start the reviewer ${t.reviewer}: ${(e as Error).message}`);
    }
  }

  private async startQa(t: Ticket, p: Project): Promise<Ticket> {
    const { team } = this;
    if (!t.qa) {
      team.addItem({ projectId: p.id, kind: 'alert', ticketId: t.id, text: `No character has the qa role, so #${t.id} skipped QA.` });
      return this.ready(t, p);
    }
    const wt = qaWorktree(this.o.home, t);
    try {
      await team.lock(p.id).run(() => createDetachedWorktree(p.path, wt, t.branch!));
      await shareNodeModules(p.path, wt);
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
    const dev = team.store.sessionForTicket(t.id);
    team.addItem({ projectId: p.id, kind: 'review', ticketId: t.id, sessionIds: dev ? [dev.id] : [],
      text: `PR #${t.pr} "${t.title}" ready: ${parts.join(' · ')}` });
    return updated;
  }

  private fail(t: Ticket, by: string, step: 'review' | 'qa', notes: string): Ticket {
    const { team } = this;
    const failures = t.failures + 1;
    team.store.updateTicket(t.id, { failures });
    if (failures >= FAILURE_LIMIT) {
      team.blockTicket(t.id, `#${t.id} failed review or QA ${FAILURE_LIMIT} times. Last notes: ${notes}`);
      return team.store.getTicket(t.id)!;
    }
    const updated = team.store.updateTicket(t.id, { status: 'changes_needed', notes: `${step === 'review' ? 'Review' : 'QA'} by ${by}: ${notes}` });
    team.emit('ticket', updated);
    const dev = team.store.sessionForTicket(t.id);
    if (dev) {
      team.mgr.close(dev.id); // reopens for the new round, so its browser saves proof to the new round's folder
      team.mgr.deliver(dev.id, by, `${step === 'review' ? 'Review' : 'QA'} by ${by} asked for changes: ${notes}. ` +
        'Fix them, commit, then call update_ticket with in_review.', { wake: true });
    }
    return updated;
  }
}

/** Spec §21: What changed, How I tested, Proof, Acceptance criteria, Closes #issue. */
function prBody(t: Ticket, done: DevDone, proofs: Proof[]): string {
  return [
    `## What changed\n${done.what.trim()}`,
    `## How I tested\n${done.howTested.trim() || '(not described)'}`,
    ...(proofs.length ? [`## Proof\n${proofMarkdown(proofs)}`] : []),
    `## Acceptance criteria\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`,
    ...(t.issue ? [`Closes #${t.issue}`] : []),
  ].join('\n\n');
}
