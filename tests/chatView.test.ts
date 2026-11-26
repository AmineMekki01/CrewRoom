import { expect, test } from 'vitest';
import { chatRows } from '../src/shared/chatView';
import type { Message } from '../src/shared/types';

const m = (id: number, from: string, to: string, at: number, ticketId: number | null = null): Message =>
  ({ id, projectId: 1, ticketId, from, to, text: 't', at, readAt: null });
const now = new Date(2026, 10, 23, 23, 0).getTime();
const day = (d: number, h: number, min = 0) => new Date(2026, 10, d, h, min).getTime();

test('days are separated, and messages in a row from one person to the same people group under one header', () => {
  const rows = chatRows([
    m(1, 'Nora', 'Lea', day(22, 10, 0)),
    m(2, 'Nora', 'Lea', day(22, 10, 3)),
    m(3, 'Nora', 'Kai', day(22, 10, 4)),
    m(4, 'Lea', 'Nora', day(23, 9, 0)),
    m(5, 'Lea', 'Nora', day(23, 9, 30)),
    m(6, 'you', 'Lea', day(23, 9, 31)),
  ], 'all', now);
  expect(rows.map((r) => (r.kind === 'day' ? `day:${r.label}` : `${r.message.id}${r.first ? '*' : ''}`)))
    .toEqual(['day:Yesterday', '1*', '2', '3*', 'day:Today', '4*', '5*', '6*']);
});

test('"With you" keeps only messages to or from you; older days show their date', () => {
  const rows = chatRows([m(1, 'Nora', 'Lea', day(18, 9)), m(2, 'Kai', 'you', day(18, 9, 5)), m(3, 'you', 'all', day(18, 9, 6))], 'you', now);
  expect(rows.map((r) => (r.kind === 'day' ? r.label : r.message.id))).toEqual(['Nov 18', 2, 3]);
});
