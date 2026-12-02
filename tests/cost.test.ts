import { crew } from './harness';
import { addTurns } from '../src/core/crew/cost';

const turn = (ts: number, costUsd: number, inputTokens = 0, outputTokens = 0) => ({ ts, costUsd, inputTokens, outputTokens });

test("a session's cost is its running total, counted again from zero when the tool restarts", () => {
  // Claude and OpenCode report the session's total so far; a restarted process starts again from 0.
  expect(addTurns([turn(1, 0.5, 10, 100), turn(2, 0.6, 5, 50), turn(3, 0.2, 1, 10), turn(4, 0.3)])).toEqual({ usd: 0.9, inputTokens: 16, outputTokens: 160 });
  // Only what was spent from `since` counts (the day's spend), without the turns before it.
  expect(addTurns([turn(1, 0.5), turn(10, 0.8, 3, 30)], 5)).toEqual({ usd: 0.3, inputTokens: 3, outputTokens: 30 });
});

test('each ticket adds up what everyone on it spent, by person', async () => {
  const c = await crew();
  const { a, b, amine, nora } = await c.twoDevs();
  amine.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0.4, inputTokens: 100, outputTokens: 2000 });
  amine.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 1.0, inputTokens: 50, outputTokens: 1000 });
  nora.opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0.25, inputTokens: 10, outputTokens: 500 });
  const costs = c.team.ticketCosts(c.projectId);
  expect(costs[a.id]).toMatchObject({ usd: 1.0, inputTokens: 150, outputTokens: 3000, billed: false, tokensOnly: false });
  expect(costs[a.id].by).toEqual([{ character: 'Amine', role: 'dev', usd: 1.0, inputTokens: 150, outputTokens: 3000, tokensOnly: false }]);
  expect(costs[b.id].usd).toBeCloseTo(0.25);
});

test('how a cost reads: worth at API prices, who paid, and tokens when Codex gives no $', async () => {
  const { spendLine, spendShort, spendBy } = await import('../src/shared/spend');
  const s = { usd: 2.14, inputTokens: 1200, outputTokens: 60000, billed: false, tokensOnly: true, by: [
    { character: 'Nora', role: 'dev', usd: 1.57, inputTokens: 1000, outputTokens: 40000, tokensOnly: false },
    { character: 'Kai', role: 'qa', usd: 0, inputTokens: 200, outputTokens: 120000, tokensOnly: true },
  ] };
  expect(spendLine(s)).toBe('$2.14 at API prices, covered by your subscription · 61k tokens (plus Codex work, tokens only)');
  expect(spendLine({ ...s, billed: true, tokensOnly: false })).toBe('$2.14 at API prices, billed to your API key · 61k tokens');
  expect(spendLine({ ...s, usd: 0 })).toBe('61k tokens (no $ reported)');
  expect(spendShort(s)).toBe('$2.14');
  expect(spendBy(s)).toEqual(['Nora built $1.57', 'Kai QA 120k tokens']);
});

test('a process restart is marked, so a new total higher than the old one still counts in full', () => {
  expect(addTurns([turn(1, 0.5), { ts: 2, restart: true } as any, turn(3, 0.8)])).toMatchObject({ usd: 1.3 });
});

test('events can be listed by kind and time without reading the whole table', async () => {
  const c = await crew();
  const idx = (c.store.db.prepare("PRAGMA index_list('events')").all() as { name: string }[]).map((r) => r.name);
  expect(idx).toContain('events_by_kind_ts');
});

test("closing a session mid-turn stops the turn first, so the tool reports what it cost before it closes", async () => {
  const c = await crew();
  const { amine } = await c.twoDevs();
  const s = c.store.listSessions(c.projectId).find((x: any) => x.character === 'Amine' && x.role === 'dev')!;
  expect(c.store.getSession(s.id)!.status).toBe('running');
  c.mgr.close(s.id);
  expect(amine.interrupt).toHaveBeenCalled();
  await vi.waitFor(() => expect(amine.close).toHaveBeenCalled());
  expect(amine.interrupt.mock.invocationCallOrder[0]).toBeLessThan(amine.close.mock.invocationCallOrder[0]);
});
