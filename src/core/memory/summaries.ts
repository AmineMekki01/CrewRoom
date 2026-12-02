import type { Db } from '../data/db';
import { lines, type LearnInput } from './noteWriter';
import type { Summary, Ticket } from '../../shared/types';

/** Summaries (spec 2026-12-02) are the chief's map: short, factual, and never the answer on their own. */

const pad = (n: number) => String(n).padStart(2, '0');
/** The local month of a time, as YYYY-MM. */
export const ym = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
/** The local day of a time, as YYYY-MM-DD. */
export const ymd = (at: number) => `${ym(at)}-${pad(new Date(at).getDate())}`;
/** The local month YYYY-MM as [start, end) in ms. */
export const monthRange = (m: string): [number, number] => {
  const [y, mo] = m.split('-').map(Number);
  return [new Date(y, mo - 1, 1).getTime(), new Date(y, mo, 1).getTime()];
};

/** Finished months that have ticket or chat summaries but no month summary yet, per project. */
export function monthsToRollUp(db: Db, now: number): { projectId: number; ym: string }[] {
  const current = ym(now);
  const rows = db.prepare(`SELECT project_id AS projectId, period_end AS at FROM summaries WHERE kind != 'month'
    AND project_id NOT IN (SELECT id FROM projects WHERE hidden = 1) ORDER BY project_id, period_end`).all() as { projectId: number; at: number }[];
  const done = new Set((db.prepare("SELECT project_id AS projectId, ref FROM summaries WHERE kind = 'month'").all() as { projectId: number; ref: string }[]).map((r) => `${r.projectId}/${r.ref}`));
  const out = new Map<string, { projectId: number; ym: string }>();
  for (const r of rows) {
    const m = ym(r.at);
    if (m < current && !done.has(`${r.projectId}/${m}`)) out.set(`${r.projectId}/${m}`, { projectId: r.projectId, ym: m });
  }
  return [...out.values()];
}

const RULES = `Write plain sentences, 5 to 10 short lines, no headings. Say what was built or discussed, why, the problems
hit and how they were solved, and decisions with their reasons. Name tickets (#n), files and people when they matter.
Only what the material says: no guesses, no praise.`;

export function ticketSummaryPrompt(t: Ticket, transcript: LearnInput['transcript'], userWords: string[]): string {
  const verdicts = t.verdicts.map((v) => `- ${v.step} by ${v.by}: ${v.ok ? 'approved' : 'changes needed'}${v.summary ? `: ${v.summary}` : ''}`).join('\n');
  return `Summarize ticket #${t.id} for someone looking back at it years from now.\n${RULES}\n\n## The ticket\n${t.title}\n${t.spec}\n\n` +
    `## Reviews and QA\n${verdicts || '(none)'}\n\n## What the user said\n${userWords.join('\n') || '(nothing)'}\n\n` +
    transcript.map((x) => `## ${x.character} (${x.role})\n${lines(x)}`).join('\n\n');
}

export function chatSummaryPrompt(character: string, t: LearnInput['transcript'][number]): string {
  return `Summarize this conversation between the user and ${character} for someone looking back at it years from now.\n${RULES}\n\n${lines(t)}`;
}

export function monthSummaryPrompt(project: string, month: string, items: Summary[]): string {
  return `Summarize ${month} in the project ${project} from these summaries of its tickets and conversations.\n${RULES}\n\n` +
    items.map((s) => `- ${s.kind === 'ticket' ? `#${s.ref}` : 'chat'}: ${s.text}`).join('\n');
}
