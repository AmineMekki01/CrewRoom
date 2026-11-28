import { crew } from './harness';
import type { Feature } from '../src/shared/types';

const feats: Feature[] = [
  { title: 'Quick search', problem: 'Finding notes is slow', approach: 'Filter as you type', effort: 'S', risks: 'none' },
  { title: 'Weekly review', problem: 'Old notes get lost', approach: 'A review tab', effort: 'M', risks: 'scope' },
  { title: 'Voice notes', problem: 'Typing on the go', approach: 'Record audio', effort: 'L', risks: 'permissions' },
];

test('startImprove starts the lead and helpers without edit tools', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', ['Nora'], 'How can we make notes easier to find?');
  expect(run.lead.role).toBe('ideator');
  expect(run.helpers.map((s) => s.role)).toEqual(['helper']);
  expect(opened).toHaveLength(2);
  for (const o of opened) expect(o.opts.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']));
  expect(opened[0].opts.systemPromptAppend).toContain('propose_features');
  expect(opened[1].opts.systemPromptAppend).toMatch(/send.*ideas to Lea/s);
});

test('a helper message wakes the idle lead during an ideation run', async () => {
  const { team, opened, projectId } = await crew();
  team.startImprove(projectId, 'Lea', ['Nora'], 'q');
  opened[0].opts.onEnd(); // the lead finished its first turn
  const before = opened.length;
  team.sendMessage(projectId, 'Nora', 'Lea', 'Idea: quick search');
  expect(opened.length).toBe(before + 1);
});

test('propose_features stores a ranked proposal and stops the helpers', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', ['Nora', 'Amine'], 'q');
  team.sendMessage(projectId, 'Nora', 'Lea', 'idea 1');
  team.sendMessage(projectId, 'Amine', 'Lea', 'idea 2');
  const p = team.proposeFeatures(projectId, run.lead.id, feats);
  expect(team.listProposals(projectId)).toEqual([expect.objectContaining({ id: p.id, question: 'q', features: feats, status: 'open' })]);
  await vi.waitFor(() => { expect(opened[1].close).toHaveBeenCalled(); expect(opened[2].close).toHaveBeenCalled(); });
  expect(team.inbox(projectId)).toEqual([expect.objectContaining({ kind: 'proposal', text: expect.stringMatching(/Lea proposed 3 features/) })]);
});

test('acceptProposal turns the picked features into a plan run', async () => {
  const { team, opened, store, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', [], 'q');
  const p = team.proposeFeatures(projectId, run.lead.id, feats);
  const lead = team.acceptProposal(p.id, [0, 2], 'Keep it offline-first.');
  expect(store.getSession(lead.id)!.role).toBe('lead');
  const prompt = opened.at(-1)!.send.mock.calls[0][0] as string;
  expect(prompt).toContain('Quick search');
  expect(prompt).toContain('Voice notes');
  expect(prompt).not.toContain('Weekly review');
  expect(prompt).toContain('Keep it offline-first.');
  expect(team.listProposals(projectId)).toEqual([]);
  expect(team.inbox(projectId).filter((i) => i.text.includes('features'))).toEqual([]);
});

test('features not picked are listed in the next ideation prompt', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', [], 'q');
  team.acceptProposal(team.proposeFeatures(projectId, run.lead.id, feats).id, [0]);
  team.startImprove(projectId, 'Lea', [], 'more ideas?');
  const prompt = opened.at(-1)!.opts.systemPromptAppend;
  expect(prompt).toMatch(/Previously proposed and not picked[\s\S]*Weekly review[\s\S]*Voice notes/);
  expect(prompt).not.toMatch(/not picked[\s\S]*Quick search/);
});

test('more than 3 helpers is refused', async () => {
  const { team, projectId } = await crew();
  expect(() => team.startImprove(projectId, 'Lea', ['Nora', 'Amine', 'Nora', 'Amine'], 'q')).toThrow(/up to 3 helpers/);
});

test('the lead cannot propose while a helper is still exploring without having sent ideas', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', ['Nora'], 'q');
  expect(() => team.proposeFeatures(projectId, run.lead.id, feats)).toThrow(/Nora is still exploring/);
  team.sendMessage(projectId, 'Nora', 'Lea', 'Idea: quick search');
  expect(() => team.proposeFeatures(projectId, run.lead.id, feats)).not.toThrow();
  await vi.waitFor(() => expect(opened[1].close).toHaveBeenCalled());
});

test('a helper that finished without sending ideas does not hold the lead up', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', ['Nora'], 'q');
  opened[1].opts.onEvent({ kind: 'turn_done', isError: false, costUsd: 0, inputTokens: 0, outputTokens: 0 });
  expect(() => team.proposeFeatures(projectId, run.lead.id, feats)).not.toThrow();
});

test('crew agents cannot reach other Claude Code sessions on the machine', async () => {
  const { team, opened, projectId, twoDevs } = await crew();
  team.startImprove(projectId, 'Lea', ['Nora'], 'q');
  await twoDevs();
  for (const o of opened) expect(o.opts.disallowedTools).toEqual(expect.arrayContaining(['SendMessage', 'ListAgents']));
});

test('a helper that crashed does not hold the lead up', async () => {
  const { team, opened, projectId } = await crew();
  const run = team.startImprove(projectId, 'Lea', ['Nora'], 'q');
  opened[1].opts.onEnd('process exited');
  expect(() => team.proposeFeatures(projectId, run.lead.id, feats)).not.toThrow();
});
