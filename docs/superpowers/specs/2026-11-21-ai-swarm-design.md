# ai-swarm — Design

Date: 2026-11-21 · Status: draft, awaiting approval

## 1. Intent

A desktop app that runs a **team of named AI agent characters** on a codebase. Each character has its own
personality, system prompt, memory and sessions, and runs on whichever coding tool the user has: Claude Code,
Codex or OpenCode, always through the user's subscriptions. The user hands a spec to a **lead** agent. The lead splits the spec into
tickets and assigns them. **Dev** agents build in parallel and talk to each other while they work, test their
own work by running the app, and open real GitHub PRs with scenario tests. A **reviewer** and a **QA** agent
check every PR. The user only clicks merge. Everything is written to a searchable history, and agents remember
past work for weeks.

The app also pools the user's subscriptions (2 Claude accounts, 1 Codex, 1 OpenCode). When an account is near
its limit, the app moves the agent to another account, or to another tool, and keeps the session going.

**Why:** the user wants to give a spec and get reviewed, tested, merge-ready work back, using all the
subscriptions they already pay for. The user builds it for themself first. Later, other people may install
their own copy.

## 2. Goals, non-goals, anti-goals

**Goals**
- Characters (name, personality, tool, model, roles) defined in editable files.
- Lead → ticket plan → user approves → parallel devs → PR → reviewer → QA → user merges.
- Agents message each other directly mid-work and adapt.
- Devs and QA launch the app they are building and test it for real (browser for web apps).
- Long-term memory: work done, bugs fixed and how, decisions, preferences, ways of working. Every memory links
  back to the exact history it came from.
- Multiple accounts per provider, switching automatically near the usage limit, and moving a session across
  tools by converting it in code (no LLM tokens).
- The user can step in at any time: answer questions, nudge, stop & redirect, or take over in a real terminal.

**Non-goals (v1)**
- Memory decay or forgetting (parked; everything is kept).
- Multi-user use, login, a cloud server, Jira or other external ticket systems.
- Projects without a GitHub remote (a local diff/review mode comes later).
- Launch-and-test for anything except web apps with a self-contained dev server (no per-worktree databases,
  Docker, mobile simulators, CLI/desktop test harnesses in v1).
- Auto-merge (the user always clicks merge).
- OpenCode session conversion (later phase).
- Raw API keys and a built-in agent loop: only subscription tools (Claude Code, Codex, OpenCode).
- An installer or polish for other users (keep it possible: no hardcoded accounts or paths).

**Anti-goals (failure even if it "works")**
- Agents looping forever on failed review or QA and burning usage.
- The user getting pinged for things agents should handle themselves.
- Agents silently corrupting each other's work, or the repo itself.
- Spending LLM tokens on things code can do (conversion, indexing, embedding, usage tracking).

## 3. Constraints

- Runs locally on macOS first; nothing that prevents Windows or Linux later.
- Agents drive tools the user already installed and logged into. The app never handles passwords; it uses each
  tool's own login stored in a per-account config dir.
- **Account rotation** across personal subscriptions may break provider consumer terms. The user accepts this
  risk; it's used for their own accounts only and switching is occasional.
- Session file formats (Claude `.jsonl`, Codex rollout `.jsonl`) are internal and undocumented and can change.
  Converters must be versioned and fail safe.
- The free GitHub plan: agents act as the user's account, so GitHub "approve" is impossible on your own PR, and
  private repos have no branch protection.
- About 3–4 agents working at once is a practical limit (review bottleneck, machine load). Make it a setting.

## 4. Approaches considered

| Decision | Options | Picked | Why |
|---|---|---|---|
| Desktop stack | Electron+TS · Tauri+Rust+Node sidecar · native Swift | **Electron + TypeScript + React** | The Claude Agent SDK, Codex SDK and OpenCode SDK are all TypeScript. One language, one runtime. Tauri would still need Node; Swift is Mac-only with no SDKs. |
| How agents are shown | Structured views · real terminals only · both | **Both** | The app has to understand agent events to coordinate, track usage and switch accounts. A "Take over" terminal keeps the real CLI one click away. |
| Parallel work | One git worktree + branch per ticket · shared folder with file locks | **Worktrees** | The 2026 standard (Codex, Claude Code, Cursor, Conductor, Claude Squad). Isolation, clean branches for QA, cheap to discard. |
| Coordination | App-hosted MCP server · each tool's native team feature · file mailboxes | **App-hosted MCP server** | All three tools support MCP, so it works across tools. Claude Code's native agent teams only work for Claude. |
| Memory storage | SQLite FTS only · SQLite + sqlite-vec · separate vector DB | **SQLite FTS5 + sqlite-vec, one file** | The user wants maximum recall by meaning. No extra server; local embeddings cost no tokens. |
| PRs | Real GitHub PRs · local PRs in the app | **Real GitHub PRs** | Works on the free plan; real review trail. Local mode later. |
| Roles | Fixed · fully flexible | **Main role + optional allowed extra roles per character** | Memory builds up per job and personalities stay consistent; the user controls flexibility. |

## 5. Architecture

```
Electron main process (Node) — the "orchestrator"
├── Store (SQLite: better-sqlite3 + FTS5 + sqlite-vec)
├── Scheduler        – ticket queue, concurrency limit, dependency order
├── AgentRunner      – one per running session; talks to a provider adapter
├── Provider adapters – claude-code (Agent SDK), codex (Codex SDK), opencode (SDK + `opencode serve`)
├── Accounts         – per-account config dirs, usage tracking, switching
├── SessionConverter – Claude⇄Codex transcript conversion in code
├── MCP server       – local HTTP; the tools agents use (see §8)
├── Workspace        – git worktrees, port allocation, dev-server processes, git op mutex
├── GitHub           – `gh` CLI: push, PR create, comment, merge
├── Memory           – chunk + embed history, end-of-session notes, recall
└── Notifier         – OS notifications + in-app inbox
Renderer (React) — UI only, talks to main over IPC
Terminal panes – xterm.js + node-pty (user shell, "Take over" sessions)
```

All state lives in the main process and SQLite. The renderer is a view onto it. *(Builder: keep the core free of
Electron imports so a headless CLI can reuse it later. Don't build the CLI now.)*

## 6. Data model (core tables)

- **project**: path, GitHub remote, default branch, settings (max concurrent agents, port range).
- **character**: loaded from file (§7); a DB row caches it and links memory.
- **account**: provider (claude-code | codex | opencode), label, config dir path, priority, status.
- **session**: character, provider, account, native session id, ticket, worktree, status, started/ended.
- **event**: one row per normalized agent event (message, tool call, tool result, diff, test run, usage), with
  session, timestamp and JSON payload. **This is the history.**
- **ticket**: title, spec, acceptance criteria, depends_on[], assignee, reviewer, qa, status (`planned` →
  `approved` → `in_progress` → `in_review` → `in_qa` → `ready_to_merge` → `merged`; plus `changes_needed`,
  `blocked`), failure count, branch, PR number.
- **message**: from, to (a character or `all`), ticket, text, read_at. Agent↔agent and agent↔user.
- **question**: an ask_human item: from, text, options?, answer, answered_at.
- **memory_note**: scope (character | project | team), kind (work, fix, decision, preference, convention),
  text, source event ids[], created_at, embedding.
- **chunk**: a history chunk for search: text, source session + event range, FTS index, embedding.
- **usage_snapshot**: account, window (session/weekly/…), used_percent or tokens, resets_at, observed_at.

## 7. Characters

One Markdown file per character in `~/.ai-swarm/characters/` (global). A project can override or add characters
in `<project>/.ai-swarm/characters/`.

```markdown
---
name: Josh
tool: claude-code        # optional override of the per-job default (§13), claude-code | codex | opencode
model: opus              # optional override
account: claude-2        # optional pin to one account
roles: [dev]             # first = main role; others = roles the lead may also assign
---
Josh is a backend dev who likes small, well-tested changes. Short and direct.
Always asks before changing a shared API.
```

- The file body is the personality. The app builds the system prompt from: personality + role instructions
  (built-in, one per role) + project context + top memories (§10) + team roster (who is on which ticket).
- Rules: nobody reviews or QAs their own PR. The lead may only assign roles listed in a character's file.
- A character can run several sessions (one per ticket), each in its own worktree.

## 8. Coordination — MCP tools

The app runs one local MCP server. Every agent session connects with a token that identifies its character and
session.

| Tool | Purpose |
|---|---|
| `send_message(to, text, ticket?)` | Direct message to a character, or `all` (discouraged in the prompt; costs every recipient tokens). |
| `read_messages()` | Unread messages. The app also injects new messages into a running session (see §11 Nudge). An idle agent with an active ticket is **woken** by a direct message. Loop guard (my call): if two agents exchange 6 messages on one ticket with no file edits or tests in between, both pause and the user is alerted. Broadcasts never wake idle agents. |
| `team_status()` | Who is working on what, and ticket statuses. |
| `list_tickets()` / `get_ticket(id)` | Read tickets. |
| `create_tickets([...])` | Lead only: propose the ticket plan. |
| `update_ticket(id, status, notes)` | Change status within the role's allowed transitions. |
| `submit_review(pr, verdict, notes)` | Reviewer/QA verdict; the app posts it as a signed PR comment. |
| `remember(text, kind, scope)` | Save a memory note now. |
| `recall(query, scope?)` | Hybrid search over notes and history; returns snippets plus source links. |
| `get_history(session_id, range)` | Read the full source history behind a recall hit. |
| `ask_human(text, options?)` | Question to the user's inbox; non-blocking. |
| `start_app()` / `stop_app()` / `app_logs()` | Run the project's dev server in this worktree on its own port. |

Browser testing uses the **Playwright MCP server**, which the app adds to every dev and QA session config.

## 9. Workflow

1. **Spec in, or "make it better".** Two ways to start:
   - **Spec:** the user writes or pastes a spec and picks the lead.
   - **Improve (ideation):** the user asks an open question ("how can we make this app better for tracking
     notes and finances?"). The lead plus 1–3 chosen characters each run the app and read the code, then
     propose features: the user problem it solves, how it would be built, rough effort, risks. They discuss
     through messages, and the lead merges this into one ranked **proposal**. The user picks or edits the
     features, and the picked ones become the spec for step 2. Proposals are saved in the history and memory,
     so rejected ideas aren't re-proposed blindly.
2. **Plan.** The lead reads the codebase and the spec, then calls `create_tickets`. Each ticket has acceptance
   criteria, dependencies, a suggested assignee, a reviewer and QA. Tickets show as `planned`.
3. **User approves** the plan (edit, reassign or delete tickets first). Nothing runs before approval.
4. **Dispatch.** The scheduler starts tickets whose dependencies are merged, up to the concurrency limit.
   The limit counts every running session (dev, reviewer, QA). The lead doesn't count. Review and QA get
   priority over starting new dev tickets, so finished work drains first (my call).
   Per ticket: create worktree + branch `swarm/<ticket-id>-<slug>`, allocate ports, start a dev session.
5. **Build.** The dev works in its worktree and messages other devs as needed. Before submitting it must:
   run existing tests; launch the app (`start_app`) and test it (Playwright for web); write **scenario tests**
   for the ticket's acceptance criteria; commit.
6. **PR.** The app pushes the branch and opens a GitHub PR via `gh` (description: summary, scenarios, how
   tested, screenshots). Ticket → `in_review`.
7. **Review.** The reviewer agent reads the diff and calls `submit_review`. The app posts the verdict as a PR
   comment: `🔍 Review by Sara: ✅ approved` or `❌ changes needed` plus notes.
8. **QA.** The QA agent checks out the branch in its own worktree, runs the scenario tests, launches the app,
   explores edge cases in detail, and submits its verdict the same way.
9. **Failure loop.** Any ❌ → ticket `changes_needed` → back to the same dev session with the notes. After
   **3 failures** on one ticket, the app stops it and alerts the user.
10. **Ready.** Both ✅ → `ready_to_merge` → notification:
    `PR #14 "User profile API" ready — built by Josh · reviewed by Sara ✅ · QA by Lina ✅ (6/6 scenarios)`.
11. **User merges** (button in the app, or on GitHub). The app detects the merge, removes the worktree, unblocks
    dependent tickets, and writes memory notes for the ticket's sessions.

Merge conflicts: when a PR conflicts with main, the ticket goes back to its dev to rebase, then through review
and QA again. *(My call.)*

## 10. Memory

Fading or decay is out of scope; everything is kept.

**Layer 1 — full history index (free, automatic).** Every event (§6) is chunked: messages kept whole, tool
output trimmed, about 500 tokens per chunk. Each chunk is embedded with a **local embedding model**
(transformers.js / ONNX, no API) and indexed in FTS5 + sqlite-vec. Each chunk knows its session and event range.

**Layer 2 — memory notes (cheap LLM).** When a session ends (or a ticket merges), a cheap model (Haiku-class
or the cheapest model of an available account) reads the session and writes notes: what was built, bugs fixed
and how, decisions and their reasons, user preferences, conventions. Each note links to its source events.
Agents can also `remember` explicitly at any time.

**Scopes:** character (their habits and the feedback they got), project (decisions, conventions, past fixes),
team (shared facts across projects).

**Recall:** hybrid search (FTS rank + vector similarity, merged). Notes rank above raw chunks. Each result
carries a link → `get_history` for the full detail. At session start, the system prompt includes the top
~20 notes relevant to the ticket (by similarity to the ticket text) plus all `preference` notes for the user.
*(Exact counts: builder tunes.)*

## 11. The user in the loop

- **Inbox:** `ask_human` questions, ready-to-merge PRs and escalations (3 failures, all accounts exhausted,
  permission requests). Each one fires an OS notification; clicking it opens the item. The user answers inline
  and the answer is delivered to the agent.
- **Message any agent** at any time, two ways:
  - **Nudge**: delivered at the agent's next step. Claude: SDK streaming input. Codex: queued as the next turn's
    input.
  - **Stop & redirect**: interrupt now, resume the same session with the user's message first.
- **Take over:** opens the agent's native session in an embedded terminal (`claude --resume <id>` /
  `codex resume <id>`, with that account's config dir). The agent is paused meanwhile. **Hand back** re-imports
  what happened and the agent continues.
- **Shell panel:** a plain terminal in the project folder.
- **Alert only when needed:** routine back-and-forth (review loops, agent chat) is visible but never notifies.

## 12. Permissions

- Inside its own worktree, an agent can read, write and run anything (tests, installs local to the project,
  dev servers).
- These need the user's OK through the inbox: anything outside the worktree, `git push --force`, deleting
  branches the agent doesn't own, global installs, network calls other than package registries and the dev
  server. *(The network rule is best effort: enforce through each tool's permission settings where possible.)*
- Pushing its own branch and opening a PR is allowed (the app does it, not the agent).
- **Enforcement (my call, v1):** agents never push. `git push`, `git update-ref`, `git branch -D`/`-f`,
  `git reset` against refs other than their own branch, and `git worktree` are denied in each tool's permission
  config. Sessions run in the tool's own sandbox mode (Claude Code sandbox, Codex `workspace-write`) where
  available. The shared `.git` gets app-installed hooks (`pre-push`, `reference-transaction`) that reject any
  ref change outside `swarm/<own-ticket>*` unless it comes from the app (env flag). No containers in v1.
- **Gated actions block** (my call): the agent pauses on that action (Claude SDK `canUseTool`, Codex approval
  policy), the ticket shows "waiting on you", and an inbox item plus notification fire. It keeps its
  concurrency slot. `ask_human` stays non-blocking.

## 13. Accounts, usage and switching

**Multiple accounts per tool** via a separate config dir per account:
Claude `CLAUDE_CONFIG_DIR=~/.ai-swarm/accounts/claude-1`, Codex `CODEX_HOME=~/.ai-swarm/accounts/codex-1`,
OpenCode its config/data dir. Adding an account means the app opens a terminal with that env set so the user logs
in once with the tool's own login flow.

**Usage detection (no tokens):**
- Claude Code: rate-limit status events from the Agent SDK stream (session and weekly windows, % used,
  reset time) plus per-result token usage.
- Codex: rate-limit snapshots (`used_percent`, reset) reported in its event stream and session logs.
- OpenCode: per-message tokens/cost from its server; limits depend on the underlying provider (best effort).
- ⚠️ Builder must **verify each signal at the start of the accounts phase**; fall back to "switch on
  rate-limit error" where a signal is missing.

**Reserve (user-set, per account):** each account has a **cap**, which is the % of each usage window the app
may use. The default is 90%; the user sets it (e.g. 70% on accounts they also use personally) on the Accounts
screen. The app never starts or continues work on an account at or above its cap. Each account also has an
on/off switch.

**Model routing: what runs where.** Settings have a **per-job table**. Each row is an ordered list of
`{tool, model, effort}` choices; the later ones are backups:

| Job | Example default |
|---|---|
| Planning / ideation (lead) | claude-code opus high → codex <best> high |
| Dev work | claude-code sonnet medium → codex <default> medium |
| Code review | codex <best> high → claude-code opus high |
| QA | claude-code sonnet medium |
| Memory notes | cheapest available model, low |

Precedence (most specific wins): **ticket override > character file > per-job table**. A ticket or character
can also **pin an account**. Each account lists which models its plan allows, and routing skips accounts that
don't allow the model.

**Balancing at session start:** from the accounts of the chosen tool that allow the model, are switched on and
are under their cap, pick the one with the lowest % used of whichever limit is closest to running out (session or
weekly). The session then **sticks** to that account. Moving mid-session wastes the provider's prompt cache, so
it only moves when its account reaches its cap.

**Switching rule:** when a running session's account reaches its cap, the session switches at its next turn
boundary. On a hard rate-limit error it switches immediately and retries the turn.

**Switch order:** another account of the same tool (same balancing rule) → the next choice in that job's routing
list → pause the session and alert the user ("all accounts exhausted; resets at …"). Cross-tool switches happen at a turn
boundary. A fallback to a tool without a converter (OpenCode in v1) is allowed mid-ticket using the handoff brief
(my call: it loses some context, but beats stopping).

**Session moves:**
1. **Claude acct A → Claude acct B**: copy the session `.jsonl` from A's `projects/<encoded-cwd>/` into B's
   (same cwd, since the worktree is unchanged), then resume with B. No conversion.
2. **Claude → Codex**: the converter maps Claude events (user/assistant text, tool_use/tool_result) to a Codex
   rollout file, then `codex resume`. Tool calls without an equivalent become plain text summaries of the call
   and result. Long old tool outputs are trimmed in code to save context.
3. **Codex → Claude**: the reverse.
4. **OpenCode both ways**: later.

Converters are versioned per tool version, and each has a round-trip test fixture. If conversion fails, fall
back to a **handoff brief** built from the app's own event history (code-generated: ticket, recent messages,
files changed, last N turns) as the new session's first prompt.

## 14. Workspace

**First real project: `~/Documents/Work/smart-note-taking-app`** ("morrow-mvp"): Expo 51 / React Native with a
web target, data in AsyncStorage (browser localStorage on web), no backend or Docker. It fits v1 exactly:
`dev_command = npx expo start --web --port $PORT`, tested with Playwright. Local storage is per browser
profile, so each agent's Playwright gets its own profile, and agents never share data. Before first use it needs
a first commit and a private GitHub remote (the app's project setup checks for both and offers to do them).

- Worktrees in `~/.ai-swarm/worktrees/<project-id>/<ticket-id>/`; one branch per ticket.
- The app runs `git init` (with confirmation) when a project isn't a repo; a GitHub remote is required for v1.
- **Ports:** each worktree gets a port block from the project's range, exposed as env vars (`PORT`,
  `SWARM_PORT_1..n`) to the dev server and the agent. The project tells the app its dev command once
  (`dev_command` in project settings; the lead can propose it).
- **Git operations** that touch shared refs (commit, fetch, rebase, push, worktree add/remove) go through a
  single mutex.
- After a merge or discard: stop dev servers, remove the worktree, delete the local branch.

## 15. UI (main screens)

```
┌───────────┬──────────────────────────────┬──────────────┐
│ Agents    │  Josh · ticket #12 · API     │ Team chat    │
│ ● Lead    │  ─ read src/api.ts           │ Amine → Josh │
│ ● Amine   │  ─ edit src/api.ts  [diff]   │ "what shape  │
│ ● Josh    │  ─ ran tests ✓ 14 passed     │  for /users?"│
│ ○ QA      │  > Josh: done, handing to QA │ Josh → Amine │
│ Tickets   │  [Nudge] [Stop&redirect] [Take over ⌨]     │
├───────────┴──────────────────────────────┴──────────────┤
│ $ terminal (your shell, project folder)                 │
└─────────────────────────────────────────────────────────┘
```
Other screens: Projects, Spec + plan approval, Ticket board (by status), Inbox, History/search (memory
recall for the user too), Characters (edit files), Accounts & usage (per-account bars, reset times).

## 16. Storage layout

```
~/.ai-swarm/
  swarm.db                 # SQLite: everything in §6
  characters/*.md
  accounts/<id>/           # per-account tool config dirs (tool-managed logins)
  worktrees/<project>/<ticket>/
  models/                  # local embedding model
  config.json              # accounts list, thresholds, concurrency defaults
<project>/.ai-swarm/       # project overrides: characters, dev_command, port range
```

## 17. Build order

1. **Core loop, one tool:** Electron shell, SQLite, Claude Code adapter, one character, structured session view,
   event history, shell terminal.
2. **Team:** characters from files, lead planning + approval, tickets, scheduler, worktrees, ports, MCP server
   with messaging, nudge / stop & redirect, inbox + notifications.
3. **Quality pipeline:** dev-server control, Playwright MCP, GitHub PRs, reviewer + QA flow, failure loop,
   merge notification, Take over.
4. **Memory:** chunking + local embeddings, notes at session end, recall, prompt injection, search UI.
5. **Providers & accounts:** Codex + OpenCode adapters, multi-account config dirs, usage tracking,
   switching, Claude⇄Claude move, Claude⇄Codex converters.

## 18. Left to the builder

Library choices within the stack (state management, UI kit, embedding model, chunk sizes), exact role
prompts, the event normalization schema, DB migrations, how agent output renders, the exact recall ranking
formula and counts.

## 19. Parked

Memory decay/forgetting · local (non-GitHub) PR mode · auto-merge · OpenCode session conversion · a GitHub bot
account for agents · headless CLI · installer for other users.
