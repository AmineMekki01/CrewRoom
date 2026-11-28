import { crew } from './harness';
import { StuckWatch, REPEAT_LIMIT, CALL_LIMIT } from '../src/core/stuck';

describe('StuckWatch', () => {
  test('the same call with the same input 5 times in a row looks stuck; a different call in between resets it', () => {
    const w = new StuckWatch();
    for (let i = 1; i < REPEAT_LIMIT; i++) expect(w.call(1, 'dev', 'Bash', { command: 'npm test' })).toBeNull();
    expect(w.call(1, 'dev', 'Bash', { command: 'npm test' })).toMatch(/same step 5 times in a row/);
    const v = new StuckWatch();
    for (let i = 0; i < 4; i++) v.call(2, 'dev', 'Bash', { command: 'npm test' });
    v.call(2, 'dev', 'Edit', { file_path: 'a.js' });
    expect(v.call(2, 'dev', 'Bash', { command: 'npm test' })).toBeNull();
  });

  test('150 calls without a commit looks stuck for a dev; a commit starts the count again', () => {
    const w = new StuckWatch();
    for (let i = 1; i < CALL_LIMIT; i++) expect(w.call(1, 'dev', 'Read', { file_path: `f${i}` })).toBeNull();
    w.call(1, 'dev', 'Bash', { command: 'git add -A && git commit -qm "x"' });
    for (let i = 1; i < CALL_LIMIT; i++) expect(w.call(1, 'dev', 'Read', { file_path: `g${i}` })).toBeNull();
    expect(w.call(1, 'dev', 'Read', { file_path: 'last' })).toMatch(/150 tool calls without a commit/);
    const qa = new StuckWatch();
    for (let i = 1; i < CALL_LIMIT; i++) qa.call(3, 'qa', 'Read', { file_path: `f${i}` });
    expect(qa.call(3, 'qa', 'Read', { file_path: 'last' })).toMatch(/150 tool calls on this ticket/);
  });
});

describe('the stuck guard', () => {
  const stuck = async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    for (let i = 0; i < REPEAT_LIMIT; i++) amine.opts.onEvent({ kind: 'tool_call', toolUseId: `t${i}`, name: 'Bash', input: { command: 'npm test' } });
    await new Promise((r) => setTimeout(r, 0));
    const item = c.store.openInbox(c.projectId).find((i) => i.kind === 'stuck')!;
    return { c, a, amine, item };
  };

  test('pauses only that agent and asks the user to continue or stop', async () => {
    const { c, a, amine, item } = await stuck();
    expect(item).toMatchObject({ ticketId: a.id, options: ['Continue', 'Stop'] });
    expect(item.text).toMatch(/^Amine looks stuck on #\d+: ran the same step 5 times in a row \(Bash: npm test\)\. The work so far is kept\./);
    expect(amine.interrupt).toHaveBeenCalled();
    // A second trip while paused files nothing new.
    for (let i = 0; i < REPEAT_LIMIT; i++) amine.opts.onEvent({ kind: 'tool_call', toolUseId: `u${i}`, name: 'Bash', input: { command: 'npm test' } });
    expect(c.store.openInbox(c.projectId).filter((i) => i.kind === 'stuck')).toHaveLength(1);
  });

  test('Continue wakes it with why it was paused, and the count starts again', async () => {
    const { c, item } = await stuck();
    c.team.answer(item.id, 'Continue');
    const sent = c.opened.flatMap((o) => o.send.mock.calls.flat()).join('\n');
    expect(sent).toMatch(/You were paused because you ran the same step 5 times in a row.*Step back/s);
    expect(c.store.getInbox(item.id)!.resolvedAt).not.toBeNull();
  });

  test('Stop blocks the ticket with the reason and closes the session', async () => {
    const { c, a, amine, item } = await stuck();
    c.team.answer(item.id, 'Stop');
    expect(c.store.getTicket(a.id)).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/^Stopped by you: Amine looked stuck \(ran the same step/) });
    expect(amine.close).toHaveBeenCalled();
  });
});
