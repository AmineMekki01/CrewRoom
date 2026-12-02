import type { Memory } from './memory';
import type { Store } from './store';
import type { TicketStatus } from '../shared/types';

const LABEL: Record<TicketStatus, string> = {
  planned: 'planned', approved: 'approved', in_design: 'in design', in_progress: 'in progress', changes_needed: 'changes needed',
  in_review: 'in review', in_design_check: 'in design check', in_qa: 'in QA', ready_to_merge: 'ready to merge', blocked: 'blocked', merged: 'merged',
};
const MAX = 12_000;
const day = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * What the chief always knows (spec 2026-12-02), built from the database (no model): today, every project's open
 * work and latest merges, and the user's preferences. Detail shrinks until it fits MAX characters.
 */
export function overview(store: Store, memory: Memory, now: number): string {
  const projects = store.listProjects();
  const prefs = memory.listNotes({ scope: 'user' }).map((n) => `- ${short(n.text, 200)}`);
  const build = (merged: number, titles: boolean) => {
    const parts = [`Today is ${day(now)}.`, '', '## Projects'];
    for (const p of projects) {
      const tickets = store.listTickets(p.id);
      const inbox = store.openInbox(p.id).length;
      parts.push(`### ${p.name} (${p.path})${inbox ? `: ${inbox} open in the inbox` : ''}`);
      const open = new Map<TicketStatus, string[]>();
      for (const t of tickets) if (t.status !== 'merged') open.set(t.status, [...(open.get(t.status) ?? []), `#${t.id} ${short(t.title)}`]);
      for (const [st, list] of open) parts.push(titles ? `- ${LABEL[st]}: ${list.join('; ')}` : `- ${LABEL[st]}: ${list.length}`);
      if (!open.size) parts.push('- nothing open');
      const done = tickets.filter((t) => t.status === 'merged').sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id).slice(0, merged);
      for (const t of done) {
        const first = memory.getSummary(p.id, 'ticket', String(t.id))?.text.split('\n')[0];
        parts.push(`- merged ${day(t.updatedAt)}: #${t.id} ${short(t.title)}${first ? `: ${short(first, 160)}` : ''}`);
      }
    }
    parts.push('', "## The user's preferences", ...(prefs.length ? prefs : ['(none yet)']));
    return parts.join('\n');
  };
  for (const [merged, titles] of [[5, true], [3, true], [1, true], [0, true], [0, false]] as const) {
    const text = build(merged, titles);
    if (text.length <= MAX) return text;
  }
  return `${build(0, false).slice(0, MAX - 40)}\n… (cut: too many projects to list)`;
}
