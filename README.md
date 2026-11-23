# Crewroom

A desktop app where named AI agent characters work on your code as a team. A lead plans, devs build in parallel,
they talk to each other, and you approve, answer and merge. Each character has its own personality and model,
and runs on the coding tools you already pay for (Claude Code now, Codex and OpenCode later).

## Run it

Needs Node 22+, git, and Claude Code installed and logged in (`claude` in your terminal).

```bash
npm install
npm run dev     # opens the app
npm test        # core tests
```

## Where your data lives

Everything is in `~/.crewroom/` (set `CREWROOM_HOME` to use another folder):

- `swarm.db`: projects, sessions, tickets, messages, inbox and the full history of every session
- `characters/*.md`: one file per character
- `worktrees/<project>/<ticket>/`: each ticket's own copy of the code while a dev works on it
- `tmp/<project>/<ticket>/`: each dev's scratch folder
- `models/`: the small search model for memory (about 25 MB, downloaded once on first use)
- `accounts/<id>/`: the login folder of each extra Claude account

## Settings

**Settings** (top of the sidebar) has two tabs.

**Characters:** create, edit and delete characters in a form: name, roles, model, account and personality. A name
can't change once created (sessions, tickets and memory use it), and a character working on an open ticket can't be
deleted. Characters are plain files, so you can still edit them by hand (**Open the characters folder**).

**Accounts:** the Claude accounts your crew runs on.
- Account 1 is your terminal's `claude` login. **Add account** opens a terminal tab with a separate login folder:
  type `/login`, sign in with the other account, then click **Done**.
- Each account shows how much of its 5-hour and weekly limits is used (read every 2 minutes, no tokens), and has a
  **cap** (default 90%) and an on/off switch.
- A new session starts on the account with the most room. When its account reaches the cap, the agent moves to
  another account at its next step and keeps its conversation. On a limit error it moves right away and resends its
  last message. If every account is full, agents wait and the inbox says when the first one resets.
- A character can be pinned to one account; it falls back to the others when that one is full.

**Codex:** a character can think with Claude Code or with Codex (its **main tool**). Codex characters get the same
crew tools, memory, proof and accounts as Claude ones; Codex accounts appear in their own section of the Accounts tab
(**Add Codex account** opens a terminal running `codex login`). Crewroom never changes your own Codex settings: it
passes the model, sandbox and tools for each run.
- A character can have a **backup tool**: when every account of its main tool is full, it continues on the other
  tool. The new tool starts from a short brief written by Crewroom (the ticket, commits and changed files, open
  review findings, recent messages), not the whole conversation, and can `recall` anything else.
- **When the main tool has room again:** stay on the backup until the ticket is done (default), or move back at
  the next step. Moving back resumes the character's original conversation, plus a note of what happened meanwhile.
- **Take over** on a Codex session opens `codex resume` in its folder.

## Characters

One file per character (Settings writes the same format):

```markdown
---
name: Lea
tool: claude-code   # or codex
model: sonnet       # optional: haiku is cheaper, opus is stronger
roles: [lead]
backup: codex       # optional: continue on Codex when every Claude account is full
return_to_main: asap  # optional: move back as soon as Claude has room (default: after the ticket)
---
Lea is a calm, organized lead who writes small, clear tickets.
```

The text under the header is their personality. `roles` says what they do:

- `lead`: plans the work into tickets (any character can be picked as lead, leads come first in the list)
- `dev`: builds tickets; the lead may only assign tickets to devs
- `reviewer`: reviews a ticket's pull request
- `qa`: tests a ticket's pull request by running the app in a browser

Nobody reviews or tests a ticket they built.

A broken file shows its error in the sidebar instead of stopping the app.

## Working with the crew

1. **Set up git.** The project needs a git repo with a first commit. If it has none, the Board offers
   **Set up git** (it asks first, then commits your files).
2. **New plan.** Two ways to start:
   - **From a spec:** pick a lead and describe the work. The lead reads the code and proposes tickets.
   - **Improve the app:** ask an open question. The lead and up to 3 helpers explore the app (they never edit)
     and propose ranked features. Tick the ones you want; they become the spec for a plan.
3. **Approve.** Edit or delete proposed tickets on the Board, then **Approve plan**. Nothing runs before that.
4. **Watch.** Devs start in parallel (set **Agents at once**), each in its own worktree and branch
   `swarm/<id>-<title>`. A ticket waits until the tickets it depends on are merged.
5. **Review, QA and merge.** It depends on whether the project has a GitHub remote (`gh` must be logged in):
   - **On GitHub:** every approved ticket becomes a GitHub issue. When a dev finishes, Crewroom pushes the branch and
     opens a PR that closes the issue. The reviewer reads the diff. QA gets its own copy of the branch, starts the app
     (the **App command** on the Board, `$PORT` = its own port), and tests it in a real browser with Playwright. Both
     post their verdict on the PR. Changes requested go back to the dev; after 3 failures you get an alert. When both
     approve, the ticket shows in **Waiting on you**: click **Merge** (or merge on GitHub). The issue closes, your local
     branch is updated, and tickets that waited on it start. Crewroom checks GitHub every minute, so merges you do on
     github.com are picked up too.
   - **Without GitHub:** a finished ticket waits in **Waiting on you**, and **Merge** merges its branch into your
     project's branch on your Mac. If it conflicts, the ticket goes back to its dev to rebase.

   **Proof and quality (GitHub projects):**
   - A dev can't send work to review until it has run the app (`start_app`) in that round and taken at least one
     screenshot of the feature working; for UI changes it also records a short video. The PR reads
     *What changed / How I tested / Proof / Acceptance criteria*.
   - The reviewer works in its own copy of the branch, runs the tests, build and lint, looks at the app for UI changes,
     and posts a GitHub review with line comments: findings marked **Blocking**, **Should fix** or **Nit**. Only
     blocking findings send work back.
   - QA writes a test plan first, records the main flow, screenshots key passes and every failure, and posts
     **Failed / Passed / Skipped** with the proof.
   - Proof lives on a `crewroom-evidence` branch in your repo (images show on the PR) and in the ticket panel.
   - If the repo has no browser tests, the lead's plan starts with a ticket that sets up Playwright tests; devs then
     write tests for each ticket's acceptance criteria.
   - Agents' apps run in a macOS sandbox that can only write their own copy, temp folders and tool caches.

   Worktrees get a fast copy of your project's installed `node_modules`. QA's browser is Google Chrome if installed,
   otherwise Playwright's own Chromium (`npx playwright install chromium`), headless and in a fresh profile each time.

**Memory.** The crew remembers across tickets:
- When a ticket is merged, a cheap model (Haiku) reads what the dev, reviewer and QA did and what you said, and
  writes a few short notes: what was built, bugs and their fixes, decisions, conventions, your preferences, and
  lessons (a blocking review finding or failed QA check, for the character who got it). Your inbox shows
  "The crew learned N things". If a new fact changes an old note, the old one is replaced (kept, but no longer used).
- Only your own words become preferences, and agents can't write or change them.
- Agents start each ticket with your preferences, their own lessons and the project notes related to it, marked as
  hints to check against the code. They can `remember` and `recall` (search notes and all past history, by keyword
  and by meaning) at any time.
- **Memory** in the sidebar lists every note: search it, edit or delete any note, and click "from #3" to open the
  exact moment it came from.
- A repo's `AGENTS.md` is given to agents too (a `CLAUDE.md` is already read by Claude Code).

**Inbox** (right column) collects what needs you: agents' questions, permission requests, blocked tickets, plans
and proposals to review, work ready to merge. Each one also shows a Mac notification; clicking it opens the
right place. Agent chat never notifies.

**Talking with characters.** Click a character in the sidebar:
- **Their work:** every ticket they built, reviewed or tested here, newest first, with status, PR and the review or
  QA result, plus what they're working on right now. Built from Crewroom's records, so it costs nothing.
- **Their chat:** ask what they did and why, or think through a problem together. They only read here (the code,
  and the full history of this project's sessions through `recall` and `get_history`) and say where their answers
  come from. When you agree on new work, they put it on the Board as a planned ticket for you to approve; when you
  want to change something they're building, they pass it to that work. One chat per day; the next day's starts
  with the end of the last. What you tell them there feeds the crew's memory.

**OpenCode.** A character's tool (main or backup) can be `opencode`, with any model OpenCode offers on your sign-in
(`opencode auth login`), including its free ones. Crewroom drives `opencode acp`. The whole OpenCode process runs in a
macOS sandbox that writes only the agent's own folders, and it reaches the network only through Crewroom's proxy,
which lets model providers and package registries through and never GitHub, so an OpenCode agent can't push. There
are no usage caps for OpenCode: Settings shows the cost per turn instead. **Take over** opens `opencode --session`.

**Running tests.** Agents' shells are sandboxed and can't open ports or launch browsers, so devs, reviewers and QA
run package.json scripts (tests, e2e, builds) with `run_tests`: Crewroom runs them in the app sandbox, where browsers
and dev servers work, and returns the result. A server an agent left running on its ticket's port is stopped before
the app or tests start. Reviewers and QA list checks they couldn't run as *unverified*: shown on the PR, in the Inbox,
and on the ready-to-merge line. Sandboxed shell commands don't ask you for permission.

**The designer.** Give a character the `designer` role (product owner and UX/UI). The lead then marks tickets that
change what users see as *needs design* (you can switch it on a planned ticket). Before the dev starts, the designer
writes a brief into the ticket: who it's for, layout, states (empty, loading, error, long text, small screen), exact
wording, and how it fits the existing look. The dev builds from it. After the code review, the designer checks the
result against the brief from the round's screenshots and the diff, posts "🎨 Design check" on the PR, and a blocking
finding sends the ticket back like a review. Work users don't see skips both steps.

**Meetings.** **Meetings → New** in the sidebar: pick a topic, who joins, the host (the lead by default) and how it
starts: *Discuss an idea* (a feature, plan, direction or new project), *Progress* (everyone's update), *Audit the repo*
(each from their role) or *Free*. It works like a group chat: whoever you `@mention` answers, otherwise the host
answers and brings in the right people; characters ask each other the same way and hand back to you once the point is settled (the host rounds up what's
agreed and what's open; a safety limit, 20 replies per message by default, stops a runaway). Everyone reads the code and the project's history; nobody edits. Ask about progress, ask one character
to help another, think through a feature. **Wrap up**: the host writes a summary, decisions, open questions and action
items, and you tick what to keep: planned tickets, a plan started from the meeting, decisions saved to memory, help
requests passed to someone's live work. Meetings run on the characters' chat models.

**Overlapping work:** tickets whose branches change the same files show a warning on the Board ("Overlaps #8
(App.js)"), so you can expect a merge conflict before it happens.

**Team chat** shows every message between agents and with you. Write to a character and the message goes to their chat; their
answer appears here too. To reach their live work on purpose, pick "Name · #7 work". In a session, **Stop & send** interrupts the agent first.

If two agents trade 6 messages without editing or running anything, both pause and the inbox offers
**Resume both**.

**Take over:** in any session, **Take over** stops the agent and opens its Claude session in a terminal tab, where you
work with it yourself. **Hand back** closes the tab and the agent continues from there.

## Safety

- Devs run in Claude Code's sandbox, inside their worktree and scratch folder. Commands there run without asking;
  anything outside asks you.
- Agents never push, delete or move branches, or touch worktrees: those commands are denied, and git hooks in the
  project reject branch changes outside the agent's own branch. Your own git commands are not affected.
- The lead and helpers can't edit files.
- Agent commits carry no tool co-author line.

Not yet: OpenCode as an agent tool (Stage 5c).
