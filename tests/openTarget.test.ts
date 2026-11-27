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
