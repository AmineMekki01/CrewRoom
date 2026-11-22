import fs from 'node:fs';
import path from 'node:path';
import { createDetachedWorktree, linkNodeModules } from './git';
import type { Team } from './team';
import type { Project, Ticket, Verdict } from '../shared/types';

export const FAILURE_LIMIT = 3;
export const QA_PORT_OFFSET = 5;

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
  async devDone(ticketId: number, notes: string): Promise<Ticket> {
    const { team } = this;
    let t = team.store.getTicket(ticketId)!;
    const p = team.store.getProject(t.projectId)!;
    try {
      const pr = await team.lock(p.id).run(async () => {
        await team.github.pushBranch(p.path, t.branch!);
        return t.pr ?? team.github.createPr(p.path, { head: t.branch!, base: p.defaultBranch!, title: t.title, body: prBody(t, notes) });
      });
      t = team.store.updateTicket(t.id, { status: 'in_review', notes, pr });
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
      await linkNodeModules(p.path, wt);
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
      team.mgr.deliver(dev.id, by, `${step === 'review' ? 'Review' : 'QA'} by ${by} asked for changes: ${notes}. ` +
        'Fix them, commit, then call update_ticket with in_review.', { wake: true });
    }
    return updated;
  }
}

function prBody(t: Ticket, notes: string): string {
  return [
    notes.trim() || `Ticket #${t.id}.`,
    `## Acceptance criteria\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`,
    ...(t.issue ? [`Closes #${t.issue}`] : []),
  ].join('\n\n');
}
