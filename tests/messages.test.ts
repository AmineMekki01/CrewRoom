import { crew } from './harness';

test('direct message wakes an idle dev with an active ticket', async () => {
  const { team, store, opened, projectId, twoDevs } = await crew();
  const { a, amine } = await twoDevs();
  amine.opts.onEnd(); // Amine's session closed: idle
  const before = opened.length;
  team.sendMessage(projectId, 'Nora', 'Amine', 'what shape for countWords?', a.id);
  expect(opened.length).toBe(before + 1);
  expect(opened.at(-1)!.send).toHaveBeenCalledWith('Message from Nora: what shape for countWords?');
  expect(store.listMessages(projectId).at(-1)).toMatchObject({ from: 'Nora', to: 'Amine', ticketId: a.id, readAt: expect.any(Number) });
});

test('a live session gets the message at its next step', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { amine } = await twoDevs();
  team.sendMessage(projectId, 'Nora', 'Amine', 'heads up: I renamed Filters');
  expect(amine.send).toHaveBeenLastCalledWith('Message from Nora: heads up: I renamed Filters');
});

test('broadcast does not wake idle agents', async () => {
  const { team, opened, projectId, twoDevs } = await crew();
  const { amine, nora } = await twoDevs();
  amine.opts.onEnd();
  const before = opened.length;
  const noraCalls = nora.send.mock.calls.length;
  team.sendMessage(projectId, 'Nora', 'all', 'I am changing App.js styles');
  expect(opened.length).toBe(before);
  expect(nora.send.mock.calls.length).toBe(noraCalls); // not to herself
});

test('message to an agent without active work is stored unread, and read_messages returns it once', async () => {
  const { team, projectId } = await crew();
  team.sendMessage(projectId, 'Amine', 'Lea', 'can ticket 2 wait?');
  expect(team.readMessages(projectId, 'Lea')).toEqual([expect.objectContaining({ from: 'Amine', text: 'can ticket 2 wait?' })]);
  expect(team.readMessages(projectId, 'Lea')).toEqual([]);
});

test('messages to you are stored for the team chat and delivered to nobody', async () => {
  const { team, store, projectId, twoDevs } = await crew();
  const { amine, nora } = await twoDevs();
  const calls = amine.send.mock.calls.length + nora.send.mock.calls.length;
  team.sendMessage(projectId, 'Amine', 'you', 'FYI the list uses FlatList');
  expect(amine.send.mock.calls.length + nora.send.mock.calls.length).toBe(calls);
  expect(store.listMessages(projectId).at(-1)).toMatchObject({ to: 'you' });
});

test('an unknown recipient is an error', async () => {
  const { team, projectId } = await crew();
  expect(() => team.sendMessage(projectId, 'Amine', 'Bob', 'hi')).toThrow(/no character named Bob/);
});

test('six messages without work pause both and raise an alert', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { a, amine, nora } = await twoDevs();
  const alerts: string[] = [];
  team.on('alert', (x: { text: string }) => alerts.push(x.text));
  for (let i = 0; i < 6; i++) team.sendMessage(projectId, i % 2 ? 'Nora' : 'Amine', i % 2 ? 'Amine' : 'Nora', `msg ${i}`, a.id);
  expect(alerts).toEqual([expect.stringMatching(/Amine and Nora.*6 messages/)]);
  expect(amine.interrupt).toHaveBeenCalled();
  expect(nora.interrupt).toHaveBeenCalled();
  expect(() => team.sendMessage(projectId, 'Amine', 'Nora', 'one more', a.id)).toThrow(/paused/);
});

test('an edit resets the loop counter', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { a, amine } = await twoDevs();
  const alerts: unknown[] = [];
  team.on('alert', (x) => alerts.push(x));
  for (let i = 0; i < 5; i++) team.sendMessage(projectId, i % 2 ? 'Nora' : 'Amine', i % 2 ? 'Amine' : 'Nora', `m${i}`, a.id);
  amine.opts.onEvent({ kind: 'tool_call', toolUseId: 't1', name: 'Edit', input: {} });
  for (let i = 0; i < 5; i++) team.sendMessage(projectId, i % 2 ? 'Nora' : 'Amine', i % 2 ? 'Amine' : 'Nora', `n${i}`, a.id);
  expect(alerts).toEqual([]);
});

test('the user writing to a paused agent resumes the pair', async () => {
  const { team, mgr, store, projectId, twoDevs } = await crew();
  const { a } = await twoDevs();
  for (let i = 0; i < 6; i++) team.sendMessage(projectId, i % 2 ? 'Nora' : 'Amine', i % 2 ? 'Amine' : 'Nora', `msg ${i}`, a.id);
  mgr.send(store.sessionForTicket(a.id)!.id, 'Continue, decide the shape yourself.');
  expect(() => team.sendMessage(projectId, 'Amine', 'Nora', 'ok', a.id)).not.toThrow();
});

test('the user can nudge any agent from the team chat, even an idle one', async () => {
  const { team, store, opened, projectId, twoDevs } = await crew();
  const { amine } = await twoDevs();
  amine.opts.onEnd();
  const before = opened.length;
  await team.userMessage(projectId, 'Amine', 'Use FlatList, not map.', 'nudge');
  expect(opened.length).toBe(before + 1);
  expect(opened.at(-1)!.send).toHaveBeenCalledWith('Use FlatList, not map.');
  expect(store.listMessages(projectId).at(-1)).toMatchObject({ from: 'you', to: 'Amine', text: 'Use FlatList, not map.' });
});

test('stop & send interrupts first, then sends', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { b, nora } = await twoDevs();
  const work = (team as any).store.listSessions(projectId).find((s: any) => s.ticketId === b.id && s.role === 'dev');
  await team.userMessage(projectId, 'Nora', 'Stop, keep the old sort.', 'redirect', { sessionId: work.id }); // to her work, on purpose
  expect(nora.interrupt).toHaveBeenCalled();
  expect(nora.send).toHaveBeenLastCalledWith('Stop, keep the old sort.');
});

test('messaging a character who does not exist is an error; anyone else gets their chat', async () => {
  const { team, projectId, store } = await crew();
  await expect(team.userMessage(projectId, 'Nobody', 'hi', 'nudge')).rejects.toThrow(/no character Nobody/);
  await team.userMessage(projectId, 'Lea', 'hi', 'nudge');
  expect(store.listSessions(projectId).some((s) => s.role === 'chat' && s.character === 'Lea')).toBe(true);
});

test('two devs on different tickets trip the loop guard at 6, and the 6th message is held back', async () => {
  const { team, projectId, twoDevs } = await crew();
  const { a, b, amine, nora } = await twoDevs();
  const alerts: unknown[] = [];
  team.on('alert', (x) => alerts.push(x));
  for (let i = 0; i < 5; i++) {
    if (i % 2) team.sendMessage(projectId, 'Nora', 'Amine', `n${i}`, b.id);
    else team.sendMessage(projectId, 'Amine', 'Nora', `a${i}`, a.id);
  }
  expect(alerts).toEqual([]);
  team.sendMessage(projectId, 'Nora', 'Amine', 'sixth', b.id);
  expect(alerts).toHaveLength(1);
  expect(amine.send).not.toHaveBeenCalledWith('Message from Nora: sixth');
  expect(() => team.sendMessage(projectId, 'Amine', 'Nora', 'other ticket', b.id)).toThrow(/paused/);
  expect(nora.interrupt).toHaveBeenCalled();
});
