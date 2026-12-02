import { expect, test } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { Memory } from '../src/core/memory/memory';
import { overview } from '../src/core/memory/overview';

function setup() {
  const store = new Store(openDb(':memory:'));
  return { store, memory: new Memory(store.db, null) };
}
const draft = (title: string) => ({ key: title, title, spec: 's', acceptance: [], dependsOn: [], assignee: 'Kai' });

test("each visible project's open tickets by status, never the home project", () => {
  const { store, memory } = setup();
  const p = store.addProject('/w/morrow');
  store.homeProject(`${require('node:os').tmpdir()}/chief-${Date.now()}`);
  const [a, b] = store.createTickets(p.id, [draft('Dark mode'), draft('Sync')]);
  store.updateTicket(a.id, { status: 'in_progress' });
  store.updateTicket(b.id, { status: 'in_qa' });
  memory.addNote({ scope: 'user', kind: 'preference', text: 'Keep PRs small' });
  const o = overview(store, memory, new Date(2026, 11, 2).getTime());
  expect(o).toContain('2026-12-02');
  expect(o).toContain('morrow (/w/morrow)');
  expect(o).toMatch(/in progress: #\d+ Dark mode/);
  expect(o).toMatch(/in QA: #\d+ Sync/);
  expect(o).toContain('Keep PRs small');
  expect(o).not.toContain('Chief');
});

test('the last 5 merged tickets with the first line of their summaries', () => {
  const { store, memory } = setup();
  const p = store.addProject('/w/morrow');
  const ts = store.createTickets(p.id, Array.from({ length: 7 }, (_, i) => draft(`T${i}`)));
  for (const t of ts) {
    store.updateTicket(t.id, { status: 'merged' });
    memory.putSummary({ projectId: p.id, kind: 'ticket', ref: String(t.id), periodStart: 0, periodEnd: t.id, text: `Did ${t.title}.\nMore detail.` });
  }
  const o = overview(store, memory, Date.now());
  expect(o).toContain('Did T6.');
  expect(o).toContain('Did T2.');
  expect(o).not.toContain('Did T1.');
  expect(o).not.toContain('More detail.');
});

test('stays under 12000 characters with 50 projects', () => {
  const { store, memory } = setup();
  for (let i = 0; i < 50; i++) {
    const p = store.addProject(`/w/project-${i}`);
    const ts = store.createTickets(p.id, Array.from({ length: 8 }, (_, j) => draft(`A long ticket title number ${j} ${'x'.repeat(60)}`)));
    ts.forEach((t, j) => store.updateTicket(t.id, { status: j < 5 ? 'merged' : 'in_progress' }));
  }
  expect(overview(store, memory, Date.now()).length).toBeLessThanOrEqual(12_000);
});
