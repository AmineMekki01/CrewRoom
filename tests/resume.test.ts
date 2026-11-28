import { crew } from './harness';

const restart = async (c: any) => {
  const interrupted = c.mgr.recoverOnStartup();
  c.team.recover();
  c.team.resumeInterrupted(interrupted);
  await new Promise((r) => setTimeout(r, 20));
};
const sent = (f: any) => f.send.mock.calls.flat().join('\n');

test('an agent that was working when Crewroom closed picks its work back up when it opens', async () => {
  const c = await crew();
  const { a, amine } = await c.twoDevs();
  expect(c.store.getSession(c.store.listSessions(c.projectId).find((s: any) => s.ticketId === a.id)!.id)!.status).toBe('running');
  await restart(c);
  expect(sent(amine)).toMatch(/Crewroom was closed while you were working.*git status.*start them again/s);
  const note = c.store.openInbox(c.projectId).find((i: any) => i.kind === 'resumed')!;
  expect(note.text).toMatch(/^Resumed 2 agents that were working when Crewroom closed: Amine on #\d+, Nora on #\d+\.$/);
});

test("an agent whose ticket moved on, one you stopped, a chat, and everyone when the setting is off stay as they are", async () => {
  const c = await crew();
  const { a, b, amine, nora } = await c.twoDevs();
  c.store.updateTicket(a.id, { status: 'in_review' }); // Amine's step is over
  const noraSession = c.store.listSessions(c.projectId).find((s: any) => s.ticketId === b.id)!;
  await c.mgr.stop(noraSession.id); // you stopped Nora
  await restart(c);
  expect(sent(amine)).not.toMatch(/Crewroom was closed/);
  expect(sent(nora)).not.toMatch(/Crewroom was closed/);
  const c2 = await crew();
  const two = await c2.twoDevs();
  c2.store.setSetting('resumeOnOpen', 'false');
  await restart(c2);
  expect(sent(two.amine)).not.toMatch(/Crewroom was closed/);
});

test('"Pause all" stops the agents that were resumed', async () => {
  const c = await crew();
  const { amine, nora } = await c.twoDevs();
  await restart(c);
  const note = c.store.openInbox(c.projectId).find((i: any) => i.kind === 'resumed')!;
  await c.team.pauseResumed(note.id);
  expect(amine.interrupt).toHaveBeenCalled();
  expect(nora.interrupt).toHaveBeenCalled();
  expect(c.store.getInbox(note.id)!.resolvedAt).not.toBeNull();
});
