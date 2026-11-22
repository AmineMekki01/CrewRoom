import { buildSystemPrompt } from '../src/core/prompts';
import type { Character, Project, Ticket } from '../src/shared/types';

const ch = (name: string, roles = ['dev']): Character => ({ name, tool: 'claude-code', roles, personality: `${name} likes small diffs.`, file: '', unsupported: false });
const project: Project = { id: 1, path: '/p/app', name: 'app', createdAt: 0, defaultBranch: 'main', maxConcurrent: 3, githubRepo: null, devCommand: null };
const ticket: Ticket = {
  id: 7, projectId: 1, title: 'Search', spec: 'Add search', acceptance: ['filters notes'], dependsOn: [], assignee: 'Amine',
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
