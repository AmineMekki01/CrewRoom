import type { InboxKind } from './types';

/** Which Inbox items show a Mac notification, in groups you can turn on and off (Settings › General). */
export const NOTIFY_GROUPS: { id: string; label: string; hint: string; kinds: InboxKind[]; on: boolean }[] = [
  { id: 'asks', label: 'A character asks you something', hint: 'Questions and permission requests: their work waits for you.', kinds: ['question', 'permission'], on: true },
  { id: 'merge', label: 'Work is ready to merge', hint: 'Review and QA passed.', kinds: ['review'], on: true },
  { id: 'plans', label: 'A plan or ideas are ready', hint: 'Tickets or features waiting for your approval.', kinds: ['plan', 'proposal'], on: true },
  { id: 'problems', label: 'Something needs a look', hint: 'Blocked tickets, accounts at their cap, agents stuck.', kinds: ['alert', 'stuck'], on: true },
  { id: 'meetings', label: 'A meeting wrapped up on its own', hint: 'After 3 hours with no messages.', kinds: ['meeting'], on: false },
];

/** Whether an Inbox item of this kind shows a Mac notification, given your choices (missing = the default). */
export function shouldNotify(kind: InboxKind, prefs: Record<string, boolean> | null): boolean {
  const g = NOTIFY_GROUPS.find((x) => x.kinds.includes(kind));
  const v = prefs && typeof prefs === 'object' ? prefs[g?.id ?? ''] : undefined;
  return !!g && (typeof v === 'boolean' ? v : g.on); // learned notes and playbook changes are never notifications
}
