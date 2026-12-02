import { expect, test } from 'vitest';
import { openDb } from '../src/core/data/db';
import { Store } from '../src/core/data/store';
import { Playbook, SECTIONS } from '../src/core/memory/playbook';

function setup() {
  const store = new Store(openDb(':memory:'));
  const p = store.addProject('/tmp/pb');
  return { store, pb: new Playbook(store.db), p: p.id };
}

test('a playbook has plain sections that fit any project, and starts empty', () => {
  const { pb, p } = setup();
  expect(SECTIONS.map((s) => s.id)).toEqual(['about', 'setup', 'run', 'start', 'check', 'gotchas']);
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

test('an unchanged update records nothing; unknown sections and long text are refused, the whole playbook stays short', () => {
  const { pb, p } = setup();
  pb.update(p, 'run', 'snakemake -j 4', 'Nora', 'x');
  pb.update(p, 'run', '  snakemake -j 4 ', 'Kai', 'same');
  expect(pb.history(p, 'run')).toHaveLength(1);
  expect(() => pb.update(p, 'deploy', 'x', 'Nora', 'r')).toThrow(/section/);
  expect(() => pb.update(p, 'run', 'x'.repeat(1501), 'Nora', 'r')).toThrow(/1500/);
  for (const s of ['about', 'setup', 'check']) pb.update(p, s, 'y'.repeat(1400), 'Nora', 'r');
  expect(() => pb.update(p, 'gotchas', 'z'.repeat(1000), 'Nora', 'r')).toThrow(/5000/);
});

test("a change made from an old copy is refused and shows what changed, so two agents never drop each other's fixes", () => {
  const { pb, p } = setup();
  const seen = pb.update(p, 'setup', 'pip install -r requirements.txt', 'Nora', 'First');
  pb.update(p, 'setup', 'pip install -r requirements.txt\nexport DATA=/data', 'Kai', 'Pipeline needs DATA');
  expect(() => pb.update(p, 'setup', 'pip install -e .', 'Lea', 'Editable install', seen.id))
    .toThrow(/changed since you read it by Kai \(Pipeline needs DATA\)[\s\S]*export DATA=\/data/);
  const latest = pb.history(p, 'setup')[0];
  expect(pb.update(p, 'setup', 'pip install -e .\nexport DATA=/data', 'Lea', 'Editable install', latest.id).author).toBe('Lea');
  // A section nobody wrote yet: written from "nothing seen".
  expect(pb.update(p, 'run', 'make all', 'Lea', 'First', null).text).toBe('make all');
  expect(() => pb.update(p, 'run', 'make', 'Kai', 'x', null)).toThrow(/changed since you read it/);
});

test('a cleared section keeps its history reachable', () => {
  const { pb, p } = setup();
  pb.update(p, 'gotchas', 'Port 4100 is taken by the docs server', 'Nora', 'x');
  pb.update(p, 'gotchas', '', 'you', 'Cleared');
  expect(pb.get(p)).toEqual([]);
  expect(pb.latest(p).map((r) => [r.section, r.text])).toEqual([['gotchas', '']]);
});

test('restoring an old version is a new change, by you', () => {
  const { pb, p } = setup();
  const first = pb.update(p, 'check', 'pytest -q', 'Nora', 'First');
  pb.update(p, 'check', 'pytest -q tests/fast', 'Kai', 'Faster');
  pb.restore(p, first.id);
  expect(pb.get(p).find((s) => s.section === 'check')).toMatchObject({ text: 'pytest -q', author: 'you', reason: expect.stringMatching(/^Restored/) });
  expect(pb.history(p, 'check')).toHaveLength(3);
});

test('an empty playbook: the dev and QA (in their sandboxed copies) work it out; others read files only; chats get nothing', () => {
  const { pb, p } = setup();
  expect(pb.promptText(p, 'discover')).toMatch(/empty[\s\S]*try the commands[\s\S]*update_playbook/i);
  const lead = pb.promptText(p, 'maintain');
  expect(lead).toMatch(/empty/i);
  expect(lead).toMatch(/do not run setup/i);
  expect(lead).not.toMatch(/try the commands/i);
  expect(pb.promptText(p, 'read')).toBe('');
});

test('a written playbook is hints to check, never a reason to run a downloaded script; chats only read it', () => {
  const { pb, p } = setup();
  pb.update(p, 'run', 'jupyter nbconvert --execute analysis.ipynb', 'Nora', 'x');
  const t = pb.promptText(p, 'discover');
  expect(t).toContain('### Run it');
  expect(t).toContain('jupyter nbconvert --execute analysis.ipynb');
  expect(t).toMatch(/hints/i);
  expect(t).toMatch(/never run a command that downloads and runs a script/i);
  expect(t).toMatch(/when .*wrong.*update_playbook/i);
  expect(t).toMatch(/check a change/i);
  const chat = pb.promptText(p, 'read');
  expect(chat).toContain('jupyter nbconvert');
  expect(chat).not.toMatch(/update_playbook/);
  expect(chat).toMatch(/tell the user/i);
});

test('removing a project removes its playbook', () => {
  const { store, pb, p } = setup();
  pb.update(p, 'about', 'An RNA-seq pipeline', 'Nora', 'x');
  store.removeProject(p);
  expect(pb.history(p, 'about')).toEqual([]);
});

test('a partly written playbook names the empty sections, and the dev and QA make Run it and Check a change match what they ran', () => {
  const { pb, p } = setup();
  pb.update(p, 'setup', 'npm install', 'you', 'Edited by you');
  const dev = pb.promptText(p, 'discover');
  expect(dev).toMatch(/still empty: What this is, Run it, Check a change, Gotchas\./i);
  expect(dev).not.toMatch(/still empty:[^.]*Start command/i);
  expect(dev).toMatch(/before you hand in your work[\s\S]*run it[\s\S]*check a change[\s\S]*what you actually ran/i);
  const lead = pb.promptText(p, 'maintain');
  expect(lead).toMatch(/still empty/i);
  expect(lead).not.toMatch(/before you hand in your work/i);
});

test('a detected Start command alone still counts as an empty playbook: the first dev works the rest out', () => {
  const { pb, p } = setup();
  pb.update(p, 'start', 'npm run dev -- --port $PORT', 'Crewroom', 'Found in the project files');
  const dev = pb.promptText(p, 'discover');
  expect(dev).toMatch(/is empty[\s\S]*try the commands/i);
  expect(dev).toContain('npm run dev -- --port $PORT');
});
