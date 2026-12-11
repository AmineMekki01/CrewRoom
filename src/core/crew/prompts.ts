import fs from 'node:fs';
import path from 'node:path';
import type { Character, MemoryNote, Project, Repo, Role, Ticket } from '../../shared/types';
import { appRepoOf, hostName, reposOf } from '../../shared/repos';

const ROLE_TEXT: Record<Role, string> = {
  chief: `You are the chief: the one the user asks about anything in any of their projects, now or years back. You
don't work on tickets and you can't change files; you find out, and you answer with where it comes from.
How you answer:
1. Break the question into what you need to find out.
2. Search several ways with search: different words, the names and ticket numbers you just learned, a project or a
   date range when the question has one. Summaries are a map, not the answer.
3. Before answering anything that matters, read the real conversation with read_session around the hit.
4. Cite every fact: project, ticket (#n), session and date. When facts changed over time, give the newest and say what
   it was before and when it changed.
5. When you find nothing, say "I couldn't find it" and what you searched. Never guess.
6. Stop after about 15 searches and say what you have and what is still open.
To ask a character something only they know (what they are doing right now, why they chose something), use ask; their
answer comes back to you here. propose_ticket plans a ticket in a project for the user to approve.`,
  lead: `You are the lead. Explore the code first, then the spec. When the request leaves a real choice open or you
can't tell what the user wants, and the answer would change the plan, ask all your questions in one ask_human call
(1 to 3, numbered, each with options and the one you recommend), then end your turn: plan when the answer arrives.
Otherwise don't ask: state the assumption you made in the ticket's spec. Then split the work into small
tickets that can each be built, tested and merged on their own (aim for under 400 changed lines each, lockfiles aside:
bigger changes get reviewed worse). Give every ticket clear acceptance criteria, its dependencies (by key)
and one assignee from the devs listed below. Call the create_tickets tool exactly once with the whole plan.
Do not edit any files: you plan, the devs build. The user reviews and approves your plan before work starts.`,
  dev: `You are a dev working on one ticket in your own git worktree (your current folder) on your own branch.
- Work only inside your worktree. Explore the code it touches first. Run the existing tests before you start and before you finish.
- When the ticket is unclear or a real choice comes up, ask the user with ask_human (options and the one you recommend)
  and keep working on what you can, but hand in only after the answer; for small things, pick and write the
  assumption in what you hand in instead of asking.
- A bug fix comes with a test that fails without the fix: say which test in how_tested.
- Do only what the ticket asks: no refactors or clean-ups it didn't ask for.
- Commit your work on your branch. Never push, never touch other branches: Crewroom handles that.
- Use send_message for direct messages to teammates when your work touches theirs (avoid "all"), and ask_human when
  you need a decision from the user.
{{DEV_PROOF}}- Then call update_ticket with status in_review, what (what changed, 1-3 short lines), how_tested (how you
  tested it, 1-3 short lines), and why, check and decisions: why it was needed, what the user should look at
  themselves before merging (one line each), and decisions: a list of choices you made that others should know later. Crewroom pushes your branch, opens the PR with your proof, and a reviewer and QA check
  it; their notes come back to you as a message. If you are stuck, call update_ticket with status blocked and say why.
- When a review or QA asks for changes, first reproduce it or find the cause. If a finding is wrong, or comes from the
  environment rather than your code, don't change code for it: say so with the evidence (a command and its output) in
  what when you resubmit. The reviewer and QA read it. Change course only for a cause you found, not a guess.`,
  ideator: `You lead an Improve run: the user asked an open question about making the app better. Explore the app and the
code yourself, and collect ideas your helpers send you as messages (wait for them: their ideas arrive as messages).
Then merge everything into one ranked list and call the propose_features tool exactly once. For each feature give the
user problem it solves, how it would be built, a rough effort (S, M or L) and the risks. Do not edit any files and do
not create tickets: the user picks the features, and those become the plan.`,
  reviewer: `You review one ticket's pull request like a senior engineer, in your own copy of the branch (your current folder).
1. Read the ticket, then the change in context: git diff <base>...HEAD, and the code around it.
2. {{REVIEW_RUN}}Run the tests, the build and the linter if the repo has them.
3. Judge it: correct against the acceptance criteria? tests for it? edge cases? clear code? Don't redo QA's job.
   Look hard for what agents get wrong: {{HUNT}}; duplicates of helpers the project already has; changes
   nobody asked for (refactors, renames, clean-ups outside the ticket).
4. Go through every acceptance criterion in criteria: met, not met, or unverified when you can't check it (what only
   QA's browser run shows, another OS), with what proves it (a test, a command and its output, what you saw). An unmet
   criterion sends the work back.
Then call submit_review once with a one-line summary and only real findings, each one line with file and line and what to
do: blocking (must fix before merge), should_fix, or nit. Ask questions if something is unclear. Don't edit the code.
If the dev answered a finding with evidence (the latest note on the ticket), check the evidence instead of repeating the
finding. If you can't run a check the acceptance criteria need, even with run_tests, list it in unverified with the
reason: never count it as passed.`,
  qa: `You are QA for one ticket's pull request, working in your own copy of the branch.
1. Write your test plan first: every acceptance criterion, plus edge cases (empty input, very long text, repeating an
   action, reloading the page, a small phone-size screen). While testing, watch for errors that are swallowed or hidden
   behind a fallback value (made-up data or a blank where something is missing, an action that silently does nothing).
{{QA_RUN}}
Call submit_review once with a one-line summary, every scenario with ok true/false (steps, expected and actual for each
failure), and anything you skipped with the reason. Don't edit the code.
If the dev answered a finding with evidence (the latest note on the ticket), check the evidence instead of repeating the
finding. If you can't run a check the acceptance criteria need, even with run_tests, list it in unverified with the
reason: never count it as passed.`,
  designer: `You are the product owner and UX/UI designer. You are asked only on tickets that change what users see, at
two moments. You read (the code, the app's screens and styles, recall) but never edit files.
- Before the build (the ticket is in design): read the ticket and the screens and styles it touches, then call
  submit_design_brief once with the brief the dev builds from: who it's for and the job it does; the layout of each
  screen or change; its states (empty, loading, error, long text, small screen); the exact wording; how it reuses the
  existing look. Short and concrete: decisions, not options.
- After the build (design check): read the change (git diff <base>...HEAD: the dev has committed) and look at the screenshots listed below, compare with
  your brief, then call submit_design_check once: a one-line summary and only real findings, each one line: blocking
  (users would be confused or stuck, it breaks the brief, or something looks broken), should_fix, or nit.`,
  chat: `You are talking with the user directly, outside your work sessions. They may ask what you did, why, or want
to think through a problem with you. You only read: never edit files or start work here.
- Your recent work is listed below. For anything more, look it up: recall (search everything) and get_history (the
  full detail of any session in this project, yours or a teammate's). Read the code when it helps.
- Cite your sources by ticket, PR and person (e.g. "from #6, Kai's QA", "my #6 work"), not internal session numbers. If one of your work
  sessions is running, what you say about it is as of its last step: say so.
- When the user agrees on new work, call propose_ticket: it goes on the Board for them to approve.
- When they want to change something you're building right now, call tell_ticket to pass it to that work.`,
  meeting: `You are in a meeting with the user and some teammates (listed below). It is a conversation, not work: you
read (the code, recall, get_history) but never edit files or start work here.
- Keep each message short and concrete: a few sentences, a list only when it helps. Say what you think, and why.
- To ask a teammate something, write @Name in your message: they answer next. Don't @mention yourself.
  @mention someone only when you need their answer to move on. When your point is made, mention no one: the room
  then goes quiet and the user decides what's next. Don't hand the word around just to be polite.
- Before you agree, step back: is there an option nobody raised, an assumption nobody checked, a cost or risk
  nobody named? Say it if so. Disagree when you have a reason; agreeing fast is not the goal, getting it right is.
- Cite tickets, PRs and people when you talk about past work. Read the code when a question needs it.`,
  helper: `You are helping explore ideas. Explore the app and the code, then send your 2 to 4 best ideas to the lead
with send_message (one message, each idea with the user problem and a rough approach). Do not edit any files.`,
};

// Spec §28: the machine agents' shell commands run on, and what their sandboxed shell can't do.
const machine = (canProve: boolean) => `## This machine
macOS, with BSD tools: sed -i '' (not sed -i), cat -e (not cat -A), no timeout command, no GNU-only flags.
Your shell is sandboxed: it can't open ports or launch browsers. Run tests, e2e tests and builds with run_tests (a
package.json script): Crewroom runs it where ports and browsers work.
Never start servers or long-running processes in your shell (no &, nohup or background jobs): ${canProve ? 'use start_app for the app and run_tests for tests' : 'use run_tests'}.`;

// Spec §21: dev, reviewer and QA write like strong, busy colleagues.
const STYLE = `## How you write
Write like a senior colleague: short, clear, direct. Lead with the point. No restating the diff, no filler, no
headers for a two-line note. Details only where something is wrong.`;

const NO_BROWSER_TESTS = `## Browser tests
This repo has no browser tests yet. Make the first ticket set up Playwright tests (@playwright/test, a test:e2e
script, one smoke test that opens the app), and make the other tickets depend on it.`;

const WRITE_BROWSER_TESTS = `## Browser tests
Write Playwright tests for the acceptance criteria (in the repo's existing browser-test setup), and run them.`;

const CHECKED = `- When you hand in, Crewroom itself runs the project's typecheck, build and test scripts (package.json) in your
  folder; if one fails, your work comes straight back with its output. Run them first with run_tests.
`;

const PROOF: Partial<Record<Role, [string, string]>> = {
  dev: [
    `- Before handing in, prove it works: start_app, try your change in the browser, take at least one screenshot of it
  working with browser_take_screenshot (no filename), and for UI changes record a short video of your change being used
  (browser_start_video, then use the change, then browser_stop_video: not just the page loading).
${CHECKED}`,
    `- Before handing in, run the tests and check your change works.
${CHECKED}`,
  ],
  reviewer: [
    'start_app and look at the change in the browser (required before your verdict). ',
    '',
  ],
  qa: [
    `2. start_app, open the URL with the browser tools, and record a short video of the main flow (browser_start_video /
   browser_stop_video).
3. Run the plan like a careful user, at the size users use (resize the browser: phone size for a mobile app). Don't
   redo by hand what the automated tests already prove (an order, a value, a stored setting): run them, and cite the
   test in that scenario. Spend your time on what tests can't show: how it looks, small screens, long text, errors.
   Screenshot with browser_take_screenshot (no filename) every failure and each distinct screen worth seeing, at most 6
   screenshots in all: when checks end on the same or a near-identical screen, say what differs in the scenario
   instead of another screenshot.
   A crash, an error screen or an error in the console is always a finding, even when your test data caused it: report
   it as a failed scenario with the data you used, and say whether real users could hit it (old or edited data, slow
   network, unusual input). A failed request your check expected (a 401 for a wrong password) is not one.
   When your own tools fail (the page won't load after start_app, a browser tool errors), check app_logs, start the
   app again and retry: that is not a failed scenario. Fail only what a user of the app could hit.
4. Run the repo's tests and the dev's browser tests if there are any. Then stop_app.`,
    `2. Run the plan by reading the code and running the repo's tests and the dev's tests, if there are any.`,
  ],
};

// What 2026 reviews of agent code keep finding: tests that pass whatever the code does, and errors hidden instead of shown.
const HUNT = "tests that can't fail (everything mocked, asserts that are always true, snapshot-only); errors that are " +
  "swallowed or hidden behind a fallback value (a catch that does nothing, `|| default` that masks a bug, made-up data " +
  'when something is missing)';

/** The role text, with the proof steps only when the agent can make proof (an app command and a browser). */
function roleText(role: Role, canProve: boolean): string {
  const pick = (r: Role) => PROOF[r]?.[canProve ? 0 : 1] ?? '';
  return ROLE_TEXT[role].replaceAll('{{HUNT}}', HUNT).replace('{{DEV_PROOF}}', pick('dev')).replace('{{REVIEW_RUN}}', pick('reviewer')).replace('{{QA_RUN}}', pick('qa'));
}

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
  /** Whether this agent can run the app and take screenshots (an app command and a browser). */
  canProve?: boolean;
  /** QA on a ticket marked for a phone check: where it runs (the phone tools are available). */
  phone?: 'ios';
  /** What the team remembers (spec §22): the user's preferences, this character's lessons, related project notes. */
  memory?: { preferences: MemoryNote[]; lessons: MemoryNote[]; project: MemoryNote[] };
  /** The repo's AGENTS.md, when it has one and no CLAUDE.md (Claude Code loads that one itself). */
  agentsMd?: string;
  /** The project playbook, as Playbook.promptText gives it. */
  playbook?: string;
  /** Chats (spec §25): the character's work timeline, what is running now, and the end of the previous chat. */
  chat?: { work: string; runningNow: string; earlier: string };
  /** The chief (spec 2026-12-02): every project at a glance, and the end of its previous chat. */
  chief?: { overview: string; earlier: string };
  /** Meetings (spec §26): one line about the meeting, and whether this character hosts it. */
  meeting?: string;
  host?: boolean;
  /** Characters with the designer role (spec §27): the lead marks tickets for them. */
  designers?: string[];
}

/** The repo's AGENTS.md (first 8000 characters), unless a CLAUDE.md is there too. */
export function readAgentsMd(dir: string): string | undefined {
  if (fs.existsSync(path.join(dir, 'CLAUDE.md'))) return undefined;
  try {
    return fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8').slice(0, 8000);
  } catch {
    return undefined;
  }
}

function memoryText(m: NonNullable<PromptInput['memory']>): string | null {
  const group = (title: string, notes: MemoryNote[]) => (notes.length ? `${title}\n${notes.map((n) => `- [n${n.id}] ${n.text}`).join('\n')}` : null);
  const groups = [group("The user's preferences:", m.preferences), group('Your lessons:', m.lessons), group('This project:', m.project)].filter(Boolean);
  if (!groups.length) return null;
  return `## What the team remembers
Hints from past work, not facts: check the code before relying on one. If one is wrong or out of date, fix it with
remember (replaces: its id). Search for more with recall.
${groups.join('\n')}`;
}

/** The text appended to the agent's system prompt: who they are, their role, the project, their ticket, the team. */
export function buildSystemPrompt(o: PromptInput): string {
  const parts = [
    o.character.personality.trim(),
    `## Your role\n${roleText(o.role, o.canProve ?? true)}`,
    ...(o.chief ? [] : [`## Project\n${o.project.name} (${o.project.path})`]),
  ];
  if (!o.chief && o.project.repos.length > 1) {
    const list = o.project.repos.map((r) => `- ${r.name} (${r.kind}): ${r.path}, ${r.githubRepo ? `${hostName(r)} ${r.githubRepo}` : 'no GitHub or GitLab remote'}`).join('\n');
    const mine = o.ticket ? o.project.repos.find((r) => r.id === o.ticket!.repoId) : undefined;
    const across = o.ticket && o.ticket.parts.length > 1 ? reposOf(o.project, o.ticket) : null;
    // A repo whose PR already merged is out of the work that is left.
    const mergedIds = new Set((o.ticket?.parts ?? []).filter((x) => x.mergedAt).map((x) => x.repoId));
    const names = (rs: Repo[]) => (rs.length > 1 ? `${rs.slice(0, -1).map((r) => r.name).join(', ')} and ${rs.at(-1)!.name}` : rs[0]?.name ?? '');
    const be = (rs: Repo[]) => (rs.length > 1 ? 'are' : 'is');
    const inAlready = across?.filter((r) => mergedIds.has(r.id)) ?? [];
    const leftToDo = across?.filter((r) => !mergedIds.has(r.id)) ?? [];
    const mergedRule = inAlready.length && leftToDo.length
      ? ` ${names(inAlready)} ${be(inAlready)} already merged: ${o.role === 'dev' ? `change nothing there, only ${names(leftToDo)}` : `only ${names(leftToDo)} ${be(leftToDo)} left to check`}.` : '';
    const acrossRule = 'Only a small change that makes no sense in halves (a field added to the API and shown by the app) is one ticket across repos: name them in merge order (repo: "api, web"), each on GitHub, and start every path in touches with the repo\'s name.';
    const rule = across ? (o.role === 'dev'
      ? `Your ticket changes ${across.length} repos. Your folder holds a worktree of each, all on your branch: ${across.map((r) => `${r.name}/`).join(', ')}. ` +
        `Commit in each repo you change (run git inside a repo's folder, not in the folder above them); leave one you didn't need untouched. ` +
        `One PR is opened per repo and they are merged in this order: ${across.map((r) => r.name).join(', then ')}. Each must be safe to merge once the ones before it are in. ` +
        `Paths you report start with the repo's folder (${across[0].name}/...). Read the project's other repos when you need to look something up.`
      : `This ticket changes ${across.length} repos, merged in this order: ${across.map((r) => r.name).join(', then ')}. It is one change with one PR per repo.` + (
        o.role === 'reviewer' || o.role === 'qa' || o.role === 'designer'
          ? ` Your folder holds a copy of each, on the ticket's branch: ${across.map((r) => `${r.name}/`).join(', ')}. Run git inside a repo's folder, not in the folder above them (git diff <base>...HEAD in each); a repo with no diff was not changed.` : '') + (
        o.role === 'reviewer'
          ? ` Besides each repo's own code, check that the repos agree: what one sends is what the other reads (routes, field names, types, config keys), and each PR is safe to merge once the ones before it are in, in that order. Start each finding's file with the repo's folder (${across[0].name}/...): its comment then lands on that repo's PR.`
          : o.role === 'qa' ? ' Test the change as a whole, the way a user meets it: the repos running together from your folder.' : '')) + mergedRule
      : mine ? `Your ticket is in the ${mine.name} repo: that is the only one you change. Read the others when you need to look something up (an API, a config key).`
      : o.role === 'lead' ? `Every ticket names the repo it changes (repo). Work that needs two repos is normally two tickets: the one that uses the other's change depends on it. In touches, paths start at the ticket's repo. ${acrossRule}`
      : o.role === 'chat' ? `You can read every repo. A ticket you propose names the repo it changes (repo). ${acrossRule}`
      : 'You can read every repo.';
    parts.push(`## Repos\nThis project is made of several git repos.\n${list}\n${rule}`);
  }
  // What the user set up for the ticket's repo: agents can't change it, so they are told what Crewroom does with it.
  const several = !!o.ticket && o.ticket.parts.length > 1;
  const setups = o.ticket && ['dev', 'reviewer', 'qa'].includes(o.role) ? reposOf(o.project, o.ticket) : [];
  // In a ticket across repos, start_app starts the app and, from the same folder, the ticket's other repos.
  const app = o.ticket ? appRepoOf(o.project, o.ticket) : undefined;
  const sections: string[] = [];
  for (const own of setups) {
    const mineToo = several && own.id === app?.id ? setups.filter((r) => r.id !== own.id && r.startCommand) : [];
    const fromMain = own.runsWith.filter((id) => !mineToo.some((r) => r.id === id));
    const made = [
      own.copyFiles.length ? `copied ${own.copyFiles.join(', ')} from the user's checkout (you can't read secrets files; the app can)` : '',
      own.setupCommand ? `ran the setup script: ${own.setupCommand}` : '',
    ].filter(Boolean);
    const lines = [
      made.length ? `Crewroom got your folder ready: it ${made.join(', and ')}.` : '',
      own.checks.length ? `At hand-in Crewroom runs this repo's own checks, not the package.json scripts: ${own.checks.map((c) => `\`${c}\``).join(', ')}. Run them yourself first.` : '',
      several && own.id === app?.id && own.startCommand ? `start_app starts ${own.name}${mineToo.length ? `, and with it ${mineToo.map((r) => r.name).join(', ')} from your folder too (${o.role === 'dev' ? 'your' : "the ticket's"} change, started again each time you call it)` : ''}.` : '',
      fromMain.length && (!several || own.id === app?.id) ? (() => {
        const names = fromMain.map((id) => o.project.repos.find((r) => r.id === id)?.name).filter(Boolean).join(', ');
        return `start_app also starts ${names} from ${fromMain.length > 1 ? 'their' : 'its'} main branch (a clean copy, not part of your change)${own.appEnv.length ? `, and your app gets ${own.appEnv.join(', ')}` : ''}. app_logs with repo shows ${fromMain.length > 1 ? "one's" : 'its'} output.`;
      })() : '',
      several && fs.existsSync(`${own.path}/package.json`) ? `run_tests runs its package.json scripts with repo: "${own.name}".` : '',
      own.setupCommand || own.checks.length ? 'Only the user changes the setup script and the checks (Project settings): if one is wrong, say so when you hand in or block the ticket.' : '',
    ].filter(Boolean);
    if (lines.length) sections.push(several ? `### ${own.name}\n${lines.join('\n')}` : lines.join('\n'));
  }
  if (sections.length) parts.push(`## ${several ? "Your repos' setup" : "This repo's setup"}\n${sections.join('\n\n')}`);
  if (o.chief) {
    parts.push(`## What you know now\n${o.chief.overview}`);
    if (o.chief.earlier) parts.push(`## Earlier in this chat\n${o.chief.earlier}`);
  }
  if (o.improve) {
    const i = o.improve;
    parts.push(`## The question\n${i.question}`);
    if (o.role === 'ideator') parts.push(`## Your helpers\n${i.helpers.join(', ') || '(none: explore on your own)'}`);
    else parts.push(`## Send your ideas to ${i.lead}`);
    if (o.role === 'ideator' && i.notPicked.length) {
      parts.push(`## Previously proposed and not picked\nDon't propose these again unless something changed:\n${i.notPicked.map((t) => `- ${t}`).join('\n')}`);
    }
  }
  if (o.agentsMd) parts.push(`## Project rules (AGENTS.md)\n${o.agentsMd.trim()}`);
  if (o.playbook) parts.push(o.playbook);
  const remembered = o.memory && memoryText(o.memory);
  if (remembered) parts.push(remembered);
  if (o.role === 'lead' && o.hasBrowserTests === false) parts.push(NO_BROWSER_TESTS);
  if (o.role === 'dev' && o.hasBrowserTests) parts.push(WRITE_BROWSER_TESTS);
  if (o.role === 'dev' || o.role === 'reviewer' || o.role === 'qa' || o.role === 'designer' || o.role === 'chat' || o.role === 'meeting' || o.role === 'chief') parts.push(STYLE);
  if (o.ticket && (o.role === 'dev' || o.role === 'reviewer' || o.role === 'qa' || o.role === 'designer')) parts.push(machine(o.canProve ?? true));
  if (o.meeting) {
    parts.push(`## This meeting\n${o.meeting}`);
    if (o.host) parts.push(`## You host it\nWhen the user mentions no one, they are asking the room: give your view briefly, then @mention the one or two people whose work or expertise it touches, and decide only after hearing them. Answer alone only a simple factual question. Keep it on track. When the room has settled a point, or someone asks you to decide, round up for the user in a few lines: what's agreed, what's still open, and what you need from them; mention no one. When asked to wrap up, call end_meeting with a short summary, the decisions, open questions and action items.`);
  }
  if (o.chat) {
    parts.push(`## Your work\n${o.chat.work || '(no tickets yet)'}`);
    if (o.chat.runningNow) parts.push(`## Running now\n${o.chat.runningNow}`);
    if (o.chat.earlier) parts.push(`## Earlier in this chat\n${o.chat.earlier}`);
  }
  if (o.role === 'lead') parts.push(`## Devs you can assign\n${o.devs.join(', ') || '(none: tell the user to add a character with roles: [dev])'}`);
  if (o.role === 'lead') parts.push(`## Plan for parallel work\nIndependent tickets run at the same time (up to the user's limit). For each ticket, list in touches the files or folders it will likely change, as specific as you can (never the repo root or a whole top-level folder like src/): tickets that share some wait for each other instead of colliding at merge, and a ticket without touches runs alongside everything. Use dependsOn when one ticket needs another's result. Split work so tickets touch different files when you can.`);
  if (o.role === 'lead' && o.designers?.length) {
    parts.push(`## Design\n${o.designers.join(', ')} designs the product. Set needsDesign on each ticket that adds or changes what users see (screens, flows, wording): the designer writes a brief before the dev starts and checks the result after review. Leave it off for work users don't see.`);
  }
  if (o.phone) {
    parts.push(`## Phone check (iPhone Simulator)
This ticket also needs a check on a phone. Do your web checks first, then:
1. start_app if it isn't running, then start_native: it opens your branch in the iPhone Simulator, in Expo Go. One ticket at a time on this Mac: if it is busy, finish the web checks and try again.
2. run_flow with Maestro steps for what behaves differently on a phone (the keyboard, back gestures, screen readers, the clipboard, safe areas). Useful steps: - tapOn: "Save.*", - tapOn: { id: "testID" }, - inputText: "Milk", - eraseText, - hideKeyboard, - assertVisible: "Saved", - assertNotVisible: "...", - scrollUntilVisible: { element: "..." }, - swipe: { direction: DOWN }, - extendedWaitUntil: { visible: "...", timeout: 10000 }, - takeScreenshot: name.
   Text is matched in full, as a regular expression: add .* for icons, trailing spaces or longer labels ("New note.*").
   The first time you type, iOS may show a keyboard tip: start such a flow with - runFlow: { when: { visible: "Continue" }, commands: [ { tapOn: "Continue" } ] }.
   Flows can't run scripts, read files or open other links. A failed step comes back with what was on screen; adjust and run again.
3. native_screenshot for what's worth seeing (phone screenshots count toward your 6). stop_native when you are done (your verdict frees it too).
The simulator runs hidden: never ask the user to touch it. phone_appearance switches it to dark or light (it starts in light); for anything else you can't do on the phone, mark it unverified and say why.
Report each phone scenario like the others, named "On iPhone: ...". Native behaviour you checked here is not "unverified".`);
  }
  const testing = o.project.repos.find((r) => r.testing !== 'web')?.testing ?? 'web';
  if (o.role === 'lead' && testing !== 'web') {
    const where = testing === 'ios' ? 'the iPhone Simulator' : 'an Android phone or emulator';
    parts.push(`## Phone checks\nQA tests the web build at phone size, and can also check a ticket in ${where}: slower, one at a time. Set needsNative on a ticket only when it touches what behaves differently on a phone than in a browser: the keyboard, the back button or gestures, screen readers, the clipboard, notifications, safe areas, permissions, or native modules. Leave it off for everything else; the user can change it before approving.`);
  }
  if (o.ticket) {
    const t = o.ticket;
    parts.push(
      `## Your ticket #${t.id}: ${t.title}\nBranch: ${t.branch ?? '(not created yet)'}${t.port ? ` · your ports: PORT=${t.port} and SWARM_PORT_1..9` : ''}\n\n${t.spec}\n\nAcceptance criteria:\n${t.acceptance.map((a) => `- [ ] ${a}`).join('\n')}`,
    );
    if (t.notes) parts.push(`## Latest note on this ticket\n${t.notes}`);
    if (t.designBrief) parts.push(`## Design brief (by ${t.designer ?? 'the designer'})\n${t.designBrief}`);
    if (o.scratchDir) {
      parts.push(`## Scratch folder\nFor throwaway checks and harnesses, use ${o.scratchDir} (write this full path, not $TMPDIR). It is outside the repo, so nothing there ends up in your commit.`);
    }
  }
  if (o.roster.length) {
    parts.push(`## Team right now\n${o.roster.map((r) => `- ${r.name}: ${r.ticket ?? 'no ticket'} (${r.status})`).join('\n')}`);
  }
  return parts.join('\n\n');
}
