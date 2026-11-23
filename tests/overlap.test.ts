import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { crew, git } from './harness';

test("two open tickets changing the same file overlap; separate files don't", async () => {
  const c = await crew();
  const { a, b } = await c.twoDevs();
  const commit = (ticketId: number, files: Record<string, string>) => {
    const wt = c.store.getTicket(ticketId)!.worktree!;
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(wt, f), text);
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-qm', 'work']);
  };
  commit(a.id, { 'App.js': 'a change', 'a.txt': 'a' });
  commit(b.id, { 'b.txt': 'b' });
  expect(await c.team.overlaps(c.projectId, { fresh: true })).toEqual([]);
  commit(b.id, { 'App.js': 'b change' });
  expect(await c.team.overlaps(c.projectId, { fresh: true })).toEqual([{ ticketId: a.id, with: b.id, files: ['App.js'] }]);
});
