import { expect, test } from 'vitest';
import { ago, inboxSections } from '../src/shared/inboxView';
import type { InboxItem } from '../src/shared/types';

const item = (id: number, kind: InboxItem['kind'], createdAt: number): InboxItem =>
  ({ id, projectId: 1, kind, sessionIds: [], ticketId: null, requestId: null, text: '', options: null, answer: null, createdAt, resolvedAt: null, meetingId: null });

test('what needs you comes first, most urgent kind first then newest; what the crew learned is an update', () => {
  const s = inboxSections([item(1, 'memory', 50), item(2, 'alert', 90), item(3, 'review', 10), item(4, 'question', 20),
    item(5, 'permission', 5), item(6, 'plan', 30), item(7, 'memory', 60), item(8, 'question', 40)]);
  expect(s.needsYou.map((i) => i.id)).toEqual([5, 8, 4, 3, 6, 2]);
  expect(s.updates.map((i) => i.id)).toEqual([7, 1]);
});

test('times read like a person would say them', () => {
  const now = new Date(2026, 10, 23, 23, 0).getTime();
  expect(ago(now - 20_000, now)).toBe('just now');
  expect(ago(now - 10 * 60_000, now)).toBe('10 min ago');
  expect(ago(now - 3 * 3600_000, now)).toBe('3 h ago');
  expect(ago(new Date(2026, 10, 22, 9, 0).getTime(), now)).toBe('yesterday');
  expect(ago(new Date(2026, 10, 18, 9, 0).getTime(), now)).toBe('Nov 18');
});
