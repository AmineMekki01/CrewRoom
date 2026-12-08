import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, net, protocol, safeStorage } from 'electron';
import { Accounts, sdkInfo, sdkUsage } from '../core/accounts/accounts';
import { ensureDefaultCharacter } from '../core/crew/characters';
import { CrewMcpHttp } from '../core/crew/crewMcpHttp';
import { openDb } from '../core/data/db';
import { EgressProxy } from '../core/safety/egress';
import { localEmbedder } from '../core/memory/embedder';
import { installHooks } from '../core/workspace/git';
import { Memory } from '../core/memory/memory';
import { haikuComplete } from '../core/memory/noteWriter';
import { opencodeBinary, opencodeHomeEnv } from '../core/agents/opencodeSession';
import { charactersDir, dbPath, swarmHome } from '../core/data/paths';
import { SessionManager } from '../core/agents/sessionManager';
import { Store } from '../core/data/store';
import { Team } from '../core/crew/team';
import type { InboxItem } from '../shared/types';
import { accountHandlers } from './accountIpc';
import { crewHandlers, type IpcContext } from './ipc';
import { notifications } from './notifications';
import { killAllPty } from './pty';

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
  // Command 0 opens Home (the rail's shortcut); without this the default menu resets the zoom with it.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.key !== '0' || !(process.platform === 'darwin' ? input.meta : input.control) || input.alt || input.shift) return;
    e.preventDefault();
    win?.webContents.send('swarm:goHome');
  });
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
    for (const repo of p.repos) if (repo.defaultBranch) void installHooks(repo.path).catch(() => undefined); // keep guard hooks current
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
  const notify = notifications(store, { win: () => win, toWindow });
  team.on('inbox', (item: InboxItem) => notify.onInbox(item));

  const ctx: IpcContext = { store, team, mgr, accounts, charactersDir: dir, win: () => win, toWindow, confirm, notify };
  const handlers = { ...crewHandlers(ctx), ...accountHandlers(ctx) };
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
