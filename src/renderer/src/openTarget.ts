import type { InboxItem } from '../../shared/types';

export interface OpenTarget { projectId: number; view: 'board' | 'session' | 'proposal' | 'memory' | 'playbook'; ticketId: number | null; sessionId: number | null }

/** Where an Inbox item's Open goes. A plan or a review opens on the Board (approve or merge there), not the agent's session. */
export function openTargetFor(i: Pick<InboxItem, 'projectId' | 'kind' | 'ticketId' | 'sessionIds'>): OpenTarget {
  const at = (view: OpenTarget['view'], ticketId: number | null = null, sessionId: number | null = null) => ({ projectId: i.projectId, view, ticketId, sessionId });
  if (i.kind === 'proposal' || i.kind === 'memory' || i.kind === 'playbook') return at(i.kind);
  if (i.kind === 'plan' || i.kind === 'review' || !i.sessionIds.length) return at('board', i.ticketId ?? null);
  return at('session', null, i.sessionIds[0]);
}
