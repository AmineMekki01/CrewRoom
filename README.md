# Crewroom

A desktop app where named AI agent characters work on your code as a team. Each character has its own
personality, model and memory, and runs on the coding tools you already pay for (Claude Code now, Codex and
OpenCode later).

Design: [`docs/superpowers/specs/2026-11-21-ai-swarm-design.md`](docs/superpowers/specs/2026-11-21-ai-swarm-design.md)

## Run it

Needs Node 22+ and Claude Code installed and logged in (`claude` in your terminal).

```bash
npm install
npm run dev     # opens the app
npm test        # core tests
```

## Where your data lives

Everything is in `~/.crewroom/` (set `CREWROOM_HOME` to use another folder):

- `swarm.db`: projects, sessions and the full history of every session
- `characters/*.md`: one file per character

## Characters

Click **Edit** next to Characters to open the folder. Copy `Amine.md` to add someone:

```markdown
---
name: Josh
tool: claude-code   # codex and opencode arrive in Stage 5
model: opus         # optional
roles: [dev]
---
Josh is a backend dev who likes small, well-tested changes.
```

The text under the header is their personality, added to Claude Code's own system prompt.
A broken file shows its error in the sidebar instead of stopping the app.

## What Stage 1 does

- Add a project folder, start a session with a character, and follow its work live: messages, tool calls and
  results, cost, and your Claude usage limit.
- Chat with it, stop it, and approve or deny anything it wants to do beyond editing files in the project.
- Every session is saved. Quit any time; on relaunch you can continue a session where it left off.
- A shell terminal in the project folder at the bottom (drag its top edge to resize).

Not yet: teams, tickets, worktrees, PRs, memory, other tools and account switching. Those are Stages 2–5 in the
design doc.
