import type { InboxItem } from './types';

/** How urgent each kind is: what blocks an agent first, then what waits on a decision, then problems. */
const URGENCY: Record<InboxItem['kind'], number> = { permission: 0, question: 1, review: 2, plan: 3, proposal: 4, stuck: 1, alert: 5, memory: 9, playbook: 9, meeting: 9, resumed: 9 };
/** Kinds that only tell you something happened: updates you can clear. */
const UPDATE = (k: InboxItem['kind']) => k === 'memory' || k === 'playbook' || k === 'meeting' || k === 'resumed';

/** The Inbox in two parts: what needs you (most urgent, then newest), and updates (what the crew learned, newest). */
export function inboxSections(items: InboxItem[]): { needsYou: InboxItem[]; updates: InboxItem[] } {
  const newest = (a: InboxItem, b: InboxItem) => b.createdAt - a.createdAt;
  return {
    needsYou: items.filter((i) => !UPDATE(i.kind)).sort((a, b) => URGENCY[a.kind] - URGENCY[b.kind] || newest(a, b)),
    updates: items.filter((i) => UPDATE(i.kind)).sort(newest),
  };
}

/** "just now", "10 min ago", "3 h ago", "yesterday", "Nov 18". */
export function ago(ms: number, now = Date.now()): string {
  const s = (now - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const day = (t: number) => new Date(t).toDateString();
  if (day(ms) === day(now)) return `${Math.floor(s / 3600)} h ago`;
  if (day(ms) === day(now - 86_400_000)) return 'yesterday';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
