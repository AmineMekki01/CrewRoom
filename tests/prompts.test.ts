import { buildSystemPrompt } from '../src/core/crew/prompts';
import type { Character, Project, Ticket } from '../src/shared/types';

const ch = (name: string, roles = ['dev']): Character => ({ name, tool: 'claude-code', roles, personality: `${name} likes small diffs.`, file: '', unsupported: false });
const project: Project = { id: 1, path: '/p/app', name: 'app', createdAt: 0, maxConcurrent: 3, safety: 'balanced',
  repos: [{ id: 1, projectId: 1, name: 'app', path: '/p/app', kind: 'app', defaultBranch: 'main', githubRepo: null, host: null, startCommand: null, testing: 'web', position: 0, copyFiles: [], setupCommand: null, checks: [], mergingDeploys: false, runsWith: [], appEnv: [] }] };
const ticket: Ticket = { origin: 'plan', needsDesign: false, needsNative: false, packages: null, designer: null, designBrief: null, touches: [], size: null, handin: null,
  id: 7, projectId: 1, repoId: 1, parts: [{ repoId: 1, pr: null, mergedAt: null, checks: null, comments: null, approval: null }], title: 'Search', spec: 'Add search', acceptance: ['filters notes'], dependsOn: [], assignee: 'Amine',
  status: 'in_progress', notes: '', branch: 'swarm/7-search', worktree: '/w/7', port: 4100, createdAt: 0, updatedAt: 0,
  issue: null, pr: null, reviewer: null, qa: null, failures: 0, verdicts: [], round: 1, appRound: 0,
};

test('dev prompt has personality, ticket checklist, branch and roster', () => {
  const p = buildSystemPrompt({
    character: ch('Amine'), role: 'dev', project, ticket, devs: ['Amine', 'Nora'],
    roster: [{ name: 'Nora', ticket: '#3 "Word count"', status: 'in_progress' }], scratchDir: '/h/tmp/1/7',
  });
  expect(p).toContain('/h/tmp/1/7');
  expect(p).toContain('Amine likes small diffs.');
  expect(p).toContain('in_review');
  expect(p).toContain('- [ ] filters notes');
  expect(p).toContain('swarm/7-search');
  expect(p).toContain('- Nora: #3 "Word count" (in_progress)');
});

test('lead prompt names create_tickets and the devs', () => {
  const p = buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine', 'Nora'], roster: [] });
  expect(p).toContain('create_tickets');
  expect(p).toContain('Amine, Nora');
  expect(p).not.toContain('in_review');
});

const STYLE = 'Write like a senior colleague: short, clear, direct.';

test('dev, reviewer and QA prompts carry the style block; the lead and helpers do not', () => {
  for (const role of ['dev', 'reviewer', 'qa'] as const) {
    expect(buildSystemPrompt({ character: ch('Amine'), role, project, ticket, devs: [], roster: [], hasBrowserTests: true })).toContain(STYLE);
  }
  expect(buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [], hasBrowserTests: true })).not.toContain(STYLE);
});

test('the lead is told to set up browser tests first when there are none', () => {
  const p = buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [], hasBrowserTests: false });
  expect(p).toContain('This repo has no browser tests yet. Make the first ticket set up Playwright tests');
  expect(buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [], hasBrowserTests: true }))
    .not.toContain('no browser tests yet');
});

test('the dev is told to write browser tests when the repo has them, and to prove it works', () => {
  const p = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], hasBrowserTests: true });
  expect(p).toContain('Write Playwright tests for the acceptance criteria');
  expect(p).toMatch(/what.*how_tested/s);
});

test('agents are only asked for proof when they can make it, and told to screenshot without a file name', () => {
  const can = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], hasBrowserTests: true, canProve: true });
  expect(can).toContain('browser_take_screenshot (no filename)');
  for (const role of ['dev', 'reviewer', 'qa'] as const) {
    const cant = buildSystemPrompt({ character: ch('Amine'), role, project, ticket, devs: [], roster: [], hasBrowserTests: true, canProve: false });
    expect(cant).not.toContain('browser_take_screenshot');
    expect(cant).not.toContain('start_app');
  }
});

test('memory goes in grouped, with ids and the hint rule; nothing when empty', () => {
  const note = (id: number, text: string) => ({ id, text } as any);
  const p = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [],
    memory: { preferences: [note(3, 'No new dependencies without asking.')], lessons: [], project: [note(12, 'Settings rows use C.muted')] } });
  expect(p).toContain('## What the team remembers');
  expect(p).toContain('Hints from past work, not facts: check the code before relying on one.');
  expect(p).toContain("The user's preferences:\n- [n3] No new dependencies without asking.");
  expect(p).toContain('This project:\n- [n12] Settings rows use C.muted');
  expect(p).not.toContain('Your lessons:');
  const none = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], memory: { preferences: [], lessons: [], project: [] } });
  expect(none).not.toContain('What the team remembers');
});

test('AGENTS.md is included only when there is no CLAUDE.md', async () => {
  const { readAgentsMd } = await import('../src/core/crew/prompts');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/agents-`);
  expect(readAgentsMd(dir)).toBeUndefined();
  fs.writeFileSync(`${dir}/AGENTS.md`, 'Use pnpm.');
  expect(readAgentsMd(dir)).toBe('Use pnpm.');
  const p = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], agentsMd: 'Use pnpm.' });
  expect(p).toContain('## Project rules (AGENTS.md)\nUse pnpm.');
  fs.writeFileSync(`${dir}/CLAUDE.md`, 'Claude Code loads this itself.');
  expect(readAgentsMd(dir)).toBeUndefined();
});

test('agents on a ticket know the machine, run tests through run_tests and never leave servers running', () => {
  for (const role of ['dev', 'reviewer', 'qa', 'designer'] as const) {
    const p = buildSystemPrompt({ character: ch('Amine'), role, project, ticket, devs: [], roster: [] });
    expect(p).toContain('## This machine\nmacOS');
    expect(p).toContain("sed -i ''");
    expect(p).toContain('Never start servers or long-running processes in your shell');
  }
  expect(buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [] })).toContain('run_tests');
  expect(buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [] })).not.toContain('## This machine');
});

test('devs find the cause and push back with evidence; reviewers and QA check it and say what they could not verify', () => {
  const dev = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [] });
  expect(dev).toContain('first reproduce it or find the cause');
  expect(dev).toContain("don't change code for it");
  for (const role of ['reviewer', 'qa'] as const) {
    const p = buildSystemPrompt({ character: ch('Lea'), role, project, ticket: { ...ticket, notes: 'Kai\'s port error comes from the sandbox, not the config: see run_tests output.' }, devs: [], roster: [] });
    expect(p).toContain('check the evidence');
    expect(p).toContain('unverified');
    expect(p).toContain("## Latest note on this ticket\nKai's port error comes from the sandbox");
  }
});

test('QA reports crashes even from odd test data; devs record their change being used', () => {
  expect(buildSystemPrompt({ character: ch('Kai'), role: 'qa', project, ticket, devs: [], roster: [], canProve: true })).toContain('A crash, an error screen or an error in the console is always a finding');
  expect(buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], canProve: true })).toContain('your change being used');
});

test('the project playbook goes into every working prompt', () => {
  const p = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [], playbook: '## Project playbook\n### Run it\nsnakemake -j 4' });
  expect(p).toContain('### Run it');
  expect(p).toContain('snakemake -j 4');
});

test('review and QA hunt fake tests, hidden errors and work nobody asked for; the reviewer goes criterion by criterion', () => {
  for (const role of ['reviewer', 'qa'] as const) {
    const p = buildSystemPrompt({ character: ch('Lea', [role]), role, project, ticket, devs: [], roster: [] });
    expect(p).toMatch(/swallow/);
    expect(p).toMatch(/fallback/);
  }
  const r = buildSystemPrompt({ character: ch('Lea', ['reviewer']), role: 'reviewer', project, ticket, devs: [], roster: [] });
  expect(r).toMatch(/duplicates/);
  expect(r).toMatch(/nobody asked for/);
  expect(r).toMatch(/every acceptance criterion in criteria/);
});

test('devs prove a bug fix with a test that fails without it, ask instead of guessing, and say why, what to check and what they decided', () => {
  const p = buildSystemPrompt({ character: ch('Amine'), role: 'dev', project, ticket, devs: [], roster: [] });
  expect(p).toMatch(/fails without the fix/);
  expect(p).toMatch(/ask_human/);
  expect(p).toMatch(/assumption/);
  expect(p).toMatch(/why, check and decisions/);
});

test('the lead explores first, asks about real choices, and keeps tickets small', () => {
  const p = buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [] });
  expect(p).toMatch(/Explore the code first/);
  expect(p).toMatch(/ask_human/);
  expect(p).toMatch(/400 changed lines/);
});

test('the lead asks all its questions at once and waits for the answer before planning', () => {
  const p = buildSystemPrompt({ character: ch('Lea', ['lead']), role: 'lead', project, devs: ['Amine'], roster: [] });
  expect(p).toMatch(/in one ask_human call/);
  expect(p).toMatch(/end your turn/);
});

test("QA doesn't redo by hand what the tests already prove, and screenshots only what they can't show, at the size users use", () => {
  const p = buildSystemPrompt({ character: ch('Kai', ['qa']), role: 'qa', project, ticket, devs: [], roster: [] });
  expect(p).toMatch(/already prove/);
  expect(p).toMatch(/at most 6\s+screenshots/);
  expect(p).toMatch(/phone size for a mobile app/);
});

test("QA doesn't fail a ticket over its own tools: only for what a user of the app could hit", () => {
  const p = buildSystemPrompt({ character: ch('Kai', ['qa']), role: 'qa', project, ticket, devs: [], roster: [] });
  expect(p).toMatch(/your own tools fail/);
  expect(p).toMatch(/not a failed scenario/);
});
