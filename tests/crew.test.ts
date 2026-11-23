import { expect, test } from 'vitest';
import { activityGroups, crewStatus, fromTemplate, TEMPLATES } from '../src/shared/crew';
import type { Session, Ticket } from '../src/shared/types';

const s = (o: Partial<Session>): Session => ({ id: 1, projectId: 1, character: 'Nora', provider: 'claude-code', nativeId: null, nativeIds: {}, model: null, status: 'idle',
  title: 't', role: 'dev', ticketId: null, cwd: null, accountId: null, learnedEvent: 0, meetingId: null, createdAt: 1, updatedAt: 1, ...o });
const t = (id: number, title: string, status: Ticket['status']) => ({ id, title, status }) as Ticket;

test('crew status: working on a ticket, waiting for you, or free; chats and meetings never count', () => {
  const sessions = [
    s({ id: 1, character: 'Nora', role: 'dev', status: 'running', ticketId: 11, updatedAt: 5 }),
    s({ id: 2, character: 'Lea', role: 'reviewer', status: 'running', ticketId: 14 }),
    s({ id: 3, character: 'Maya', role: 'designer', status: 'waiting', ticketId: 13 }),
    s({ id: 4, character: 'Amine', role: 'chat', status: 'running' }),
    s({ id: 5, character: 'Kai', role: 'qa', status: 'running', ticketId: 15 }),
    s({ id: 6, character: 'Lea', role: 'lead', status: 'running', ticketId: null, updatedAt: 1 }),
  ];
  const st = crewStatus(['Nora', 'Lea', 'Maya', 'Amine', 'Kai', 'Sam'], sessions, new Set([3]));
  expect(st.Nora).toEqual({ state: 'working', doing: 'Building #11', sessionId: 1 });
  expect(st.Lea.state).toBe('working');
  expect(st.Lea.doing).toBe('Reviewing #14'); // ticket work over a plan
  expect(st.Maya).toEqual({ state: 'waiting', doing: 'Waiting for you on #13', sessionId: 3 });
  expect(st.Kai.doing).toBe('Testing #15');
  expect(st.Amine).toEqual({ state: 'idle', doing: 'Free', sessionId: null });
  expect(st.Sam.state).toBe('idle');
});

test('activity: sessions grouped by ticket, newest first; running only keeps live work', () => {
  const tickets = [t(10, 'Note ids', 'merged'), t(11, 'Tag filter', 'in_progress')];
  const sessions = [
    s({ id: 1, ticketId: 10, status: 'idle', updatedAt: 1 }),
    s({ id: 2, ticketId: 11, status: 'running', updatedAt: 9 }),
    s({ id: 3, ticketId: 10, role: 'qa', character: 'Kai', status: 'idle', updatedAt: 3 }),
    s({ id: 4, ticketId: null, role: 'lead', character: 'Lea', status: 'idle', title: 'Plan: tags', updatedAt: 2 }),
    s({ id: 5, role: 'chat', status: 'running', updatedAt: 99 }),
  ];
  const all = activityGroups(sessions, tickets, false);
  expect(all.map((g) => [g.ticketId, g.title, g.sessions.map((x) => x.id)])).toEqual([
    [11, 'Tag filter', [2]], [10, 'Note ids', [3, 1]], [null, 'Plans and other sessions', [4]],
  ]);
  expect(activityGroups(sessions, tickets, true).map((g) => g.sessions.map((x) => x.id))).toEqual([[2]]);
});

test('a template fills everything but the name; its personality speaks of that name', () => {
  expect(TEMPLATES.map((x) => x.id)).toEqual(['dev', 'reviewer', 'qa', 'designer', 'lead', 'blank']);
  const c = fromTemplate('reviewer', 'Sara');
  expect(c).toMatchObject({ name: 'Sara', roles: ['reviewer'], tool: 'claude-code' });
  expect(c.personality.startsWith('Sara ')).toBe(true);
  expect(c.personality).not.toContain('{name}');
  expect(fromTemplate('blank', 'Sara')).toMatchObject({ roles: ['dev'], personality: '' });
});

test("waiting without a question for the user (all accounts full) isn't waiting for you; a lone idea session reads whole", () => {
  const st = crewStatus(['Nora', 'Iva'], [
    s({ id: 1, character: 'Nora', role: 'dev', status: 'waiting', ticketId: 11 }),
    s({ id: 2, character: 'Iva', role: 'ideator', status: 'running', ticketId: null }),
  ], new Set());
  expect(st.Nora).toEqual({ state: 'waiting', doing: 'Waiting on #11', sessionId: 1 });
  expect(st.Iva.doing).toBe('Thinking');
});
