import type { Store } from '../data/store';
import type { Ticket, TimelineItem } from '../../shared/types';

export type { TimelineItem };


const ROLE_PHRASE: Record<TimelineItem['role'], string> = { dev: 'you built it', reviewer: 'you reviewed it', qa: 'you tested it', designer: 'you designed it' };
const STATUS: Partial<Record<Ticket['status'], string>> = {
  in_design: 'in design', in_progress: 'in progress', in_review: 'in review', in_design_check: 'in design check', in_qa: 'in QA', ready_to_merge: 'ready to merge', changes_needed: 'changes needed',
};

/** The last review or QA result of a ticket, in a few words. */
function result(t: Ticket): string | null {
  const v = t.verdicts.at(-1);
  if (!v) return null;
  const summary = v.summary ? `: ${v.summary}` : '';
  if (v.step === 'review') return `${v.ok ? 'review approved' : 'changes needed'}${summary}`;
  if (v.step === 'checks') return `checks failing on GitHub: ${v.notes}`;
  if (v.step === 'comments') return `comments on the PR to answer, from ${v.by}`;
  if (v.step === 'design') return `${v.ok ? 'design approved' : 'design changes needed'}${summary}`;
  const runs = v.results ?? [];
  const score = runs.length ? ` ${runs.filter((r) => r.ok).length}/${runs.length}` : v.scenarios ? ` ${v.scenarios.passed}/${v.scenarios.total}` : '';
  return `QA${score}${summary}`;
}

/** A character's tickets in a project, newest first: what they built, reviewed or tested. Code only, no tokens. */
export function timeline(store: Store, projectId: number, character: string): TimelineItem[] {
  return store.listTickets(projectId).flatMap((t) => {
    const role = t.assignee === character ? 'dev' : t.reviewer === character ? 'reviewer' : t.qa === character ? 'qa' : t.designer === character ? 'designer' : null;
    return role && t.status !== 'planned' ? [{ ticketId: t.id, title: t.title, role, status: t.status, pr: t.pr ?? null, result: result(t), updatedAt: t.updatedAt } as TimelineItem] : [];
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function timelineText(items: TimelineItem[]): string {
  return items.slice(0, 20).map((i) => [
    `- #${i.ticketId} ${i.title} — ${ROLE_PHRASE[i.role]}`, STATUS[i.status] ?? i.status, ...(i.pr ? [`PR #${i.pr}`] : []),
    ...(i.result ? [i.result] : []), new Date(i.updatedAt).toLocaleDateString('en', { month: 'short', day: 'numeric' }),
  ].join(' · ')).join('\n');
}
