# Stage 1 — Core Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A desktop app where the user adds a project folder, picks a character, and runs a Claude Code agent on
it. The agent's work streams live as a structured view, the user can chat with it, stop it and approve or deny
risky actions, everything is saved and survives restarts, and a real shell terminal sits at the bottom.

**Architecture:** Electron main process holds all logic in `src/core/` (no Electron imports, so a CLI can reuse
it later). It drives Claude Code through `@anthropic-ai/claude-agent-sdk` using streaming input (one long-lived
`query()` per session), normalizes SDK messages into `SwarmEvent`s, and stores them in SQLite. The React renderer
is a view that talks to main over IPC. The terminal is node-pty + xterm.js.

**Tech Stack:** Electron 45, electron-vite 6, TypeScript, React, better-sqlite3 13, node-pty 1.1, @xterm/xterm 6,
@anthropic-ai/claude-agent-sdk 0.3.x, `yaml`, vitest 5 (run under Electron's Node so native modules share one ABI).

**Spec:** `docs/superpowers/specs/2026-11-21-ai-swarm-design.md` (Stage 1 = §17 item 1).

## Global Constraints

- `src/core/**` must not import `electron`. Only `src/main/**` and `src/preload/**` may.
- All app data lives under `~/.ai-swarm/` (spec §16). Tests override it with the env var `AI_SWARM_HOME`.
- Database file: `<home>/swarm.db`. Characters: `<home>/characters/*.md`.
- Stage 1 supports only `tool: claude-code`. A character file with another tool loads, but is marked
  `unsupported` and can't be started.
- One Claude account: the user's default Claude Code login (no `CLAUDE_CONFIG_DIR` yet). The adapter still
  accepts `configDir` so Stage 5 doesn't change its interface.
- Agents run directly in the project folder (worktrees come in Stage 2), so the default permission mode is
  `acceptEdits`, and every other permission request goes to the user as an approve/deny card.
- Never spend LLM tokens on bookkeeping. All normalization, storage and status are plain code.
- Commit after every task (the repo is created in Task 1).

## Review Focus

1. **App quit or crash while a session runs:** on next launch, no session is stuck as "running". It shows
   `idle` and can be continued (the history resumes with the same Claude session). → Task 6 test.
2. **A broken character file** (bad YAML, missing `name`): the app still starts, the good characters load, and
   the bad file is listed with its error. → Task 3 test.
3. **Claude Code not logged in, or the SDK throws:** the session gets an `error` event with the message and
   status `error`, never an endless spinner. → Task 5 + Task 6 tests.
4. **Huge tool output** (an agent `cat`s a 5 MB file): stored in full, but the UI shows a 2,000-char preview with
   "show all". The window never freezes. → Task 4 test (`preview`) + Task 8 check.
5. **The user stops a session while a permission card is open:** the pending request resolves as deny, the card
   disappears, and nothing is left hanging. → Task 6 test.

---

## File Structure

```
package.json · tsconfig.json · electron.vite.config.ts · vitest.config.ts · .gitignore
src/shared/types.ts        – SwarmEvent, Project, Session, Character, PermissionRequest, IPC API type
src/shared/preview.ts      – preview(text, max)
src/core/paths.ts          – swarmHome(), dbPath(), charactersDir()
src/core/db.ts             – openDb(file): migrations via PRAGMA user_version
src/core/store.ts          – Store class: projects, sessions, events
src/core/characters.ts     – loadCharacters(dir), ensureDefaultCharacter(dir)
src/core/asyncQueue.ts     – AsyncQueue<T>
src/core/normalize.ts      – normalize(msg: SDKMessage): SwarmEvent[]
src/core/claudeSession.ts  – ClaudeSession: one live Claude Code session
src/core/sessionManager.ts – SessionManager: store + sessions + events fan-out
src/main/index.ts          – window, IPC handlers, wiring
src/main/pty.ts            – node-pty sessions for the terminal panel
src/preload/index.ts       – contextBridge → window.swarm
src/renderer/index.html, src/renderer/src/{main.tsx, App.tsx, api.ts, components/*.tsx, styles.css}
tests/*.test.ts
```

---

### Task 1: Scaffold, test harness, empty window

**Files:**
- Create: `package.json`, `tsconfig.json`, `electron.vite.config.ts`, `vitest.config.ts`, `.gitignore`,
  `src/core/paths.ts`, `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/index.html`,
  `src/renderer/src/main.tsx`, `src/renderer/src/App.tsx`
- Test: `tests/paths.test.ts`

**Interfaces:**
- Produces: `swarmHome(): string` (env `AI_SWARM_HOME` or `~/.ai-swarm`, created if missing),
  `dbPath(): string` (`<home>/swarm.db`), `charactersDir(): string` (`<home>/characters`, created if missing).

- [ ] **Step 1: `git init`, write `.gitignore`** (`node_modules`, `out`, `dist`, `.DS_Store`).
- [ ] **Step 2: Create `package.json`** with scripts:
  - `"dev": "electron-vite dev"`, `"build": "electron-vite build"`
  - `"test": "ELECTRON_RUN_AS_NODE=1 electron ./node_modules/vitest/vitest.mjs run"`
  - `"postinstall": "electron-rebuild -f -w better-sqlite3,node-pty"`

  Install the deps from Tech Stack, plus `@vitejs/plugin-react`, `react`, `react-dom`, `@xterm/addon-fit`,
  `@electron/rebuild`, `@types/react`, `@types/react-dom`, `@types/better-sqlite3`, `typescript`, `vite`.
  electron-vite layout: main `src/main/index.ts`, preload `src/preload/index.ts`, renderer `src/renderer/`.
  Externalize all node deps for main/preload (check the electron-vite 6 docs for the current option).
- [ ] **Step 3: Write the failing test** `tests/paths.test.ts`:

```ts
test('swarmHome honours AI_SWARM_HOME and creates dirs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-'));
  process.env.AI_SWARM_HOME = path.join(tmp, 'home');
  expect(swarmHome()).toBe(path.join(tmp, 'home'));
  expect(fs.existsSync(swarmHome())).toBe(true);
  expect(dbPath()).toBe(path.join(tmp, 'home', 'swarm.db'));
  expect(fs.existsSync(charactersDir())).toBe(true);
});
```
- [ ] **Step 4:** `npm test`. Expected: FAIL, module not found.
- [ ] **Step 5: Implement `src/core/paths.ts`.** `npm test`. Expected: PASS.
- [ ] **Step 6: Minimal main / preload / renderer.** A 1400×900 window with
  `webPreferences: { preload, contextIsolation: true, sandbox: false }`; App renders "ai-swarm".
  Run `npm run dev`. Expected: the window opens and shows "ai-swarm".
- [ ] **Step 7: Commit** `chore: scaffold electron app and test harness`.

---

### Task 2: Database and Store

**Files:**
- Create: `src/core/db.ts`, `src/core/store.ts`, `src/shared/types.ts` (types used here)
- Test: `tests/store.test.ts`

**Interfaces:**
- Produces, in `src/shared/types.ts`:
  - `Project { id: number; path: string; name: string; createdAt: number }`
  - `SessionStatus = 'running' | 'idle' | 'error' | 'stopped'`
  - `Session { id: number; projectId: number; character: string; provider: 'claude-code'; nativeId: string | null; model: string | null; status: SessionStatus; title: string; createdAt: number; updatedAt: number }`
  - `StoredEvent { id: number; sessionId: number; ts: number; event: SwarmEvent }` (`SwarmEvent` is defined in Task 4; declare it here now)
- Produces `openDb(file: string): Database`. Schema v1:
  - `projects(id INTEGER PK, path TEXT UNIQUE NOT NULL, name TEXT, created_at INTEGER)`
  - `sessions(id INTEGER PK, project_id INTEGER REFERENCES projects, character TEXT, provider TEXT, native_id TEXT, model TEXT, status TEXT, title TEXT, created_at INTEGER, updated_at INTEGER)`
  - `events(id INTEGER PK, session_id INTEGER REFERENCES sessions, ts INTEGER, kind TEXT, payload TEXT)`
  - an index on `events(session_id, id)`

  Use WAL mode. Migrations are keyed by `PRAGMA user_version`.
- Produces `class Store { constructor(db: Database) }` with:
  - `addProject(path): Project` (idempotent on path; name = folder basename) · `listProjects(): Project[]`
  - `createSession(i: { projectId; character; title }): Session` (status `idle`)
  - `updateSession(id, patch: Partial<Pick<Session,'nativeId'|'model'|'status'|'title'>>): Session`
  - `getSession(id): Session | undefined` · `listSessions(projectId): Session[]` (newest `updatedAt` first)
  - `appendEvent(sessionId, event: SwarmEvent): StoredEvent` (also bumps the session's `updatedAt`)
  - `listEvents(sessionId): StoredEvent[]` (by id ascending)
  - `markRunningAsIdle(): number` (returns the count changed)

- [ ] **Step 1: Write the failing tests** (`openDb(':memory:')`):
  - `addProject twice returns same id`
  - `createSession starts idle; updateSession sets nativeId+status`
  - `appendEvent round-trips the event JSON and orders by id`: append
    `{kind:'assistant_text',text:'a'}` then `{kind:'assistant_text',text:'b'}`; `listEvents` gives the texts `['a','b']`.
  - `listSessions orders by most recently updated`
  - `markRunningAsIdle flips only running sessions`: running→idle, error stays error, return value is 1.
  - `reopening a file db keeps data and user_version`
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement `db.ts` and `store.ts`** (rows mapped from snake_case columns to camelCase).
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): sqlite store for projects, sessions, events`.

---

### Task 3: Characters

**Files:**
- Create: `src/core/characters.ts`
- Test: `tests/characters.test.ts`

**Interfaces:**
- Produces `Character { name: string; tool: 'claude-code' | 'codex' | 'opencode'; model?: string; account?: string; roles: string[]; personality: string; file: string; unsupported: boolean }`
  (in `shared/types.ts`).
- Produces `loadCharacters(dir): { characters: Character[]; errors: { file: string; message: string }[] }`.
  It reads only `*.md`. The front matter is the YAML between the first `---` and the next `---` line, and the
  body is the personality (trimmed). Rules:
  - `name` is required.
  - `tool` defaults to `claude-code` and must be one of the three tools.
  - `roles` defaults to `['dev']`.
  - `unsupported = tool !== 'claude-code'`.
  - A duplicate name is an error on the later file.
- Produces `ensureDefaultCharacter(dir): void`. If `dir` has no `.md` files, it writes `Amine.md`:

```markdown
---
name: Amine
tool: claude-code
model: sonnet
roles: [dev]
---
Amine is a careful full-stack dev. Explains what they are about to do in one line, keeps changes small,
runs the tests before saying something is done.
```

- [ ] **Step 1: Write the failing tests** (in a temp dir):
  - `parses front matter and body`: the fields match, `personality` starts with "Amine is".
  - `defaults tool and roles`
  - `bad yaml and missing name go to errors, good files still load`: 3 files in, `characters.length === 1`,
    `errors.length === 2`, and each error's `file` names its file.
  - `codex character loads as unsupported`
  - `ensureDefaultCharacter writes once and never overwrites`
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement with the `yaml` package's `parse`.**
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): load character files`.

---

### Task 4: AsyncQueue, event normalization, preview

**Files:**
- Create: `src/core/asyncQueue.ts`, `src/core/normalize.ts`, `src/shared/preview.ts`
- Test: `tests/asyncQueue.test.ts`, `tests/normalize.test.ts`

**Interfaces:**
- Produces `class AsyncQueue<T> implements AsyncIterable<T> { push(v: T): void; end(): void }`. Values pushed
  before iteration are kept. After `end()`, iteration finishes once the queued items are drained.
- Produces the final `SwarmEvent` union (in `shared/types.ts`):

```ts
type SwarmEvent =
  | { kind: 'session_started'; nativeId: string; model: string }
  | { kind: 'user_text'; text: string }
  | { kind: 'assistant_text'; text: string }
  | { kind: 'tool_call'; toolUseId: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; text: string }
  | { kind: 'turn_done'; isError: boolean; costUsd: number; inputTokens: number; outputTokens: number; errorText?: string }
  | { kind: 'rate_limit'; status: 'allowed' | 'allowed_warning' | 'rejected'; limitType?: string; utilization?: number; resetsAt?: number }
  | { kind: 'permission'; requestId: string; toolName: string; input: unknown; decision?: 'allow' | 'deny' }
  | { kind: 'error'; text: string };
```
- Produces `normalize(msg: SDKMessage): SwarmEvent[]`:
  - `system`/`init` → `session_started` (from `session_id`, `model`)
  - `assistant` content blocks: `text` → `assistant_text`, `tool_use` → `tool_call`. An assistant message with
    `error` set → `error` with that code.
  - `user` messages whose content has `tool_result` blocks → `tool_result`. The text is the string content, or
    the joined `text` blocks; non-text blocks become `[image]` etc. Plain user text is **not** emitted, because
    `SessionManager` records `user_text` itself.
  - `result` → `turn_done` (`is_error`, `total_cost_usd`, `usage.input_tokens`, `usage.output_tokens`;
    `errorText` from `errors` joined, when the subtype isn't `success`).
  - `rate_limit_event` → `rate_limit` from `rate_limit_info`.
  - Every other type → `[]`.
- Produces `preview(text: string, max = 2000): { text: string; truncated: boolean }`.

- [ ] **Step 1: Write the failing tests:**
  - AsyncQueue: `yields pushed values in order then ends`, `buffers before iteration`.
  - normalize: one test per mapping above, each using a literal fixture shaped like the SDK types (cast as
    `SDKMessage`). Include `assistant with text + tool_use yields two events in order`, and
    `unknown message type yields []`.
  - `tool_result keeps full 5MB text`: the output length equals the input length.
  - preview: `preview('x'.repeat(5000))` → `{ text.length: 2000, truncated: true }`; a short text → unchanged,
    `truncated: false`.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): event normalization and async queue`.

---

### Task 5: ClaudeSession adapter

**Files:**
- Create: `src/core/claudeSession.ts`
- Test: `tests/claudeSession.test.ts`

**Interfaces:**
- Consumes: `AsyncQueue`, `normalize`, `SwarmEvent`.
- Produces:

```ts
type QueryFn = typeof import('@anthropic-ai/claude-agent-sdk').query;
type PermissionAsk = (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<'allow' | 'deny'>;
interface ClaudeSessionOpts {
  cwd: string; model?: string; personality: string; resumeId?: string; configDir?: string;
  onEvent: (e: SwarmEvent) => void; onPermission: PermissionAsk; onEnd: (error?: string) => void;
  queryFn?: QueryFn; // default: the real query
}
class ClaudeSession {
  constructor(opts: ClaudeSessionOpts);
  send(text: string): void;   // pushes an SDKUserMessage onto the input queue
  interrupt(): Promise<void>; // query.interrupt()
  close(): void;              // queue.end() + abort
}
```
- Calls `queryFn({ prompt: queue, options })` with:
  - `cwd`, `model`, `resume: resumeId`
  - `systemPrompt: { type: 'preset', preset: 'claude_code', append: personality }`
  - `permissionMode: 'acceptEdits'`
  - `canUseTool`: maps `onPermission` → `{behavior:'allow', updatedInput: input}` or
    `{behavior:'deny', message:'Denied by user'}`
  - `env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }` (only when `configDir` is set)
  - `abortController`
  - `settingSources: ['user', 'project']`, so the user's and the project's CLAUDE.md and settings still apply
- Consumes the returned iterator: each message → `normalize` → `onEvent`. When the iterator finishes →
  `onEnd()`. If it throws → `onEvent({kind:'error', text})`, then `onEnd(text)`.
- User messages pushed with `parent_tool_use_id: null` and `origin: { kind: 'human' }` (the SDK requires this
  stamp for keyboard input; check the field name in `SDKUserMessage`).

- [ ] **Step 1: Write the failing tests** with a fake `queryFn`. The fake records the params and returns an
  async generator, plus `interrupt: vi.fn()`. The generator reads `params.prompt` and yields canned SDK
  messages per input.
  - `passes cwd, model, resume, preset prompt with personality, acceptEdits`
  - `sets CLAUDE_CONFIG_DIR only when configDir given`
  - `send() delivers user messages to the prompt iterable in order`
  - `normalized events reach onEvent`: init + assistant text + result give kinds
    `['session_started','assistant_text','turn_done']`.
  - `canUseTool routes to onPermission`: allow → `behavior:'allow'` with the input; deny → `behavior:'deny'`.
  - `queryFn throwing yields error event and onEnd(message)` (Review Focus 3)
  - `interrupt() calls query.interrupt`
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Manual smoke test against the real Claude Code** (spends a few tokens on the user's account).
  Write a throwaway script `scratch/smoke.ts` (not committed): it starts a `ClaudeSession` in a temp dir,
  sends "reply with the word pong", and prints the events. Expected: `session_started`, `assistant_text`
  containing "pong", `turn_done`, and probably `rate_limit`. Record the actual shapes. If a field differs from
  the fixtures, fix `normalize` and its fixtures.
- [ ] **Step 6: Commit** `feat(core): claude code session adapter`.

---

### Task 6: SessionManager

**Files:**
- Create: `src/core/sessionManager.ts`
- Test: `tests/sessionManager.test.ts`

**Interfaces:**
- Consumes: `Store`, `ClaudeSession`/`ClaudeSessionOpts`, `loadCharacters`, `SwarmEvent`.
- Produces:

```ts
interface PermissionRequest { requestId: string; sessionId: number; toolName: string; input: unknown }
class SessionManager extends EventEmitter {
  // events: 'event' (s: StoredEvent), 'session' (s: Session), 'permission' (r: PermissionRequest), 'permissionResolved' (requestId: string)
  constructor(store: Store, opts: { charactersDir: string; createSession?: (o: ClaudeSessionOpts) => ClaudeSession });
  start(i: { projectId: number; character: string; prompt: string }): Session;
  send(sessionId: number, text: string): void; // live → send; not live → re-open with resumeId = nativeId, then send
  stop(sessionId: number): Promise<void>;     // interrupt, deny pending permissions, status 'idle'
  resolvePermission(requestId: string, decision: 'allow' | 'deny'): void;
  recoverOnStartup(): void;                   // store.markRunningAsIdle()
}
```
- Behavior:
  - `start` creates the session. Its title is the first 60 chars of the prompt, one line.
  - Every send/start records a `user_text` event, sets status `running` and pushes the text.
  - `session_started` → store `nativeId` and `model`.
  - `turn_done` → status `idle`, or `error` if `isError`.
  - The `onEnd` error → status `error`.
  - Permission asks get a `permission` event, `emit('permission')`, and wait for `resolvePermission`. The
    decision is written as a second `permission` event with `decision` set.
  - Starting a `unsupported` or unknown character throws `Error('character not runnable: <name>')`.

- [ ] **Step 1: Write the failing tests** (in-memory store, fake `createSession` capturing opts):
  - `start stores session, user_text event, status running`
  - `session_started stores nativeId; turn_done sets idle`
  - `send to a closed session reopens with resumeId = nativeId`
  - `recoverOnStartup leaves no running sessions` (Review Focus 1)
  - `onEnd with error sets status error and keeps error event` (Review Focus 3)
  - `stop resolves pending permission as deny and emits permissionResolved` (Review Focus 5)
  - `unsupported character cannot start`
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): session manager`.

---

### Task 7: Main process IPC and preload API

**Files:**
- Modify: `src/main/index.ts`, `src/preload/index.ts`, `src/shared/types.ts`
- Create: `src/renderer/src/api.ts`

**Interfaces:**
- Consumes: `Store`, `SessionManager`, `loadCharacters`, `ensureDefaultCharacter`, `paths`.
- Produces `SwarmApi` (in `shared/types.ts`), exposed as `window.swarm`, re-exported typed from
  `renderer/src/api.ts`:
  - `listProjects(): Promise<Project[]>` · `pickAndAddProject(): Promise<Project | null>` (native folder dialog)
  - `listCharacters(): Promise<{ characters: Character[]; errors: {file: string; message: string}[] }>` · `openCharactersFolder(): Promise<void>`
  - `listSessions(projectId): Promise<Session[]>` · `listEvents(sessionId): Promise<StoredEvent[]>`
  - `startSession(i): Promise<Session>` · `send(sessionId, text)` · `stop(sessionId)` · `resolvePermission(requestId, decision)`
  - `onEvent(cb) / onSession(cb) / onPermission(cb) / onPermissionResolved(cb)`: each returns an unsubscribe function
- At app start: open the db, `ensureDefaultCharacter`, `recoverOnStartup()`, register `ipcMain.handle` for
  each call, and forward the manager's emits with `webContents.send`. On `before-quit`, close all live sessions.

- [ ] **Step 1: Implement the wiring** (thin; no logic beyond forwarding).
- [ ] **Step 2: Verify:** `npm run dev`, then in DevTools console run `await swarm.listCharacters()`. Expected:
  Amine is listed, `errors: []`, and `~/.ai-swarm/characters/Amine.md` exists.
- [ ] **Step 3: Commit** `feat(main): ipc api`.

---

### Task 8: Renderer — projects, sessions, structured view, chat, permissions

**Files:**
- Create: `src/renderer/src/components/{Sidebar.tsx, SessionView.tsx, EventItem.tsx, Composer.tsx, PermissionCard.tsx, NewSessionDialog.tsx}`, `src/renderer/src/styles.css`
- Modify: `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: `window.swarm` (Task 7), `preview` (Task 4).

Layout (spec §15, stage-1 subset; the team chat column comes in Stage 2):
```
┌ Sidebar ────────┬ SessionView ───────────────────────────────┐
│ Project ▾ [+]   │ Amine · "add dark mode" · running · $0.04  │
│ Characters      │  assistant text (markdown as plain pre-wrap)│
│  Amine          │  ▸ tool Bash  `npm test`   (click = input)  │
│  ⚠ Bad.md: …    │    ✓ result preview…  [show all]            │
│ Sessions [new]  │  ⚠ Permission: Bash `rm -rf build` [Allow][Deny]
│  ● add dark mode│  rate limit: five_hour 42% · resets 18:00   │
│  ○ fix login    │ [ message…                    ] [Send][Stop]│
├─────────────────┴────────────────────────────────────────────┤
│ terminal (Task 9)                                            │
└──────────────────────────────────────────────────────────────┘
```
- One `EventItem` per kind:
  - `tool_call` and `tool_result` render as one collapsible row.
  - Results use `preview()` with a "show all" toggle.
  - `turn_done` shows cost and tokens in a small muted line.
  - `rate_limit` updates the header badge instead of adding a row.
  - `error` is a red row.
- The session list shows a status dot (running green, idle gray, error red). New events append live through
  `onEvent`, and the view auto-scrolls unless the user has scrolled up.
- "New session" asks for a character (unsupported ones disabled, with the reason) and a first message.
- Composer: Enter sends, Shift+Enter adds a newline. Stop is visible while the session is running.

- [ ] **Step 1: Implement the components.**
- [ ] **Step 2: Verify against the user's test project:**
  - `npm run dev`, then add `~/Documents/Work/smart-note-taking-app`.
  - Start Amine with "List the files in this project and tell me in 3 lines what the app does."
  - Expected: tool rows appear live, then an answer, a cost line, and a rate-limit badge.
  - Send a follow-up and confirm it continues the same session.
- [ ] **Step 3: Verify Review Focus 4.** Ask "run `cat package-lock.json`". Expected: a preview with
  "show all", and the UI stays responsive.
- [ ] **Step 4: Verify permissions.** Ask "run `curl https://example.com`". Expected: a permission card.
  Deny → the agent reports it was denied. Repeat and press Stop while the card is open → the card disappears.
- [ ] **Step 5: Verify restart.** Quit mid-run, relaunch. Expected: the session shows idle with full history.
  Send "continue" → it resumes with context (it remembers the earlier answer).
- [ ] **Step 6: Commit** `feat(ui): structured session view`.

---

### Task 9: Terminal panel

**Files:**
- Create: `src/main/pty.ts`, `src/renderer/src/components/TerminalPanel.tsx`
- Modify: `src/main/index.ts`, `src/preload/index.ts`, `src/shared/types.ts`, `src/renderer/src/App.tsx`

**Interfaces:**
- Produces `SwarmApi.pty`:
  - `spawn(cwd: string): Promise<string>`: the user's `$SHELL` as a login shell (`-l`), xterm-256color, the
    env inherited.
  - `write(id: string, data: string)` · `resize(id: string, cols: number, rows: number)` · `kill(id: string)`
  - `onData(cb: (id: string, data: string) => void)` · `onExit(cb: (id: string, code: number) => void)`
- `pty.ts` keeps a `Map<string, IPty>` and kills all of them on `before-quit`.
- `TerminalPanel` is an xterm with the fit addon. It spawns in the selected project's folder and respawns when
  the project changes. The panel is resizable by dragging its top edge, and its height is saved in
  `localStorage`.

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify:** run `npm run dev`, then in the panel `pwd && git status && npm -v`. Expected: the
  project path and normal output. `vim` and `htop` render correctly. Switching projects opens a shell in the new
  folder.
- [ ] **Step 3: Commit** `feat(ui): terminal panel`.

---

### Task 10: Stage 1 acceptance

- [ ] **Step 1:** `npm test`. Expected: all suites pass. Then `npm run build`. Expected: no type errors.
- [ ] **Step 2: Write `README.md`.** Cover: install (`npm i`), run (`npm run dev`), where data lives
  (`~/.ai-swarm`), how to add a character (copy `Amine.md`), what Stage 1 does and doesn't do (link to the spec).
- [ ] **Step 3: Hand to the user for testing** with this checklist:
  1. Add `smart-note-taking-app` and run a session with Amine.
  2. Chat back and forth, press Stop, and approve and deny a permission.
  3. Add a second character file (and a broken one) and check how they show.
  4. Quit and relaunch mid-session, then continue it.
  5. Use the terminal.
- [ ] **Step 4: Commit** `docs: stage 1 readme`.

---

## Roadmap — later stages

Each stage gets its own plan, written after the user has tested the previous stage and given feedback. Spec
sections are in brackets.

- **Stage 2 — Team:**
  - The lead's plan from a spec, and Improve/ideation mode [§9.1–3]
  - Ticket board and plan approval; the scheduler with its concurrency limit and priority [§9.4]
  - Worktrees, ports and the git mutex [§14]
  - The MCP server with messaging, team status and the loop guard [§8]
  - The team chat column; nudge and stop & redirect; inbox and OS notifications [§11]
  - Permission enforcement and git hooks [§12]
- **Stage 3 — Quality pipeline:**
  - Dev server control and Playwright MCP [§8, §14]
  - GitHub PRs, reviewer and QA verdict comments [§9.6–8]
  - The failure loop with the 3-strike alert, the merge notification and merge detection [§9.9–11]
  - Take over in the terminal [§11]
- **Stage 4 — Memory:** history chunking and local embeddings (FTS5 + sqlite-vec), memory notes at session end,
  `remember`/`recall`/`get_history`, prompt injection, and a search screen [§10]
- **Stage 5 — Providers & accounts:**
  - Codex and OpenCode adapters behind the same session interface
  - Per-account config dirs and the add-account login flow
  - Usage tracking, user-set caps, session-start balancing, and the model routing table with pins [§13]
  - Claude A→B session moves, the Claude⇄Codex converters and the handoff brief [§13]
