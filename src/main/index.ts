import { XCODE_STORE, checkNative, isMobileProject } from '../core/native';
import { shouldNotify } from '../shared/notify';
import { execFile } from 'node:child_process';
import { isSignInPage, runSignIn, type SignInRun } from '../core/signIn';
import { claudeBinary } from '../core/claudeSession';
import { EgressProxy } from '../core/egress';
import { opencodeBinary, opencodeConfigChanges, opencodeHomeEnv } from '../core/opencodeSession';
import { app, BrowserWindow, dialog, ipcMain, net, Notification, protocol, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { openDb } from '../core/db';
import { Store } from '../core/store';
import { SessionManager } from '../core/sessionManager';
import { loadCharacters, ensureDefaultCharacter, saveCharacter, deleteCharacter, type CharacterInput } from '../core/characters';
import { charactersDir, dbPath, swarmHome } from '../core/paths';
import { Memory } from '../core/memory';
import { CrewMcpHttp } from '../core/crewMcpHttp';
import { codexBinary } from '../core/codexSession';
import { timeline } from '../core/timeline';
import { agentOpencodeModels, claudeModels, codexModels } from '../core/models';
import type { Account, MeetingKind, ModelChoice, NoteKind, Provider } from '../shared/types';

let claudeList: Promise<ModelChoice[]> | null = null;
let opencodeList: Promise<ModelChoice[]> | null = null;
/** If Claude Code can't be asked (not logged in), the aliases it always accepts. */
const FALLBACK_CLAUDE: ModelChoice[] = [
  { value: '', name: 'Default', description: "Claude Code's recommended model", more: false },
  ...['opus', 'sonnet', 'haiku'].map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1), description: '', more: false })),
];
import { Accounts, sdkInfo, sdkUsage } from '../core/accounts';
import { localEmbedder } from '../core/embedder';
import { haikuComplete } from '../core/noteWriter';
import { Team } from '../core/team';
import type { InboxItem, Safety, Testing } from '../shared/types';
import { gitState, installHooks } from '../core/git';
import { claudeAccount } from '../core/account';
import { spawnPty, writePty, resizePty, killPty, killAllPty } from './pty';
import { listProof } from '../core/evidence';

// Proof screenshots and videos are served to the page from Crewroom's evidence folder only.
protocol.registerSchemesAsPrivileged([{ scheme: 'crewroom-proof', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
function serveProof(): void {
  const root = path.join(swarmHome(), 'evidence');
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root) + path.sep;
  protocol.handle('crewroom-proof', (req) => {
    const file = path.resolve(decodeURIComponent(new URL(req.url).pathname));
    const real = fs.existsSync(file) ? fs.realpathSync(file) : '';
    if (!real.startsWith(realRoot)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(real).toString());
  });
}

let win: BrowserWindow | null = null;

function createWindow(): void {
  // The Crewroom icon in the Dock (a packaged app takes it from its bundle).
  const icon = path.join(app.getAppPath(), 'resources', 'brand', 'icon.png');
  if (process.platform === 'darwin' && fs.existsSync(icon)) app.dock?.setIcon(icon);
  win = new BrowserWindow({
    icon,
    width: Number(process.env.CREWROOM_SMOKE_WIDTH) || 1400, // smoke checks of narrow windows
    height: 900,
    minWidth: 480,
    minHeight: 520,
    title: 'Crewroom',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.on('closed', () => (win = null));
  // Only our own page may ever load in this window: it has access to the terminal and agents.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
  // Smoke check: print what the window shows, then quit (used by scripts/verification only).
  if (process.env.CREWROOM_SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      // Never hang: a script error is reported and the app still quits.
      console.log('SMOKE:', await win!.webContents.executeJavaScript(process.env.CREWROOM_SMOKE!).catch((e) => `ERR ${e.message}`));
      if (process.env.CREWROOM_SMOKE_SHOT) {
        await new Promise((r) => setTimeout(r, 800));
        writeFileSync(process.env.CREWROOM_SMOKE_SHOT, (await win!.webContents.capturePage()).toPNG());
      }
      app.quit();
    });
  }
}

/** True once the user confirmed quitting (or nothing was running): sessions and terminals close only then. */
let quitting = false;

function setup(): SessionManager {
  const store = new Store(openDb(dbPath()));
  const dir = charactersDir();
  ensureDefaultCharacter(dir);
  let team!: Team;
  // Spec §23: every account has its own login in Crewroom's folder, never the terminal's: signing in or out in a
  // terminal must not move agents. Terminal logins from earlier versions are replaced (signed in once) and retired.
  // The OpenCode account shows what the agents' own OpenCode home is signed in to (asked from OpenCode itself).
  const opencodeAuth = () => new Promise<string>((resolve, reject) => execFile(opencodeBinary(), ['--standalone', 'auth', 'list'],
    { timeout: 20_000, env: { ...process.env, ...opencodeHomeEnv(path.join(swarmHome(), 'opencode')) } }, (e, out) => (e ? reject(e) : resolve(String(out)))));
  const accounts = new Accounts(store.db, { home: swarmHome(), usageOf: sdkUsage, infoOf: sdkInfo, opencodeAuth });
  accounts.ownLogins('claude-code');
  accounts.ensureOwn('claude-code');
  accounts.ownLogins('codex');
  if (fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))) accounts.ensureOwn('codex');
  accounts.startPolling();
  const crewMcp = new CrewMcpHttp();
  // Ticket work starts once the crew tools for Codex are listening (their address holds the port).
  const crewReady = crewMcp.start().catch((e) => console.error('crew tools for Codex unavailable:', e));
  void accounts.refreshInfo();
  // OpenCode agents reach the network only through this proxy (spec §30): model providers and registries, never GitHub.
  const egress = new EgressProxy();
  let egressUrl: string | undefined;
  void egress.start().then((u) => { egressUrl = u; }, (e) => console.error('egress proxy unavailable:', e));
  // OpenCode agents get their own OpenCode home, never the user's (its background service runs unsandboxed).
  const opencodeHome = path.join(swarmHome(), 'opencode');
  if (opencodeBinary() !== 'opencode') void accounts.refreshInfo(accounts.ensureDefault('opencode').id);
  // API keys are kept encrypted with the macOS keychain (safeStorage), and only decrypted for a session.
  const apiKeyOf = (id: number) => { const s = accounts.apiKey(id); return s ? safeStorage.decryptString(Buffer.from(s, 'base64')) : undefined; };
  const mgr = new SessionManager(store, { charactersDir: dir, accounts, sessionSetup: (s) => team.sessionSetup(s), opencodeProxy: () => egressUrl, opencodeHome, apiKeyOf });
  const memory = new Memory(store.db, localEmbedder(path.join(swarmHome(), 'models')));
  // Notes are written by the cheapest model, from a scratch folder outside every project.
  const notesDir = path.join(swarmHome(), 'tmp');
  fs.mkdirSync(notesDir, { recursive: true });
  team = new Team(store, mgr, { home: swarmHome(), charactersDir: dir, memory, crewMcp, complete: (prompt) => {
    // Memory notes run on one of Crewroom's own accounts, never the terminal login.
    const a = accounts.pick();
    return a?.configDir ? haikuComplete(notesDir, 'haiku', a.configDir, apiKeyOf(a.id))(prompt) : Promise.reject(new Error('no Claude account signed in for memory notes'));
  } });
  void memory.indexAll().catch((e) => console.error('memory backfill failed:', e));
  const interrupted = mgr.recoverOnStartup();
  team.recover();
  // GitHub: PRs merged or closed on github.com (also while Crewroom was closed) are picked up here.
  const pollGitHub = () => void team.pipeline.poll().catch((e) => console.error('GitHub check failed:', e));
  void team.refreshProjects().catch((e) => console.error('project check failed:', e)).then(pollGitHub);
  setInterval(pollGitHub, 60_000);
  // Meetings nobody has written in for 3 hours wrap up on their own (checked at start and every 10 minutes).
  const closeIdle = () => { try { team.meetings.closeIdle(); } catch (e) { console.error('meeting check failed:', e); } };
  closeIdle();
  setInterval(closeIdle, 10 * 60_000);
  // On quit, finish learning from chats that went quiet (at most 8 s), then quit for real.
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault(); // held until the user answers and chats are learned from; then app.quit() comes back here
    // Agents working now: say they'll continue next time, and let the user stay.
    const working = store.interruptedSessions().length;
    if (working && !process.env.CREWROOM_SMOKE && store.getSetting('resumeOnOpen') !== 'false') {
      const answer = dialog.showMessageBoxSync({ type: 'question', buttons: ['Quit', 'Cancel'], defaultId: 0, cancelId: 1,
        message: `${working} ${working === 1 ? 'agent is' : 'agents are'} working. Quit anyway?`,
        detail: 'They pick their work back up when you open Crewroom again.' });
      if (answer === 1) return;
    }
    quitting = true;
    team.apps.stopAll();
    team.ios.shutdownNow();
    crewMcp.stop();
    void Promise.race([team.learning.learnFromChats(), new Promise((r) => setTimeout(r, 8000))]).finally(() => app.quit());
  });
  for (const p of store.listProjects()) {
    if (p.defaultBranch) void installHooks(p.path).catch(() => undefined); // keep guard hooks current
    void crewReady.then(() => team.tick(p.id));
  }
  // Agents that were working when Crewroom closed pick their work back up, once their tools are available.
  // Then a step saved but never started (Crewroom closed mid-handoff, e.g. between a hand-in and its review) starts.
  void crewReady.then(async () => { team.resumeInterrupted(interrupted); await team.pipeline.restartStalled(); });
  // The chief's map (spec 2026-12-02): summaries for tickets merged before it existed, then finished months; months again daily.
  void crewReady.then(async () => { await team.learning.backfillSummaries(); await team.learning.rollUpMonths(); });
  setInterval(() => void team.learning.rollUpMonths(), 24 * 60 * 60_000).unref();
  const confirm = async (message: string, detail: string, ok: string) =>
    process.env.CREWROOM_SMOKE_YES === '1' || (await dialog.showMessageBox(win!, { type: 'question', buttons: [ok, 'Cancel'], defaultId: 0, cancelId: 1, message, detail })).response === 0;

  const toWindow = (channel: string, payload: unknown) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  const send = (channel: string) => (payload: unknown) => toWindow(channel, payload);
  mgr.on('event', send('swarm:event'));
  accounts.onChange(() => toWindow('swarm:accounts', null));
  mgr.on('session', send('swarm:session'));
  mgr.on('permission', send('swarm:permission'));
  mgr.on('permissionResolved', send('swarm:permissionResolved'));
  team.on('ticket', send('swarm:ticket'));
  team.on('ticketDeleted', send('swarm:ticketDeleted'));
  team.on('project', send('swarm:project'));
  team.on('message', send('swarm:message'));
  team.meetings.on('meeting', send('swarm:meeting'));
  team.meetings.on('meetingMessage', send('swarm:meetingMessage'));
  team.meetings.on('meetingTyping', send('swarm:meetingTyping'));
  team.on('proposal', send('swarm:proposal'));
  team.on('playbook', send('swarm:playbook'));
  team.on('inbox', (item: InboxItem) => {
    toWindow('swarm:inbox', item);
    if (!item.resolvedAt) notify(item);
    dockBadge(item);
  });
  // The Dock icon shows how many things wait for you, and bounces once for a new one while you're elsewhere.
  // This works even when macOS blocks notifications (the dev build can't get permission).
  function dockBadge(item: InboxItem): void {
    const { n } = store.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE resolved_at IS NULL AND kind NOT IN ('memory', 'playbook', 'meeting')").get() as { n: number };
    app.setBadgeCount(n);
    if (!item.resolvedAt && !win?.isFocused() && shouldNotify(item.kind, notifyPrefs())) app.dock?.bounce('informational');
  }
  dockBadge({ resolvedAt: Date.now() } as InboxItem); // the count at start, no bounce

  // Only things that need the user notify (spec §11); agent chat never does.
  let notifyBlocked = false;
  const notifyPrefs = (): Record<string, boolean> => { try { return JSON.parse(store.getSetting('notifications') ?? '{}'); } catch { return {}; } };
  const shown = new Set<Notification>();
  const TITLES: Record<InboxItem['kind'], string> = {
    question: 'Question for you', alert: 'Needs your attention', plan: 'Plan ready to review', proposal: 'Ideas ready to pick', review: 'Ready to merge', permission: 'Permission needed', memory: 'The crew learned something', playbook: 'The playbook changed', meeting: 'A meeting wrapped up', stuck: 'An agent looks stuck', resumed: 'The crew picked their work back up',
  };
  function notify(item: InboxItem): void {
    if (!shouldNotify(item.kind, notifyPrefs())) return; // your choice in Settings › General
    if (!Notification.isSupported() || process.env.CREWROOM_SMOKE) return;
    const n = new Notification({ title: TITLES[item.kind], body: item.text });
    shown.add(n);
    // macOS refuses when notifications are off for the app: Settings says so (no error otherwise).
    n.on('failed', () => {
      notifyBlocked = true;
      shown.delete(n);
      // The dev build can't get notification permission: show the banner through macOS's own notification command.
      // Text goes in as arguments, never into the script. Clicking it doesn't open Crewroom; the Dock badge leads there.
      if (process.platform === 'darwin') {
        execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run',
          `Crewroom: ${TITLES[item.kind]}`, item.text.slice(0, 300)], (e) => { if (e) console.error('notification fallback failed:', e.message); });
      }
    });
    n.on('show', () => { notifyBlocked = false; });
    n.on('click', () => {
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      toWindow('swarm:open', { projectId: item.projectId, ticketId: item.ticketId, sessionId: item.sessionIds[0] ?? null });
      shown.delete(n);
    });
    n.on('close', () => shown.delete(n));
    n.show();
  }

  /**
   * Signs one of Crewroom's own accounts in, in its own folder, with the tool's own browser sign-in (never the
   * terminal's login). Progress goes to the window as swarm:signIn { accountId, url? | done? | error? }.
   */
  const signIns = new Map<number, SignInRun>();
  const signIn = (account: Account, o: { sso?: boolean; email?: string } = {}) => {
    signIns.get(account.id)?.cancel();
    const codex = account.provider === 'codex';
    // OpenCode: the agents' own OpenCode home signs in to the user's OpenCode Console (its device sign-in, in the
    // browser). OpenCode only prints the page, so Crewroom opens it.
    const opencode = account.provider === 'opencode';
    let opened = false;
    const run = runSignIn({
      command: opencode ? opencodeBinary() : codex ? codexBinary() : claudeBinary(),
      args: opencode ? ['--standalone', 'auth', 'login', 'OpenCode Console', '--method', 'device']
        : codex ? ['login'] : ['auth', 'login', o.sso ? '--sso' : '--claudeai', ...(o.email ? ['--email', o.email] : [])],
      env: opencode ? opencodeHomeEnv(opencodeHome) : codex ? { CODEX_HOME: account.configDir! } : { CLAUDE_CONFIG_DIR: account.configDir! },
      onUrl: (url) => {
        if (opencode && !opened) { opened = true; void shell.openExternal(url); }
        toWindow('swarm:signIn', { accountId: account.id, url });
      },
    });
    signIns.set(account.id, run);
    toWindow('swarm:signIn', { accountId: account.id, waiting: true });
    run.done.then(async () => {
      if (signIns.get(account.id) !== run) return; // a newer sign-in replaced this one
      accounts.update(account.id, { enabled: true });
      if (opencode) opencodeList = null; // its models are now the account's
      await accounts.refreshInfo(account.id);
      await accounts.refresh(account.id);
      toWindow('swarm:signIn', { accountId: account.id, done: true });
    }, (e: Error) => { if (signIns.get(account.id) === run) toWindow('swarm:signIn', { accountId: account.id, error: e.message }); })
      .finally(() => { if (signIns.get(account.id) === run) signIns.delete(account.id); });
    return { account };
  };
  const handlers: Record<string, (...a: any[]) => unknown> = {
    listProjects: () => store.listProjects(),
    pickAndAddProject: async () => {
      const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
      return r.canceled ? null : store.addProject(r.filePaths[0]);
    },
    removeProject: async (projectId: number) => {
      const p = store.getProject(projectId);
      if (!p) return false;
      const r = await dialog.showMessageBox(win!, {
        type: 'warning',
        buttons: ['Remove', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `Remove "${p.name}" from Crewroom?`,
        detail: 'Its sessions and their history are deleted from Crewroom. The project folder and your files are not touched.',
      });
      if (r.response !== 0) return false;
      mgr.removeProject(projectId);
      return true;
    },
    claudeAccount: () => claudeAccount(),
    listCharacters: () => loadCharacters(dir),
    openCharactersFolder: () => shell.openPath(dir),
    saveCharacter: (c: CharacterInput, originalName?: string) => saveCharacter(dir, c, originalName),
    deleteCharacter: async (name: string) => {
      if (await confirm(`Delete ${name}?`, 'Their character file is removed. Past sessions and memory notes stay.', 'Delete')) deleteCharacter(dir, name, team.characterBusy(name));
    },
    listSessions: (projectId: number) => store.listSessions(projectId),
    listEvents: (sessionId: number) => store.listEvents(sessionId),
    pendingPermissions: () => mgr.pendingPermissions(),
    startSession: (i) => mgr.start(i),
    send: (sessionId: number, text: string) => mgr.send(sessionId, text),
    stop: (sessionId: number) => mgr.stop(sessionId),
    resolvePermission: (requestId: string, d: 'allow' | 'deny') => mgr.resolvePermission(requestId, d),
    allowAlways: (requestId: string) => team.allowAlways(requestId),
    pauseResumed: (itemId: number) => team.pauseResumed(itemId),
    resumeOnOpen: () => store.getSetting('resumeOnOpen') !== 'false',
    setResumeOnOpen: (on: boolean) => store.setSetting('resumeOnOpen', on ? 'true' : 'false'),
    listRules: (projectId: number) => team.rules(projectId),
    removeRule: (id: number) => team.removeRule(id),
    setSafety: (projectId: number, safety: Safety) => team.setSafety(projectId, safety),
    recentDecisions: (projectId: number) => team.recentDecisions(projectId),
    projectGit: (projectId: number) => gitState(store.getProject(projectId)!.path),
    setupProject: async (projectId: number) => {
      const p = store.getProject(projectId)!;
      const st = await gitState(p.path);
      const ok = await confirm(
        `Set up git in "${p.name}"?`,
        `Crewroom will ${st.repo ? '' : 'create a git repo and '}commit ${st.fileCount} file${st.fileCount === 1 ? '' : 's'} as "Initial commit" (files in .gitignore are skipped). Each agent then works on its own copy and branch.`,
        'Set up git',
      );
      return ok ? team.setupProject(projectId) : null;
    },
    startPlan: (i: { projectId: number; lead: string; spec: string }) => team.startPlan(i.projectId, i.lead, i.spec),
    listTickets: (projectId: number) => store.listTickets(projectId),
    approvePlan: (projectId: number) => team.approvePlan(projectId),
    discardPlan: async (projectId: number) => {
      if (await confirm('Discard this plan?', 'The proposed tickets are deleted. Nothing has run yet.', 'Discard')) team.discardPlan(projectId);
    },
    editTicket: (id: number, patch) => team.editTicket(id, patch),
    deleteTicket: (id: number) => team.deleteTicket(id),
    setMaxConcurrent: (projectId: number, n: number) => team.setMaxConcurrent(projectId, n),
    merge: async (ticketId: number) => {
      const t = store.getTicket(ticketId)!;
      const p = store.getProject(t.projectId)!;
      const detail = p.githubRepo
        ? `Merges PR #${t.pr} on GitHub (${p.githubRepo}), which closes issue #${t.issue ?? '?'}. Then updates ${p.defaultBranch} here and removes the ticket's worktrees.`
        : `Merges ${t.branch} in ${p.path}, then removes the ticket's worktree and branch.`;
      if (!(await confirm(p.githubRepo ? `Merge PR #${t.pr} "${t.title}"?` : `Merge "${t.title}" into ${p.defaultBranch}?`, detail, 'Merge'))) return false;
      await team.merge(ticketId);
      return true;
    },
    inbox: (projectId: number) => team.inbox(projectId),
    answer: (itemId: number, answer: string) => team.answer(itemId, answer),
    dismiss: (itemId: number) => team.dismiss(itemId),
    resume: (itemId: number) => team.resume(itemId),
    ticketCosts: (projectId: number) => team.ticketCosts(projectId),
    setTesting: (projectId: number, testing: Testing) => team.setTesting(projectId, testing),
    nativeCheck: async (projectId: number) => ({ mobile: isMobileProject(store.getProject(projectId)!.path), ...(await checkNative()) }),
    listMessages: (projectId: number) => store.listMessages(projectId),
    startImprove: (i: { projectId: number; lead: string; helpers: string[]; question: string }) =>
      team.startImprove(i.projectId, i.lead, i.helpers, i.question).lead,
    listProposals: (projectId: number) => team.listProposals(projectId),
    acceptProposal: (id: number, picked: number[], note?: string) => team.acceptProposal(id, picked, note),
    dismissProposal: (id: number) => team.dismissProposal(id),
    userMessage: (i: { projectId: number; to: string; text: string; mode: 'nudge' | 'redirect'; target?: { sessionId: number } }) => team.userMessage(i.projectId, i.to, i.text, i.mode, i.target),
    redirect: async (sessionId: number, text: string) => {
      await mgr.stop(sessionId);
      mgr.send(sessionId, text);
    },
    retryTicket: (id: number, note?: string) => team.retryTicket(id, note),
    openExternal: (url: string) => { if (/^https:\/\/github\.com\//.test(url) || isSignInPage(url) || url === XCODE_STORE) return shell.openExternal(url); },
    pollGitHub: (projectId: number) => team.pipeline.poll(projectId),
    overlaps: (projectId: number) => team.overlaps(projectId),
    listMeetings: (projectId: number) => store.listMeetings(projectId),
    getMeeting: (id: number) => ({ meeting: store.getMeeting(id), messages: store.listMeetingMessages(id), busy: team.meetings.busy(id) }),
    startMeeting: (projectId: number, o: { title: string; kind: MeetingKind; participants: string[]; host?: string; maxReplies?: number }) => team.meetings.start(projectId, o),
    meetingSay: (id: number, text: string) => team.meetings.say(id, text),
    meetingWrapUp: (id: number) => team.meetings.wrapUp(id),
    meetingApply: (id: number, choice: { tickets: number[]; plan: boolean; decisions: boolean; help: number[] }) => team.applyMeeting(id, choice),
    characterTimeline: (projectId: number, name: string) => ({
      items: timeline(store, projectId, name),
      running: store.listSessions(projectId).filter((s) => s.character === name && s.role !== 'chat' && s.status === 'running')
        .map((s) => ({ sessionId: s.id, title: s.title, role: s.role })),
    }),
    chiefChat: (create = true) => team.chats.chiefChat({ create }),
    chiefSend: (text: string) => team.chats.chiefSend(text),
    characterChat: (projectId: number, name: string, create = true) => (create ? team.chats.chatFor(projectId, name) : team.chats.chatFor(projectId, name, { create: false })),
    listAccounts: () => accounts.list().map((a) => ({ ...a, usage: accounts.usage(a.id), notice: accounts.notice(a.id), ...(a.apiKey ? { spentToday: accounts.spentToday(a.id) } : {}) })),
    listModels: async () => {
      // Each tool's own list, read once per run: Claude Code's picker (no tokens) and Codex's model cache.
      const own = accounts.list('claude-code').find((a) => a.configDir && a.email);
      claudeList ??= claudeModels(undefined, own?.configDir ?? undefined).catch((e) => { claudeList = null; console.error('model list unavailable:', e); return FALLBACK_CLAUDE; });
      const codexHome = accounts.list('codex')[0] ? accounts.dirOf(accounts.list('codex')[0]) : path.join(os.homedir(), '.codex');
      opencodeList ??= agentOpencodeModels(path.join(swarmHome(), 'opencode')).catch(() => { opencodeList = null; return [{ value: '', name: "OpenCode's default", description: '', more: false }]; });
      return { 'claude-code': await claudeList, codex: codexModels(codexHome), opencode: await opencodeList };
    },
    addAccount: (provider: Provider = 'claude-code', o: { sso?: boolean; email?: string; terminal?: boolean } = {}) => {
      // OpenCode: one account, the agents' own OpenCode home. Signed in to the OpenCode Console in the browser; other
      // providers (an own API key) through OpenCode's sign-in in a terminal tab. Free models need no sign-in.
      if (provider === 'opencode' && !o.terminal) return signIn(accounts.ensureDefault('opencode'));
      if (provider === 'opencode') {
        const home = path.join(swarmHome(), 'opencode');
        const account = accounts.ensureDefault('opencode');
        signIns.get(account.id)?.cancel(); // one sign-in at a time writes the agents' OpenCode logins
        const ptyId = spawnPty(swarmHome(), (id, data) => toWindow('swarm:ptyData', { id, data }), (id, code) => { opencodeList = null; void accounts.refreshInfo(account.id); toWindow('swarm:ptyExit', { id, code }); },
          `'${opencodeBinary()}' --standalone auth login`, opencodeHomeEnv(home));
        return { account, ptyId, title: 'Sign in OpenCode for agents' };
      }
      return signIn(accounts.add(provider), o);
    },
    signIn: (accountId: number, o?: { sso?: boolean; email?: string }) => signIn(accounts.get(accountId)!, o),
    signInCode: (accountId: number, code: string) => signIns.get(accountId)?.submitCode(code),
    cancelSignIn: (accountId: number) => signIns.get(accountId)?.cancel(),
    addApiKey: async (key: string) => {
      const k = key.trim();
      if (!/^sk-ant-[\w-]{20,}$/.test(k)) throw new Error('That doesn\'t look like an Anthropic API key (it starts with sk-ant-).');
      // Checked with Anthropic before it's saved (listing models costs nothing).
      const r = await fetch('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': k, 'anthropic-version': '2023-06-01' } }).catch(() => null);
      if (!r) throw new Error("Couldn't reach Anthropic to check the key. Check your connection and try again.");
      if (r.status === 401 || r.status === 403) throw new Error('Anthropic refused that key.');
      if (!safeStorage.isEncryptionAvailable()) throw new Error("The keychain isn't available to store the key safely.");
      return accounts.addApiKey('claude-code', safeStorage.encryptString(k).toString('base64'), k);
    },
    loginDone: async (accountId: number, ptyId: string) => {
      accounts.update(accountId, { enabled: true });
      killPty(ptyId);
      await accounts.refreshInfo(accountId);
      await accounts.refresh(accountId);
    },
    updateAccount: (id: number, patch: { cap?: number; enabled?: boolean; label?: string; dailyUsd?: number | null }) => accounts.update(id, patch),
    removeAccount: async (id: number) => {
      const a = accounts.get(id);
      if (a && await confirm(`Remove ${a.label}?`, 'Agents stop using it. Its login folder stays on disk.', 'Remove')) accounts.remove(id);
    },
    refreshAccounts: async () => { await accounts.refreshInfo(); await accounts.refresh(); },
    memoryList: (projectId: number, includeReplaced?: boolean) => team.memory.listNotes({ projectId, includeReplaced }),
    memorySearch: (projectId: number, query: string) => team.memory.search(query, { projectId, limit: 20 }),
    playbookGet: (projectId: number) => team.playbook.latest(projectId),
    playbookHistory: (projectId: number, section: string) => team.playbook.history(projectId, section),
    playbookUpdate: (projectId: number, section: string, text: string, baseId: number | null) => {
      // Refused when an agent changed the section while you were editing it: you see theirs first.
      const r = team.playbook.update(projectId, section, text, 'you', 'Edited by you', baseId);
      toWindow('swarm:playbook', projectId);
      return r;
    },
    playbookRestore: (projectId: number, revisionId: number) => {
      const r = team.playbook.restore(projectId, revisionId);
      toWindow('swarm:playbook', projectId);
      return r;
    },
    notifyGet: () => notifyPrefs(),
    notifyBlocked: () => notifyBlocked,
    openNotificationSettings: () => void shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension'),
    notifySet: (prefs: Record<string, boolean>) => { store.setSetting('notifications', JSON.stringify(prefs)); return prefs; },
    memoryUpdate: (id: number, text: string) => {
      const n = team.memory.editByYou(id, text);
      void team.memory.embedPending().catch(() => undefined);
      return n;
    },
    memoryCharacter: (name: string) => team.memory.listNotes({ scope: 'character', character: name }),
    memoryAdd: (n: { character: string; kind: NoteKind; text: string }) => {
      const text = n.text.trim();
      if (!text || text.length > 300) throw new Error('Keep a note to one fact, under 300 characters.');
      if (n.kind !== 'lesson' && n.kind !== 'convention') throw new Error('A character note is a lesson or a convention.');
      const note = team.memory.addNote({ scope: 'character', kind: n.kind, text, character: n.character, origin: 'you' });
      void team.memory.embedPending().catch(() => undefined);
      return note;
    },
    memoryDelete: (id: number) => team.memory.deleteNote(id),
    eventSession: (eventId: number) => (store.db.prepare('SELECT e.session_id AS sessionId, s.project_id AS projectId FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.id = ?').get(eventId) as { sessionId: number; projectId: number } | undefined) ?? null,
    ticketProof: (ticketId: number) => {
      const t = store.getTicket(ticketId);
      if (!t) return [];
      const dir = path.join(swarmHome(), 'evidence', String(t.projectId), String(t.id));
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).sort().map((d) => ({ folder: d, proofs: listProof(path.join(dir, d)) })).filter((x) => x.proofs.length);
    },
    abandonTicket: async (id: number) => {
      const t = store.getTicket(id)!;
      if (!(await confirm(`Abandon "${t.title}"?`, `Its agent stops, and its worktree and branch ${t.branch ?? ''} are deleted with any work not merged. Tickets that depend on it no longer wait for it.`, 'Abandon'))) return false;
      await team.abandonTicket(id);
      return true;
    },
    takeOver: async (sessionId: number) => {
      const s = store.getSession(sessionId)!;
      // Spec §30: outside the sandbox, OpenCode would run a branch's own plugins and MCP commands. Refuse those.
      if (s.provider === 'opencode' && s.cwd) {
        const base = store.getProject(s.projectId)?.defaultBranch ?? 'main';
        const changed = await opencodeConfigChanges(s.cwd, base);
        if (changed.length) throw new Error(`This branch changes OpenCode's project config (${changed.join(', ')}): taking over would run it on your machine. Review it first.`);
      }
      const { cwd, nativeId } = mgr.takeOver(sessionId);
      // The session's own account (spec §23): its transcript lives in that account's config folder.
      const configDir = s.accountId != null ? accounts.get(s.accountId)?.configDir : null;
      const id = nativeId.replace(/[^\w-]/g, '');
      // Codex sessions resume with Codex (spec §24), each in its account's own folder.
      const codex = s.provider === 'codex';
      const ptyId = spawnPty(cwd, (pid, data) => toWindow('swarm:ptyData', { id: pid, data }), (pid, code) => toWindow('swarm:ptyExit', { id: pid, code }),
        s.provider === 'opencode' ? `'${opencodeBinary()}' --standalone --session '${id}'` : codex ? `'${codexBinary()}' resume '${id}'` : `claude --resume '${id}'`,
        s.provider === 'opencode' ? opencodeHomeEnv(path.join(swarmHome(), 'opencode')) : configDir ? (codex ? { CODEX_HOME: configDir } : { CLAUDE_CONFIG_DIR: configDir }) : undefined);
      return { ptyId, title: `${s.character} · ${s.title}` };
    },
    handBack: (sessionId: number, ptyId: string) => {
      killPty(ptyId);
      mgr.handBack(sessionId);
    },
    ptySpawn: (cwd: string) =>
      spawnPty(cwd, (id, data) => toWindow('swarm:ptyData', { id, data }), (id, code) => toWindow('swarm:ptyExit', { id, code })),
    ptyWrite: writePty,
    ptyResize: resizePty,
    ptyKill: killPty,
  };
  for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(`swarm:${name}`, (_e, ...args) => fn(...args));
  return mgr;
}

app.whenReady().then(() => {
  serveProof();
  const mgr = setup();
  app.on('before-quit', () => {
    // Only on the real quit: the first round is held for the user's answer (Cancel keeps everything running).
    if (!quitting) return;
    killAllPty();
    try {
      mgr.closeAll();
    } catch (e) {
      console.error('closing sessions failed', e);
    }
  });
  createWindow();
});
app.on('window-all-closed', () => app.quit());
