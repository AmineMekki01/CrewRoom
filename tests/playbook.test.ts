import { expect, test } from 'vitest';
import { openDb } from '../src/core/db';
import { Store } from '../src/core/store';
import { Playbook, SECTIONS } from '../src/core/playbook';

function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/pb');
  return { store, pb: new Playbook(store.db), p: p.id };
}

test('a playbook has plain sections that fit any project, and starts empty', () => {
  const { pb, p } = setup();
  expect(SECTIONS.map((s) => s.id)).toEqual(['about', 'setup', 'run', 'check', 'gotchas']);
  expect(pb.get(p)).toEqual([]);
  expect(pb.isEmpty(p)).toBe(true);
});

test('each change keeps who made it and why; the latest text is the one in use', () => {
  const { pb, p } = setup();
  pb.update(p, 'setup', 'conda env create -f env.yml', 'Nora', 'First setup');
  pb.update(p, 'setup', 'conda env create -f env.yml\nconda activate rnaseq', 'Kai', 'Tests failed without the env active');
  const setupNow = pb.get(p).find((s) => s.section === 'setup')!;
  expect(setupNow).toMatchObject({ text: 'conda env create -f env.yml\nconda activate rnaseq', author: 'Kai', reason: 'Tests failed without the env active' });
  expect(pb.history(p, 'setup').map((r) => r.author)).toEqual(['Kai', 'Nora']);
  expect(pb.isEmpty(p)).toBe(false);
});

test('an unchanged update records nothing; unknown sections and very long text are refused', () => {
  const { pb, p } = setup();
  pb.update(p, 'run', 'snakemake -j 4', 'Nora', 'x');
  pb.update(p, 'run', '  snakemake -j 4 ', 'Kai', 'same');
  expect(pb.history(p, 'run')).toHaveLength(1);
  expect(() => pb.update(p, 'deploy', 'x', 'Nora', 'r')).toThrow(/section/);
  expect(() => pb.update(p, 'run', 'x'.repeat(4001), 'Nora', 'r')).toThrow(/4000/);
});

test('restoring an old version is a new change, by you', () => {
  const { pb, p } = setup();
  const first = pb.update(p, 'check', 'pytest -q', 'Nora', 'First');
  pb.update(p, 'check', 'pytest -q tests/fast', 'Kai', 'Faster');
  pb.restore(p, first.id);
  expect(pb.get(p).find((s) => s.section === 'check')).toMatchObject({ text: 'pytest -q', author: 'you', reason: expect.stringMatching(/^Restored/) });
  expect(pb.history(p, 'check')).toHaveLength(3);
});

test('the prompt shows the playbook; an empty one asks the agent to write it first', () => {
  const { pb, p } = setup();
  expect(pb.promptText(p)).toMatch(/empty/i);
  expect(pb.promptText(p)).toMatch(/update_playbook/);
  pb.update(p, 'run', 'jupyter nbconvert --execute analysis.ipynb', 'Nora', 'x');
  const t = pb.promptText(p);
  expect(t).toContain('### Run it');
  expect(t).toContain('jupyter nbconvert --execute analysis.ipynb');
  expect(t).toMatch(/when .*wrong.*update_playbook/i);
});

test('removing a project removes its playbook', () => {
  const { store, pb, p } = setup();
  pb.update(p, 'about', 'An RNA-seq pipeline', 'Nora', 'x');
  store.removeProject(p);
  expect(pb.history(p, 'about')).toEqual([]);
});
