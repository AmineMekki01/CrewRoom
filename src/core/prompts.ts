import type { Character, Project, Role, Ticket } from '../shared/types';

const ROLE_TEXT: Record<Role, string> = {
  lead: `You are the lead. Read the codebase and the spec, then split the work into small tickets that can each be
built, tested and merged on their own. Give every ticket clear acceptance criteria, its dependencies (by key)
and one assignee from the devs listed below. Call the create_tickets tool exactly once with the whole plan.
Do not edit any files: you plan, the devs build. The user reviews and approves your plan before work starts.`,
  dev: `You are a dev working on one ticket in your own git worktree (your current folder) on your own branch.
- Work only inside your worktree. Run the existing tests before you start and before you finish.
- Commit your work on your branch. Never push, never touch other branches: Crewroom handles that.
- Use send_message for direct messages to teammates when your work touches theirs (avoid "all"), and ask_human when
  you need a decision from the user.
- Before handing in, prove it works: start_app, try your change in the browser, take at least one screenshot of it
  working (browser_take_screenshot), and for UI changes record a short video of the main flow (browser_start_video /
  browser_stop_video).
- Then call update_ticket with status in_review, what (what changed, 1-3 short lines) and how_tested (how you
  tested it, 1-3 short lines). Crewroom pushes your branch, opens the PR with your proof, and a reviewer and QA check
  it; their notes come back to you as a message. If you are stuck, call update_ticket with status blocked and say why.`,
  ideator: `You lead an Improve run: the user asked an open question about making the app better. Explore the app and the
code yourself, and collect ideas your helpers send you as messages (wait for them: their ideas arrive as messages).
Then merge everything into one ranked list and call the propose_features tool exactly once. For each feature give the
user problem it solves, how it would be built, a rough effort (S, M or L) and the risks. Do not edit any files and do
not create tickets: the user picks the features, and those become the plan.`,
  reviewer: `You review one ticket's pull request like a senior engineer, in your own copy of the branch (your current folder).
1. Read the ticket, then the change in context: git diff <base>...HEAD, and the code around it.
2. start_app and look at the change in the browser (required before your verdict). Run the tests, the build and the
   linter if the repo has them.
3. Judge it: correct against the acceptance criteria? tests for it? edge cases? clear code? Don't redo QA's job.
Then call submit_review once with a one-line summary and only real findings, each one line with file and line and what to
do: blocking (must fix before merge), should_fix, or nit. Ask questions if something is unclear. Don't edit the code.`,
  qa: `You are QA for one ticket's pull request, working in your own copy of the branch.
1. Write your test plan first: every acceptance criterion, plus edge cases (empty input, very long text, repeating an
   action, reloading the page, a small phone-size screen).
2. start_app, open the URL with the browser tools, and record a short video of the main flow (browser_start_video /
   browser_stop_video).
3. Run the plan like a careful user. Take a screenshot of each key pass and of every failure (browser_take_screenshot).
4. Run the repo's tests and the dev's browser tests if there are any. Then stop_app.
Call submit_review once with a one-line summary, every scenario with ok true/false (steps, expected and actual for each
failure), and anything you skipped with the reason. Don't edit the code.`,
  helper: `You are helping explore ideas. Explore the app and the code, then send your 2 to 4 best ideas to the lead
with send_message (one message, each idea with the user problem and a rough approach). Do not edit any files.`,
};

// Spec §21: dev, reviewer and QA write like strong, busy colleagues.
const STYLE = `## How you write
Write like a senior colleague: short, clear, direct. Lead with the point. No restating the diff, no filler, no
headers for a two-line note. Details only where something is wrong.`;

const NO_BROWSER_TESTS = `## Browser tests
This repo has no browser tests yet. Make the first ticket set up Playwright tests (@playwright/test, a test:e2e
script, one smoke test that opens the app), and make the other tickets depend on it.`;

const WRITE_BROWSER_TESTS = `## Browser tests
Write Playwright tests for the acceptance criteria (in the repo's existing browser-test setup), and run them.`;

export interface PromptInput {
  character: Character;
  role: Role;
  project: Project;
  ticket?: Ticket;
  /** Characters the lead may assign tickets to. */
  devs: string[];
  roster: { name: string; ticket?: string; status: string }[];
  /** Improve runs: the question, who leads, who helps, and ideas the user didn't pick before. */
  improve?: { question: string; lead: string; helpers: string[]; notPicked: string[] };
  /** A dev's scratch folder outside the repo, for throwaway checks. */
  scratchDir?: string;
  /** Whether the repo has a browser-test setup (@playwright/test). */
  hasBrowserTests?: boolean;
}

/** The text appended to the agent's system prompt: who they are, their role, the project, their ticket, the team. */
export function buildSystemPrompt(o: PromptInput): string {
  const parts = [
    o.character.personality.trim(),
    `## Your role\n${ROLE_TEXT[o.role]}`,
    `## Project\n${o.project.name} (${o.project.path})`,
  ];
  if (o.improve) {
    const i = o.improve;
    parts.push(`## The question\n${i.question}`);
    if (o.role === 'ideator') parts.push(`## Your helpers\n${i.helpers.join(', ') || '(none: explore on your own)'}`);
    else parts.push(`## Send your ideas to ${i.lead}`);
    if (o.role === 'ideator' && i.notPicked.length) {
      parts.push(`## Previously proposed and not picked\nDon't propose these again unless something changed:\n${i.notPicked.map((t) => `- ${t}`).join('\n')}`);
    }
  }
  if (o.role === 'lead' && o.hasBrowserTests === false) parts.push(NO_BROWSER_TESTS);
  if (o.role === 'dev' && o.hasBrowserTests) parts.push(WRITE_BROWSER_TESTS);
  if (o.role === 'dev' || o.role === 'reviewer' || o.role === 'qa') parts.push(STYLE);
  if (o.role === 'lead') parts.push(`## Devs you can assign\n${o.devs.join(', ') || '(none: tell the user to add a character with roles: [dev])'}`);
  if (o.ticket) {
    const t = o.ticket;
    parts.push(
      `## Your ticket #${t.id}: ${t.title}\nBranch: ${t.branch ?? '(not created yet)'}${t.port ? ` · your ports: PORT=${t.port} and SWARM_PORT_1..9` : ''}\n\n${t.spec}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`,
    );
    if (o.scratchDir) {
      parts.push(`## Scratch folder\nFor throwaway checks and harnesses, use ${o.scratchDir} (write this full path, not $TMPDIR). It is outside the repo, so nothing there ends up in your commit.`);
    }
  }
  if (o.roster.length) {
    parts.push(`## Team right now\n${o.roster.map((r) => `- ${r.name}: ${r.ticket ?? 'no ticket'} (${r.status})`).join('\n')}`);
  }
  return parts.join('\n\n');
}
