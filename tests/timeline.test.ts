import { expect, test } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { timeline, timelineText } from '../src/core/crew/timeline';

test("timeline lists a character's tickets newest first with role, status, PR and result", async () => {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/tl').id;
  const d = (title: string, assignee: string) => ({ key: title, title, spec: 's', acceptance: ['a'], dependsOn: [], assignee });
  const [a, b, c] = store.createTickets(p, [d('Word count', 'Amine'), d('Quick add', 'Nora'), d('Clear search', 'Amine')]);
  store.updateTicket(a.id, { status: 'merged', pr: 10, verdicts: [{ by: 'Lea', step: 'review', ok: true, notes: '', at: 1, summary: 'Clean.' }] });
  await new Promise((r) => setTimeout(r, 3));
  store.updateTicket(b.id, { reviewer: 'Amine', status: 'in_review', pr: 11 });
  await new Promise((r) => setTimeout(r, 3));
  store.updateTicket(c.id, { status: 'in_qa', pr: 12, verdicts: [{ by: 'Kai', step: 'qa', ok: false, notes: '', at: 2, summary: 'Spaces only fails.', results: [{ name: 'a', ok: true }, { name: 'b', ok: false }] }] });
  const items = timeline(store, p, 'Amine');
  expect(items.map((i) => [i.ticketId, i.role, i.status, i.pr, i.result])).toEqual([
    [c.id, 'dev', 'in_qa', 12, 'QA 1/2: Spaces only fails.'],
    [b.id, 'reviewer', 'in_review', 11, null],
    [a.id, 'dev', 'merged', 10, 'review approved: Clean.'],
  ]);
  expect(timelineText(items).split('\n')[0]).toMatch(new RegExp(`^- #${c.id} Clear search — you built it · in QA · PR #12 · QA 1/2: Spaces only fails\\. · `));
  expect(timeline(store, p, 'Kai')).toEqual([]);
});
