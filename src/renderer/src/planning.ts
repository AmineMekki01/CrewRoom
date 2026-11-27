import type { InboxItem, Session, Ticket } from '../../shared/types';

/**
 * The lead's latest plan while it still needs attention: it is working on it (and no tickets are proposed yet), or it
 * asked you something before planning. Null once the plan is in or the lead is done.
 */
export function planInProgress(sessions: Session[], tickets: Ticket[], inbox: InboxItem[]): { session: Session; question: InboxItem | null } | null {
  const session = sessions.filter((s) => s.role === 'lead').sort((a, b) => b.id - a.id)[0];
  if (!session) return null;
  const question = inbox.find((i) => i.kind === 'question' && !i.resolvedAt && i.sessionIds.includes(session.id)) ?? null;
  if (question) return { session, question };
  const working = session.status === 'running' || session.status === 'waiting';
  const planned = tickets.some((t) => t.status === 'planned' && t.createdAt >= session.createdAt);
  return working && !planned ? { session, question: null } : null;
}
