import { crew } from './harness';
import { StuckWatch, REPEAT_LIMIT, CALL_LIMIT, CHECK_CALL_LIMIT } from '../src/core/guards/stuck';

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
  });

  test('QA and reviewers get more room (a thorough check is 100-140 calls): 250 on one ticket', () => {
    const qa = new StuckWatch();
    for (let i = 1; i < CHECK_CALL_LIMIT; i++) expect(qa.call(3, 'qa', 'Read', { file_path: `f${i}` })).toBeNull();
    expect(qa.call(3, 'qa', 'Read', { file_path: 'last' })).toMatch(/250 tool calls on this ticket/);
  });

  test('pressing a key or waiting again and again is normal (a keyboard test tabs through a sheet); 20 in a row is a loop', () => {
    const w = new StuckWatch();
    for (let i = 1; i < 20; i++) expect(w.call(1, 'qa', 'mcp__playwright__browser_press_key', { key: 'Tab' })).toBeNull();
    expect(w.call(1, 'qa', 'mcp__playwright__browser_press_key', { key: 'Tab' })).toMatch(/same step 20 times in a row/);
    const v = new StuckWatch();
    for (let i = 1; i < 20; i++) expect(v.call(1, 'qa', 'mcp__playwright__browser_wait_for', { time: 1 })).toBeNull();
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
    expect(amine.close).toHaveBeenCalled();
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

  test('Continue still wakes it after Crewroom restarted (the pause lived in memory)', async () => {
    const { c, item } = await stuck();
    c.mgr.release(item.sessionIds[0]); // a restart: nothing is held any more
    c.team.answer(item.id, 'Continue');
    await new Promise((r) => setTimeout(r, 10));
    const sent = c.opened.flatMap((o) => o.send.mock.calls.flat()).join('\n');
    expect(sent).toMatch(/You were paused because you ran the same step 5 times in a row.*Step back/s);
  });

  test('Stop blocks the ticket with the reason and closes the session', async () => {
    const { c, a, amine, item } = await stuck();
    c.team.answer(item.id, 'Stop');
    expect(c.store.getTicket(a.id)).toMatchObject({ status: 'blocked', notes: expect.stringMatching(/^Stopped by you: Amine looked stuck \(ran the same step/) });
    expect(amine.close).toHaveBeenCalled();
  });
});

describe('stuck guard (review fixes)', () => {
  const stuck = async () => {
    const c = await crew();
    const { a, amine } = await c.twoDevs();
    for (let i = 0; i < REPEAT_LIMIT; i++) amine.opts.onEvent({ kind: 'tool_call', toolUseId: `t${i}`, name: 'Bash', input: { command: 'npm test' } });
    await new Promise((r) => setTimeout(r, 0));
    const item = c.store.openInbox(c.projectId).find((i) => i.kind === 'stuck')!;
    return { c, a, amine, item };
  };
  const sent = (c: any) => c.opened.flatMap((o: any) => o.send.mock.calls.flat()).join('\n');

  test("a teammate's message doesn't wake a paused agent: it gets it after Continue", async () => {
    const { c, a, item } = await stuck();
    c.team.sendMessage(c.projectId, 'Nora', 'Amine', 'try the other port', a.id);
    expect(sent(c)).not.toMatch(/try the other port/);
    c.team.answer(item.id, 'Continue');
    expect(sent(c)).toMatch(/try the other port/);
    expect(sent(c)).toMatch(/You were paused because/);
  });

  test('a stuck item goes away when its ticket changes, and a late Continue does nothing', async () => {
    const { c, a, item } = await stuck();
    c.team.blockTicket(a.id, 'blocked by hand');
    expect(c.store.getInbox(item.id)!.resolvedAt).not.toBeNull();
    const before = sent(c);
    c.team.answer(item.id, 'Continue');
    expect(sent(c)).toBe(before);
  });

  test('typed "stop" stops, whatever its case', async () => {
    const { c, a, item } = await stuck();
    c.team.answer(item.id, ' stop. ');
    expect(c.store.getTicket(a.id)!.status).toBe('blocked');
  });

  test('a commit through any tool that runs commands, or with git -C, starts the count again', () => {
    const w = new StuckWatch();
    for (let i = 1; i < CALL_LIMIT; i++) w.call(1, 'dev', 'Read', { file_path: `f${i}` });
    expect(w.call(1, 'dev', 'execute', { command: 'git -C /wt commit -qm x' })).toBeNull();
    for (let i = 1; i < CALL_LIMIT; i++) expect(w.call(1, 'dev', 'Read', { file_path: `g${i}` })).toBeNull();
  });
});

test("dismissing a dev's question wakes it to go with its own recommendation", async () => {
  const c = await crew();
  const { a, amine } = await c.twoDevs();
  const dev = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id && s.role === 'dev')!;
  const q = c.team.askHuman(c.projectId, dev.id, 'Amine', 'Web or native?', ['web', 'native']);
  c.team.dismiss(q);
  expect(c.opened.flatMap((o: any) => o.send.mock.calls.flat()).join('\n')).toMatch(/didn't answer your question.*the option you recommended/s);
  void amine;
});
