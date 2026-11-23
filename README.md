<div align="center">

<img src="resources/brand/crewroom-icon.svg" alt="Crewroom" width="128" height="128">

# Crewroom

**Your own AI dev team, on your Mac.**

A lead plans, developers build in parallel, a reviewer reads every line, QA tests in a real browser,
and you approve, answer and merge. Each one is a character with a name, a personality and a memory,
running on the AI coding tools you already pay for.

![macOS](https://img.shields.io/badge/macOS-Apple%20silicon-1D2530?logo=apple&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-desktop-2F55D4?logo=electron&logoColor=white)
![Status](https://img.shields.io/badge/status-early%20access-FFCF5A)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Features](#features) · [User guide](GUIDE.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="resources/screenshots/board-dark.png">
  <img alt="The Crewroom board: the crew's live status on top, tickets moving from planned to merged" src="resources/screenshots/board.png">
</picture>

## Why Crewroom

One AI coding agent in a terminal is a great pair programmer. Shipping a product takes a team: someone to plan,
people to build in parallel, someone to review, someone to test, and someone (you) to decide. Crewroom gives you that
team, with the habits of a good one built in: small tickets, proof that it works, honest reviews, and nothing merged
without you.

## How it works

1. **Describe what you want.** Pick a lead and write the spec, or ask an open question like *"what would make this
   app better?"* and let the crew explore and propose.
2. **Approve the plan.** The lead breaks the work into small tickets with acceptance criteria. Edit them, delete them,
   then approve. Nothing runs before you do.
3. **The crew builds.** Developers work in parallel, each on their own branch and copy of the code. They run the app,
   take screenshots and record a short video of the feature working.
4. **Review and QA.** A reviewer reads the diff and posts line comments. QA starts the app and tests every criterion
   in a real browser, then the edge cases. Findings send the work back; after three you hear about it.
5. **You merge.** Finished tickets wait for you with the PR, the review, the QA verdict and the proof. One click merges.
   The crew writes down what it learned for next time.

## Features

**A team, not a chatbot.** Characters have names, roles (lead, dev, reviewer, QA, designer) and personalities. Start
one from a template (Careful developer, Strict reviewer, Hands-on QA, Product designer, Tech lead) or write your own.
See what each is doing at a glance, chat with them, or take over their session in a terminal and hand it back.

**Proof, not promises.** A developer can't send work to review without running the app and showing it working.
Reviews come with blocking findings, should-fixes and nits. QA posts *Passed / Failed / Skipped* with screenshots,
video, and console errors tied to the step that caused them. On GitHub projects it all lands on the pull request.

**A memory you control.** After each merge the crew writes short notes: what was built, decisions, conventions, bugs
and their fixes, and lessons from reviews. Each character's page shows what they remember and where every note came
from. Edit anything. Notes you write or correct are yours: the crew never changes them.

**Your subscriptions, used well.** Characters run on **Claude Code**, **Codex** or **OpenCode**, with any model each
offers. Add several accounts: Crewroom watches each account's limits, moves an agent to another account at its cap
(keeping the conversation), and can continue on a backup tool when every account is full. Sign in through the browser,
or use an API key.

**Meetings.** Talk an idea through with the whole crew. Mention someone and they answer; the host brings in the right
people. At the end, keep the decisions, tickets and help requests you want.

**A designer when it matters.** Tickets that change what users see get a design brief first (states, wording, small
screens) and a design check after the code review.

**Safe by default.** Agents work in sandboxes, inside their own copy of the code. They can't push, delete branches or
touch your other files; OpenCode agents only reach model providers and package registries. Your terminal's own
logins are never used or changed.

<table>
  <tr>
    <td width="50%"><img alt="A character's page: what they remember and where each note came from" src="resources/screenshots/character.png"></td>
    <td width="50%"><img alt="New character: start from a template, give a name" src="resources/screenshots/new-character.png"></td>
  </tr>
  <tr>
    <td align="center"><sub>Each character's memory, with where every note came from</sub></td>
    <td align="center"><sub>New characters start from a template</sub></td>
  </tr>
</table>

## Quick start

**You need**
- A Mac with Apple silicon
- [Node.js](https://nodejs.org) 22 or later, and git
- A Claude subscription or an Anthropic API key; Codex and OpenCode are optional
- For the GitHub flow (pull requests, reviews on GitHub): the [GitHub CLI](https://cli.github.com), signed in
- For QA in a browser: Google Chrome, or `npx playwright install chromium`

Claude Code comes with Crewroom; there's nothing else to install for it.

**Run it**

```bash
git clone https://github.com/AmineMekki01/CrewRoom.git
cd CrewRoom
npm install
npm run dev
```

Then:
1. **Settings › Accounts › Sign in**, and approve in your browser.
2. **Add a project** from the project menu at the top.
3. **Board › New plan**, and describe what to build.

The [user guide](GUIDE.md) covers everything else.

## Your data

Crewroom runs on your Mac. Projects, tickets, sessions, memory and settings live in `~/.crewroom/` (set
`CREWROOM_HOME` to use another folder). API keys are stored encrypted in your macOS keychain. Your code goes only to
the AI tools your characters run on, and to GitHub if your project uses it.

## Development

```bash
npm test           # the test suite
npm run typecheck  # TypeScript
npm run build      # production build into out/
```

| Folder | What's there |
|---|---|
| `src/main` | The Electron main process: the window, IPC, accounts, sign-in |
| `src/core` | The team: sessions on each tool, the ticket pipeline, git and GitHub, memory, sandboxes |
| `src/renderer` | The React app |
| `src/shared` | Types and helpers used on both sides |
| `tests` | The Vitest suite |
| `resources/brand` | The logo, app icon and wordmark |

## Status

Crewroom is in early access and runs on macOS only. Expect rough edges, and please
[open an issue](https://github.com/AmineMekki01/CrewRoom/issues) when you hit one.
