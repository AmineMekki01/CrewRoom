import { describe, expect, test, vi } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { Memory } from '../src/core/memory/memory';
import { monthsToRollUp, ym } from '../src/core/memory/summaries';
import { crew } from './harness';

function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/notes');
  return { store, memory: new Memory(store.db, null), p: p.id };
}

describe('the summaries table', () => {
  test('putSummary writes once per (project, kind, ref) and rewrites in place', () => {
    const { memory, p } = setup();
    const a = memory.putSummary({ projectId: p, kind: 'chat', ref: '7', periodStart: 1, periodEnd: 2, text: 'first' });
    const b = memory.putSummary({ projectId: p, kind: 'chat', ref: '7', periodStart: 1, periodEnd: 3, text: 'second' });
    expect(b.id).toBe(a.id);
    expect(memory.getSummary(p, 'chat', '7')).toMatchObject({ text: 'second', periodEnd: 3 });
  });

  test('searchAll returns summaries after notes and before history', async () => {
    const { store, memory, p } = setup();
    const s = store.createSession({ projectId: p, character: 'Kai', title: 'w' });
    store.appendEvent(s.id, { kind: 'assistant_text', text: 'the export button works' });
    await memory.indexSession(s.id);
    memory.addNote({ scope: 'project', kind: 'work', projectId: p, text: 'export goes to PDF' });
    memory.putSummary({ projectId: p, kind: 'ticket', ref: '12', periodStart: 1, periodEnd: Date.now(), text: 'Built the export screen' });
    const hits = await memory.searchAll('export');
    expect(hits.map((h) => h.kind)).toEqual(['note', 'summary', 'history']);
    expect(hits[1]).toMatchObject({ ticketId: 12, projectName: 'notes', sessionId: null });
  });
});

describe('monthly rollups', () => {
  test('never the current month, and never a month already rolled up', () => {
    const { memory, p, store } = setup();
    const other = store.addProject('/tmp/other').id;
    const now = new Date(2026, 11, 2).getTime();
    memory.putSummary({ projectId: p, kind: 'ticket', ref: '1', periodStart: 0, periodEnd: new Date(2026, 9, 5).getTime(), text: 'oct' });
    memory.putSummary({ projectId: p, kind: 'chat', ref: '2', periodStart: 0, periodEnd: new Date(2026, 10, 20).getTime(), text: 'nov' });
    memory.putSummary({ projectId: other, kind: 'ticket', ref: '3', periodStart: 0, periodEnd: new Date(2026, 10, 1).getTime(), text: 'nov other' });
    memory.putSummary({ projectId: p, kind: 'ticket', ref: '4', periodStart: 0, periodEnd: new Date(2026, 11, 1).getTime(), text: 'dec' });
    memory.putSummary({ projectId: p, kind: 'month', ref: '2026-10', periodStart: 0, periodEnd: 1, text: 'done' });
    expect(monthsToRollUp(store.db, now)).toEqual([{ projectId: p, ym: '2026-11' }, { projectId: other, ym: '2026-11' }]);
    expect(ym(new Date(2026, 0, 31).getTime())).toBe('2026-01');
  });
});

const mk = (c: Awaited<ReturnType<typeof crew>>, title: string, spec: string) =>
  c.store.createTickets(c.projectId, [{ key: 'k', title, spec, acceptance: [], dependsOn: [], assignee: 'Amine' }])[0];

describe('written by the crew', () => {
  const summaryCalls = (c: Awaited<ReturnType<typeof crew>>) => c.complete.mock.calls.filter(([p]) => p.startsWith('Summarize'));

  test('a merged ticket gets one summary from its sessions; asking again adds nothing', async () => {
    const c = await crew();
    c.complete.mockImplementation(async (p: string) => (p.startsWith('Summarize') ? 'Built the export screen.' : '{"ops":[]}'));
    const t = mk(c, 'Export', 'Export notes');
    c.store.updateTicket(t.id, { status: 'merged' });
    await c.team.learning.summarizeTicket(t.id);
    await c.team.learning.summarizeTicket(t.id);
    expect(summaryCalls(c)).toHaveLength(1);
    expect(summaryCalls(c)[0][0]).toContain('Export notes');
    expect(c.team.memory.getSummary(c.projectId, 'ticket', String(t.id))?.text).toBe('Built the export screen.');
  });

  test('backfill summarizes merged tickets that have none, one at a time', async () => {
    const c = await crew();
    let running = 0, most = 0;
    c.complete.mockImplementation(async (p: string) => {
      running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running--;
      return p.startsWith('Summarize') ? 'sum' : '{"ops":[]}';
    });
    const ids = [1, 2, 3].map((i) => mk(c, `T${i}`, 's').id);
    for (const id of ids.slice(0, 2)) c.store.updateTicket(id, { status: 'merged' });
    await c.team.learning.backfillSummaries();
    expect(summaryCalls(c)).toHaveLength(2);
    expect(most).toBe(1);
    expect(c.team.memory.getSummary(c.projectId, 'ticket', String(ids[2]))).toBeUndefined();
  });

  test('a failing model is logged; nothing is thrown', async () => {
    const c = await crew();
    c.complete.mockRejectedValue(new Error('no credit'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = mk(c, 'X', 's');
    c.store.updateTicket(t.id, { status: 'merged' });
    await expect(c.team.learning.summarizeTicket(t.id)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  test("a chat's summary is rewritten as it grows, never duplicated", async () => {
    const c = await crew();
    c.complete.mockImplementation(async (p: string) => (p.startsWith('Summarize') ? `sum ${p.length}` : '{"ops":[]}'));
    const chat = c.team.chats.chatFor(c.projectId, 'Amine');
    c.store.appendEvent(chat.id, { kind: 'user_text', text: 'how does sync work?' });
    await c.team.learning.summarizeChat(chat.id);
    c.store.appendEvent(chat.id, { kind: 'assistant_text', text: 'It uses CRDTs.' });
    await c.team.learning.summarizeChat(chat.id);
    expect(c.store.db.prepare("SELECT COUNT(*) AS n FROM summaries WHERE kind = 'chat'").get()).toEqual({ n: 1 });
    expect(summaryCalls(c).at(-1)![0]).toContain('It uses CRDTs.');
  });

  test('the month rollup reads that month\'s ticket and chat summaries', async () => {
    const c = await crew();
    c.complete.mockImplementation(async (p: string) => (p.startsWith('Summarize') ? 'November: export shipped.' : '{"ops":[]}'));
    c.team.memory.putSummary({ projectId: c.projectId, kind: 'ticket', ref: '1', periodStart: 0, periodEnd: new Date(2026, 10, 5).getTime(), text: 'Built export' });
    await c.team.learning.rollUpMonths(new Date(2026, 11, 2).getTime());
    expect(summaryCalls(c)[0][0]).toContain('Built export');
    expect(c.team.memory.getSummary(c.projectId, 'month', '2026-11')?.text).toBe('November: export shipped.');
    await c.team.learning.rollUpMonths(new Date(2026, 11, 2).getTime());
    expect(summaryCalls(c)).toHaveLength(1);
  });
});
