import { openTargetFor } from '../src/renderer/src/openTarget';

const item = (o: any) => ({ id: 1, projectId: 2, kind: 'question', sessionIds: [], ticketId: null, ...o });

test("Open on a plan goes to the Board, where it's approved", () => {
  expect(openTargetFor(item({ kind: 'plan', sessionIds: [24] }))).toEqual({ projectId: 2, view: 'board', ticketId: null, sessionId: null });
});

test('Open on a ticket item shows the ticket; on a session item, the session', () => {
  expect(openTargetFor(item({ kind: 'review', ticketId: 8, sessionIds: [30] }))).toEqual({ projectId: 2, view: 'board', ticketId: 8, sessionId: null });
  expect(openTargetFor(item({ kind: 'question', sessionIds: [31] }))).toEqual({ projectId: 2, view: 'session', ticketId: null, sessionId: 31 });
  expect(openTargetFor(item({ kind: 'proposal' }))).toEqual({ projectId: 2, view: 'proposal', ticketId: null, sessionId: null });
});

test('a playbook change opens the playbook (Settings › Projects), not the session that made it', () => {
  expect(openTargetFor({ projectId: 3, kind: 'playbook', ticketId: 7, sessionIds: [9] })).toEqual({ projectId: 3, view: 'playbook', ticketId: null, sessionId: null });
});

test('a meeting that closed itself opens that meeting', () => {
  expect(openTargetFor({ projectId: 3, kind: 'meeting', ticketId: null, sessionIds: [], meetingId: 5 })).toEqual({ projectId: 3, view: 'meeting', ticketId: null, sessionId: null, meetingId: 5 });
});

test("the Board shows a plan in progress, and the lead's question before planning", async () => {
  const { planInProgress } = await import('../src/renderer/src/planning');
  const lead = { id: 9, role: 'lead', status: 'idle', title: 'Plan: Sort notes', character: 'Lea', createdAt: 100 } as never;
  const q = { id: 3, kind: 'question', sessionIds: [9], resolvedAt: null, text: 'Lea asks: remember the sort?' } as never;
  expect(planInProgress([lead], [], [q])).toMatchObject({ session: { id: 9 }, question: { id: 3 } });
  expect(planInProgress([{ ...(lead as object), status: 'running' } as never], [], [])).toMatchObject({ session: { id: 9 }, question: null });
  expect(planInProgress([lead], [], [])).toBeNull(); // done planning, nothing asked
  expect(planInProgress([{ ...(lead as object), status: 'running' } as never], [{ status: 'planned', createdAt: 200 } as never], [])).toBeNull(); // the plan is in
  expect(planInProgress([{ id: 4, role: 'dev', status: 'running' } as never], [], [])).toBeNull();
});
