# Crewroom user guide

Everything Crewroom does, and how to use it. New here? Start with the [Quick start](README.md#quick-start).

- [The app at a glance](#the-app-at-a-glance)
- [Accounts and tools](#accounts-and-tools)
- [Your crew](#your-crew)
- [From idea to merged code](#from-idea-to-merged-code)
- [Proof, review and QA](#proof-review-and-qa)
- [Memory](#memory)
- [Talking with the crew](#talking-with-the-crew)
- [Meetings](#meetings)
- [Safety](#safety)
- [Where your data lives](#where-your-data-lives)

## The app at a glance

- **Top bar:**
  - the project menu (switch, add a project, project settings);
  - **Team chat** and the **Inbox**, which open as a panel;
  - **Settings**.
- **Left nav:**
  - **Board**: tickets from planned to merged, with a strip showing what each character is doing now.
  - **Crew**: every character. Open one for their work, a chat, their memory and their settings.
  - **Meetings**: group conversations with the crew.
  - **Memory**: everything the crew remembers, searchable and editable.
  - **Activity**: every session, grouped by ticket. Open one to read it or take over.
  - **Terminal**: a drawer with a shell in the project folder.
- **Settings:**
  - **General**: appearance (Light, Dark, System).
  - **Projects**: each project's app command, how many agents work at once, Remove.
  - **Accounts**: the accounts your crew runs on.

## Accounts and tools

Characters run on **Claude Code**, **Codex** or **OpenCode**. Every account has its own sign-in inside Crewroom:
signing in or out in your terminal never changes what agents use.

**Claude Code**
- **Add Claude Code account** (or **Sign in** on one) opens the claude.ai sign-in in your browser; approve it and the
  account is ready. Tick **Team SSO** for company sign-ins. If the page shows a code, paste it in the box that appears.
- **Add API key** takes a key from console.anthropic.com, billed per use. Crewroom checks it with Anthropic, then keeps
  it encrypted in your keychain.

**Codex**: **Add Codex account** opens the ChatGPT sign-in in your browser.

**OpenCode**
- **Sign in** opens your OpenCode Console in the browser. Agents then get your account's models.
- Without signing in, the free models still work.
- **Use another provider…** signs in to any other provider OpenCode supports, in a terminal tab.

**Limits and moving between accounts**
- Each Claude and Codex account shows how much of its limits is used (read every two minutes, no tokens), with a
  **cap** (90% by default) and an on/off switch.
- A new session starts on the account with the most room.
- When its account reaches the cap, the agent moves to another account of the same tool at its next step and keeps
  its conversation. On a limit error it moves right away.
- When every account is full, agents wait and the Inbox says when the first one resets.
- A character can be pinned to one account, and falls back to the others when it's full.
- A character can have a **backup tool**. When every account of its main tool is full, it continues there, starting
  from a short brief (the ticket, commits, changed files, open findings, recent messages).
- You choose whether it moves back as soon as the main tool has room, or after the ticket. Moving back resumes its
  original conversation.
- OpenCode has no usage caps; Settings shows the cost per turn instead.

## Your crew

**Crew › New character** starts from a template, with everything filled in except the name:
- Careful developer
- Strict reviewer
- Hands-on QA
- Product designer
- Tech lead
- Blank

A name is permanent: sessions, tickets and memory use it. To use another name, **Duplicate** the character; the copy
starts without its history.

On a character's page, **Settings** sets:
- **Roles:**
  - `lead` plans the work into tickets;
  - `dev` builds tickets;
  - `reviewer` reviews pull requests;
  - `qa` tests in the browser;
  - `designer` writes design briefs and checks what users see.
  Nobody reviews or tests their own work.
- **Main tool and model**, and a cheaper **chat model** for talking with them.
- **Account** (any, or one pinned) and **backup tool**.
- **Personality:** how they work and talk, in a few lines.

Characters are plain files in `~/.crewroom/characters/`, so you can also edit them by hand:

```markdown
---
name: Lea
tool: claude-code      # or codex, opencode
model: opus            # optional
roles: [lead, reviewer]
backup: codex          # optional: continue on Codex when every Claude account is full
return_to_main: asap   # optional: move back as soon as Claude has room (default: after the ticket)
---
Lea plans work into small tickets with clear acceptance criteria and reviews strictly.
```

A file with a mistake shows its error in the nav instead of stopping the app.

## From idea to merged code

1. **Set up git.** A project needs a git repo with a first commit. If it has none, the Board offers **Set up git**.
2. **New plan.** Two ways to start:
   - **From a spec:** pick a lead and describe the work. The lead reads the code and proposes tickets.
   - **Improve the app:** ask an open question. The lead and up to three helpers explore the app (they never edit)
     and propose ranked features. Tick the ones you want; they become the spec.
3. **Approve.** Edit or delete proposed tickets on the Board, then **Approve plan**. Nothing runs before that.
4. **Build.** Developers start in parallel, each in their own copy of the code on branch `swarm/<id>-<title>`.
   **Settings › Projects › Agents at once** sets how many. A ticket waits until the tickets it depends on are merged.
5. **Review, QA and merge.** This depends on whether the project is on GitHub (with the GitHub CLI signed in):
   - **On GitHub:**
     - Every approved ticket becomes an issue.
     - A finished ticket is pushed and gets a pull request that closes the issue. The reviewer and QA post their
       verdicts on it.
     - When both approve, the ticket waits in **Waiting on you**: click **Merge**, or merge on github.com. Crewroom
       checks GitHub every minute.
   - **Without GitHub:** a finished ticket waits in **Waiting on you**, and **Merge** merges it into your project's
     branch on your Mac. A conflict sends it back to its developer to rebase.

Tickets whose branches change the same files show an **Overlaps** warning on the Board, before the merge conflict
happens.

## Proof, review and QA

- **Developers prove their work.**
  - Before review, a developer must run the app in that round and take a screenshot of the feature working; for UI
    changes they also record a short video.
  - The pull request reads *What changed / How I tested / Proof / Acceptance criteria*.
- **Reviewers read and run.**
  - The reviewer works in their own copy, runs the tests, build and lint, and looks at the app for UI changes.
  - They post a GitHub review with line comments marked **Blocking**, **Should fix** or **Nit**. Only blocking
    findings send work back.
- **QA tests like a person.**
  - QA writes a test plan, starts the app (the **App command** in Settings › Projects; `$PORT` is its own port) and
    tests every acceptance criterion in a real browser, then the edge cases.
  - It posts **Failed / Passed / Skipped** with screenshots, a video of the main flow, and console errors tied to the
    step that caused them.
- **Checks nobody could run** are listed as *unverified*: on the PR, in the Inbox, and on the ready-to-merge line.
- **Running tests:** agents run your package.json scripts (tests, end-to-end, builds) through Crewroom, which runs them
  where browsers and dev servers work and returns the result.
- **The designer:** with a `designer` on the crew, the lead marks tickets that change what users see as
  *needs design* (you can switch it on a planned ticket).
  - Before the developer starts, the designer writes a brief: who it's for, layout, states (empty, loading, error,
    long text, small screen), exact wording, and how it fits the existing look.
  - After the code review, they check the result against the brief.
- **Three failed rounds** and you get an alert in the Inbox.

Proof lives on a `crewroom-evidence` branch in your repo (images show on the PR) and in the ticket panel. If the repo
has no browser tests, the first plan starts with a ticket that sets up Playwright.

## Memory

- **After each merge,** a small, cheap model reads what the developer, reviewer and QA did and what you said. It
  writes short notes: what was built, bugs and their fixes, decisions, conventions, your preferences, and lessons for
  the character who got a blocking finding.
- **Only your own words become preferences,** and agents can't change them.
- **Your notes are protected.** A note you add or edit is yours: Crewroom and the agents never change or replace it.
- **Agents start each ticket** with your preferences, their own lessons and the project notes related to it. They can
  `remember` and `recall` (search notes and all past history, by keyword and by meaning) at any time.
- **A character's Memory tab** shows their own notes and where each came from. For example:
  - "Learned by Crewroom from the work on #7"
  - "Saved by Lea on #7"
  - "Decided in a meeting"
  - "Added by you"

  **See where it came from** opens the exact moment.
- **The Memory page** lists every note, searchable. A repo's `AGENTS.md` is given to agents too.

## Talking with the crew

- **Chat:** on a character's **Chat** tab, ask what they did and why, or think a problem through.
  - They read the code and the project's history, and say where their answers come from.
  - Agreed new work becomes a planned ticket for you to approve.
  - A change to something they're building is passed on to that work.
- **Team chat** shows every message between agents and with you. Pick "Name · #7 work" to reach a character's live
  work. In a session, **Stop & send** interrupts the agent first.
- **The Inbox** collects what needs you: questions, permission requests, blocked tickets, plans and proposals to review,
  work ready to merge. Each also shows a Mac notification.
- **Take over:** in any session, **Take over** stops the agent and opens its session in a terminal tab, where you work
  with it yourself. **Hand back** lets the agent continue from there.
- If two agents trade six messages without doing anything, both pause and the Inbox offers **Resume both**.

## Meetings

**Meetings › New meeting:** pick a topic, who joins, the host (the lead by default) and how it starts:
- *Discuss an idea*
- *Progress*: everyone's update
- *Audit the repo*: each from their role
- *Free*

It works like a group chat:
- Whoever you `@mention` answers; otherwise the host answers and brings in the right people.
- Everyone reads the code and history; nobody edits.
- **Wrap up:** the host writes a summary, decisions, open questions and action items. You tick what to keep:
  - planned tickets;
  - a plan started from the meeting;
  - decisions saved to memory;
  - help requests passed to someone's live work.

## Safety

- **Developers** run in their tool's sandbox, inside their own copy of the code and a scratch folder. Commands there
  run without asking; anything outside asks you.
- **Git:** agents never push, delete or move branches, or touch worktrees. Those commands are denied, and git hooks in
  the project reject branch changes outside an agent's own branch. Your own git commands are not affected.
- **OpenCode agents** run in a macOS sandbox that writes only their own folders, and reach the network only through
  Crewroom's proxy (model providers and package registries, never GitHub).
- **Leads and helpers** can't edit files.
- **Agent commits** carry no tool co-author line.

## Where your data lives

Everything is in `~/.crewroom/` (set `CREWROOM_HOME` to use another folder):

| Path | What |
|---|---|
| `swarm.db` | Projects, tickets, sessions, messages, the Inbox, memory and the full history of every session |
| `characters/*.md` | One file per character |
| `accounts/<id>/` | Each account's own sign-in folder |
| `opencode/` | The agents' own OpenCode home |
| `worktrees/<project>/<ticket>/` | Each ticket's copy of the code while it's worked on |
| `tmp/` | Scratch folders |
| `models/` | The small search model for memory (about 25 MB, downloaded once) |
